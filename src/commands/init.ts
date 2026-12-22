import { copyFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  createIdempotencyKey,
  getManifestPath,
  initWorkspace,
  readManifest,
  reconcileProjectSnapshot,
  recordIntent,
  resolveWorkspacePath,
  updateIntentStatus,
  writeManifest,
} from "../manifest.js";
import type { GroupMember, OrchestratorMode, ProjectBrief } from "../types.js";
import {
  buildCreateProjectPayload,
  buildVideoCapabilityWarnings,
  intentStatusForError,
  listAllAssets,
  withTransientRetry,
} from "../workflow/payloads.js";
import { downloadVerifyAndRegisterAsset } from "../workflow/mediaVerify.js";
import { syncProjectSnapshot } from "../workflow/recovery.js";
import {
  asNumber,
  asString,
  asStringArray,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";
import {
  assertNeutralGroupCopy,
  DEFAULT_GROUP_SYSTEM_PROMPT,
} from "./group.js";

/**
 * Normalizes `--group` when passed either as `--group` (boolean) or
 * `--group <name>` / `--group=<name>`.
 */
function normalizeInitArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--group") {
      out.push("--group");
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        out.push("--group-name", next);
        i += 1;
      }
    } else if (arg.startsWith("--group=")) {
      const val = arg.slice("--group=".length);
      out.push("--group");
      if (val) out.push("--group-name", val);
    } else {
      out.push(arg);
    }
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function runInitCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(normalizeInitArgs(argv), {
    "project-id": { type: "string" },
    title: { type: "string" },
    topic: { type: "string" },
    brief: { type: "string" },
    duration: { type: "string" },
    "aspect-ratio": { type: "string" },
    "studio-type": { type: "string" },
    style: { type: "string" },
    ref: { type: "string", multiple: true },
    recipient: { type: "string", multiple: true },
    "openai-agent-id": { type: "string" },
    orchestrator: { type: "string" },
    group: { type: "boolean" },
    "group-name": { type: "string" },
    "no-remote": { type: "boolean" },
    overwrite: { type: "boolean" },
    takeover: { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk init --workspace <dir> --title <title> [--topic <topic>] [--brief <summary>] [--duration 40] [--aspect-ratio 16:9] [--studio-type <ingredients|start_end_frames>] [--style <style>] [--ref <file>...] [--recipient <uuid>...] [--openai-agent-id <uuid>] [--orchestrator <desk|cinema_manager>] [--group [name]] [--no-remote] [--overwrite]\n" +
        "desk init --workspace <dir> --project-id <id> [--takeover]",
    };
  }

  if (parsed.values["project-id"] !== undefined) {
    const projectId = asString(parsed.values["project-id"]);
    if (!projectId || !/^[a-z0-9_-]{1,128}$/i.test(projectId)) {
      throw new CliError("invalid_arguments", "Invalid --project-id.");
    }
    for (const flag of ["title", "topic", "brief", "duration", "aspect-ratio", "studio-type",
      "style", "ref", "recipient", "openai-agent-id", "orchestrator", "group", "group-name", "no-remote", "overwrite"]) {
      if (parsed.values[flag] !== undefined) {
        throw new CliError("invalid_arguments", `--project-id cannot be combined with --${flag}.`);
      }
    }

    return attachExistingProject(runtime, projectId, Boolean(parsed.values.takeover));
  }

  const studioTypeRaw = asString(parsed.values["studio-type"]) ?? "ingredients";
  if (studioTypeRaw !== "start_end_frames" && studioTypeRaw !== "ingredients") {
    throw new CliError(
      "invalid_studio_type",
      `Unsupported --studio-type '${studioTypeRaw}'. Expected 'start_end_frames' or 'ingredients'.`,
    );
  }
  const title = asString(parsed.values.title);
  const topic = asString(parsed.values.topic) ?? title;
  const summary = asString(parsed.values.brief) ?? topic;
  if (!title || !topic || !summary) {
    throw new CliError(
      "invalid_arguments",
      "Missing required --title (and/or --topic) for `init`.",
    );
  }
  if (title.length > 80) {
    throw new CliError(
      "invalid_arguments",
      "--title must be 1-80 characters for Relay compatibility.",
    );
  }
  if (summary.length > 500) {
    throw new CliError(
      "invalid_arguments",
      "--brief must be at most 500 characters for Relay compatibility.",
    );
  }

  const durationSeconds = asNumber(parsed.values.duration, "duration") ?? 40;
  if (durationSeconds <= 0) {
    throw new CliError("invalid_arguments", "--duration must be greater than 0");
  }
  const aspectRatio = asString(parsed.values["aspect-ratio"]) ?? "16:9";
  const style = asString(parsed.values.style);
  const refInputs = asStringArray(parsed.values.ref);
  const recipientInputs = asStringArray(parsed.values.recipient);
  const openaiAgentIdRaw = asString(parsed.values["openai-agent-id"]);
  const noRemote = Boolean(parsed.values["no-remote"]);
  const overwrite = Boolean(parsed.values.overwrite);
  const wantGroup = Boolean(parsed.values.group);
  const groupName = asString(parsed.values["group-name"]) ?? `${title} Room`;

  const museRecipients: string[] = [];
  for (const raw of recipientInputs) {
    const trimmed = raw.trim().toLowerCase();
    if (!UUID_RE.test(trimmed)) {
      throw new CliError(
        "invalid_arguments",
        `Invalid --recipient '${raw}'; expected UUID.`,
      );
    }
    if (!museRecipients.includes(trimmed)) {
      museRecipients.push(trimmed);
    }
  }

  let openaiAgentId: string | undefined;
  if (openaiAgentIdRaw) {
    const trimmed = openaiAgentIdRaw.trim().toLowerCase();
    if (!UUID_RE.test(trimmed)) {
      throw new CliError(
        "invalid_arguments",
        `Invalid --openai-agent-id '${openaiAgentIdRaw}'; expected UUID.`,
      );
    }
    openaiAgentId = trimmed;
  }

  assertNeutralGroupCopy(groupName, "group name");

  // Validate source reference files before mutating workspace
  for (const refInput of refInputs) {
    const absSrc = path.resolve(refInput);
    const info = await stat(absSrc).catch(() => null);
    if (!info || !info.isFile()) {
      throw new CliError(
        "reference_not_found",
        `Reference file not found: ${refInput}`,
      );
    }
  }

  const workspaceDir = runtime.flags.workspaceDir;
  if (!overwrite) {
    const existingManifest = await stat(path.join(workspaceDir, "project.json")).catch(
      () => null,
    );
    if (existingManifest) {
      throw new CliError(
        "workspace_exists",
        `Workspace already initialized at ${path.join(workspaceDir, "project.json")}`,
      );
    }
  }

  const refsDir = path.join(workspaceDir, "refs");
  await mkdir(refsDir, { recursive: true });

  const copiedRelRefs: string[] = [];
  for (const refInput of refInputs) {
    const absSrc = path.resolve(refInput);
    const base = path.basename(absSrc);
    let destRel = `refs/${base}`;
    let destAbs = resolveWorkspacePath(workspaceDir, destRel);

    if (copiedRelRefs.includes(destRel)) {
      const ext = path.extname(base);
      const stem = path.basename(base, ext);
      destRel = `refs/${stem}-${copiedRelRefs.length + 1}${ext}`;
      destAbs = resolveWorkspacePath(workspaceDir, destRel);
    }
    if (absSrc !== destAbs) {
      await copyFile(absSrc, destAbs);
    }
    copiedRelRefs.push(destRel);
  }

  const brief: ProjectBrief = {
    title,
    topic,
    summary,
    targetDurationSeconds: durationSeconds,
    aspectRatio,
    studioType: studioTypeRaw,
    ...(style ? { style } : {}),
    ...(openaiAgentId ? { openaiAgentId } : {}),
    ...(museRecipients.length > 0 ? { museRecipients } : {}),
    referenceFiles: copiedRelRefs,
    createdAt: new Date().toISOString(),
  };

  const orchestratorRaw = asString(parsed.values.orchestrator) ?? "desk";
  if (orchestratorRaw !== "desk" && orchestratorRaw !== "cinema_manager") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --orchestrator '${orchestratorRaw}'; expected 'desk' or 'cinema_manager'.`,
    );
  }
  const orchestrator: OrchestratorMode = orchestratorRaw;

  let manifest = await initWorkspace(workspaceDir, brief, {
    orchestrator,
    overwrite,
  });

  let createdGroup: Record<string, unknown> | null = null;
  const warnings: Array<{ code: string; message: string; remediation: string }> = [];

  if (!noRemote) {
    const client = await runtime.getClient();
    let cachedCaps: Awaited<ReturnType<typeof client.getCapabilities>> | undefined;
    if (museRecipients.length === 0 || studioTypeRaw === "start_end_frames") {
      cachedCaps = await withTransientRetry(() => client.getCapabilities());
    }
    if (studioTypeRaw === "start_end_frames" && cachedCaps) {
      warnings.push(
        ...buildVideoCapabilityWarnings(cachedCaps, { studioType: studioTypeRaw }),
      );
    }
    if (museRecipients.length === 0 && cachedCaps) {
      const agents = cachedCaps.available_agents ?? [];
      const liveAgents = agents.filter((a) => a.live);
      const selected = (liveAgents.length > 0 ? liveAgents : agents).map(
        (a) => a.id,
      );
      if (selected.length > 0) {
        museRecipients.push(...selected);
        manifest.brief.museRecipients = [...selected];
      }
    }
    const projectPayload = buildCreateProjectPayload(manifest.brief, orchestrator);
    const projectKey = createIdempotencyKey("proj");

    const { intent } = await recordIntent(workspaceDir, {
      kind: "create_project",
      idempotencyKey: projectKey,
      payload: projectPayload,
    });

    try {
      const project = await withTransientRetry(() =>
        client.createProject(projectPayload, projectKey),
      );
      await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
        resolvedId: project.id,
      });
      manifest = await reconcileProjectSnapshot(workspaceDir, project);
    } catch (err) {
      await updateIntentStatus(
        workspaceDir,
        intent.intentId,
        intentStatusForError(err),
        { error: (err as Error).message },
      );
      throw err;
    }

    if (wantGroup && manifest.projectId) {
      const caps = cachedCaps ?? (await withTransientRetry(() => client.getCapabilities()));
      if (!caps.groups_enabled) {
        throw new CliError(
          "groups_disabled",
          "Relay capabilities report groups_enabled=false",
        );
      }

      const agentMembers: GroupMember[] =
        caps.available_agents && caps.available_agents.length > 0
          ? caps.available_agents.map((a) => ({
              id: a.id,
              name: a.name,
              kind: "agent" as const,
              role: a.capabilities.join("/"),
            }))
          : museRecipients.map((id, idx) => ({
              id,
              name: `Agent ${idx + 1}`,
              kind: "agent" as const,
            }));

      const members: GroupMember[] = [
        { id: "owner-01", name: "Owner", kind: "owner" },
        ...agentMembers,
      ];

      const groupPayload = {
        name: groupName,
        system_prompt: DEFAULT_GROUP_SYSTEM_PROMPT,
        members,
      };
      const groupKey = createIdempotencyKey(`grp-${manifest.projectId}`);
      const { intent: grpIntent } = await recordIntent(workspaceDir, {
        kind: "create_group",
        idempotencyKey: groupKey,
        payload: groupPayload,
      });

      try {
        const group = await withTransientRetry(() =>
          client.createGroup(manifest.projectId!, groupPayload, groupKey),
        );
        await updateIntentStatus(workspaceDir, grpIntent.intentId, "committed", {
          resolvedId: group.id,
        });
        manifest = await readManifest(workspaceDir);
        manifest = { ...manifest, groupId: group.id };
        await writeManifest(workspaceDir, manifest);
        createdGroup = {
          id: group.id,
          name: group.name,
          members: group.members,
        };
      } catch (err) {
        await updateIntentStatus(
          workspaceDir,
          grpIntent.intentId,
          intentStatusForError(err),
          { error: (err as Error).message },
        );
        throw err;
      }
    }
  }

  return {
    workspaceDir,
    projectId: manifest.projectId,
    webUrl: manifest.webUrl,
    orchestrator: manifest.orchestrator,
    stateRevision: manifest.stateRevision,
    storyboardRevision: manifest.storyboardRevision,
    groupId: manifest.groupId,
    group: createdGroup,
    referenceFiles: manifest.brief.referenceFiles,
    remoteCreated: !noRemote,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function attachExistingProject(
  runtime: Awaited<ReturnType<typeof buildCommandRuntime>>,
  projectId: string,
  takeover = false,
): Promise<Record<string, unknown>> {
  const workspaceDir = runtime.flags.workspaceDir;
  const existing = await stat(getManifestPath(workspaceDir)).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (existing && (await readManifest(workspaceDir)).projectId !== projectId) {
    throw new CliError(
      "workspace_exists",
      `Workspace already has a different project at ${getManifestPath(workspaceDir)}.`,
    );
  }

  const client = await runtime.getClient();
  const project = await withTransientRetry(() => client.getProject(projectId));
  if (project.id !== projectId) {
    throw new CliError("project_id_mismatch", "Gateway returned a different project ID.");
  }
  if (!existing) {
    await initWorkspace(workspaceDir, {
      title: project.name,
      topic: project.topic || project.name,
      summary: project.description || project.topic || project.name,
      targetDurationSeconds: project.scenes.reduce((sum, scene) => sum + scene.duration_seconds, 0) || 40,
      aspectRatio: project.aspect_ratio,
      ...(project.openai_agent_id ? { openaiAgentId: project.openai_agent_id } : {}),
      ...(project.muse_recipients ? { museRecipients: project.muse_recipients } : {}),
      referenceFiles: [],
      createdAt: project.created_at,
    }, { project });
  }

  // Adoption only reads the remote project. Existing production can resume separately.
  const referenceAssets = await listAllAssets(client, projectId, { kind: "reference" });
  await syncProjectSnapshot({ workspaceDir, client, downloadSucceededAssets: false });
  const newRefs: string[] = [];
  for (const asset of referenceAssets) {
    if (!asset.content_type.startsWith("image/")) continue;
    const { relativePath } = await downloadVerifyAndRegisterAsset({
      workspaceDir, client, projectId, assetId: asset.id, sceneId: null, jobId: null,
      remoteAsset: asset,
    });
    newRefs.push(relativePath);
  }

  let tookOver = false;
  if (takeover && project.orchestrator !== "desk") {
    const updated = await withTransientRetry(() =>
      client.updateProject(projectId, { orchestrator: "desk" }),
    );
    await reconcileProjectSnapshot(workspaceDir, updated);
    tookOver = true;
  }

  const manifest = await readManifest(workspaceDir);
  manifest.brief.referenceFiles = [...new Set([...manifest.brief.referenceFiles, ...newRefs])];
  await writeManifest(workspaceDir, manifest);

  return {
    workspaceDir,
    projectId: manifest.projectId,
    webUrl: manifest.webUrl,
    orchestrator: manifest.orchestrator,
    stateRevision: manifest.stateRevision,
    storyboardRevision: manifest.storyboardRevision,
    groupId: manifest.groupId,
    referenceFiles: manifest.brief.referenceFiles,
    remoteCreated: false,
    attached: true,
    ...(tookOver ? { tookOver: true } : {}),
  };
}
