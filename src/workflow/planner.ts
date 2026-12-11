import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { GatewayError, type DeskGatewayClient } from "../client/types.js";
import { atomicWriteFile, atomicWriteJson } from "../fsAtomic.js";
import {
  createIdempotencyKey,
  deterministicIdempotencyKey,
  readManifest,
  reconcileStoryboard,
  recordIntent,
  registerVerifiedAsset,
  resolveWorkspacePath,
  toWorkspaceRelativePath,
  updateIntentStatus,
  writeManifest,
} from "../manifest.js";
import type {
  GatewayCapabilities,
  ProjectManifest,
  PutStoryboardRequest,
  PutStoryboardResponse,
  SceneRole,
  StoryboardAssetRef,
  StoryboardScene,
} from "../types.js";
import {
  intentStatusForError,
  listAllAssets,
  withTransientRetry,
} from "./payloads.js";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface PlannedDurationsResult {
  durations: number[];
  totalPlannedSeconds: number;
  exactMatch: boolean;
  editorialTrimNote?: string;
}

/**
 * Computes scene durations from `capabilities.video.supported_durations_seconds`
 * to match `targetDurationSeconds` (e.g., 40s -> 5 x 8s when 8s is supported).
 */
export function planSceneDurations(
  targetDurationSeconds: number,
  supportedDurations: number[],
): PlannedDurationsResult {
  const target = Math.max(1, Math.round(targetDurationSeconds));
  const choices = [...new Set(supportedDurations.filter((d) => Number.isFinite(d) && d > 0))]
    .map((d) => Math.round(d))
    .sort((a, b) => b - a);

  if (choices.length === 0) {
    throw new Error("Capabilities report no valid supported video durations");
  }

  // Fast path: exact division by largest supported duration (e.g., 40 / 8 = 5 scenes)
  const largest = choices[0]!;
  if (target % largest === 0) {
    const count = target / largest;
    return {
      durations: Array.from({ length: count }, () => largest),
      totalPlannedSeconds: target,
      exactMatch: true,
    };
  }

  // DP to find exact sum minimizing scene count and preferring larger durations
  const dp: Array<number[] | null> = Array.from({ length: target + 1 }, () => null);
  dp[0] = [];
  for (let s = 1; s <= target; s += 1) {
    for (const d of choices) {
      if (s - d >= 0 && dp[s - d] !== null) {
        const candidate = [...dp[s - d]!, d];
        const current = dp[s];
        if (!current || candidate.length < current.length) {
          dp[s] = candidate;
        }
      }
    }
  }

  const exact = dp[target];
  if (exact && exact.length > 0) {
    const sorted = [...exact].sort((a, b) => b - a);
    return {
      durations: sorted,
      totalPlannedSeconds: target,
      exactMatch: true,
    };
  }

  // Fallback: smallest reachable sum >= target so editor can trim to targetDurationSeconds
  const smallest = choices[choices.length - 1]!;
  const maxSearch = target + largest;
  const dpOver: Array<number[] | null> = Array.from({ length: maxSearch + 1 }, () => null);
  dpOver[0] = [];
  for (let s = 1; s <= maxSearch; s += 1) {
    for (const d of choices) {
      if (s - d >= 0 && dpOver[s - d] !== null) {
        const candidate = [...dpOver[s - d]!, d];
        const current = dpOver[s];
        if (!current || candidate.length < current.length) {
          dpOver[s] = candidate;
        }
      }
    }
  }

  for (let s = target + 1; s <= maxSearch; s += 1) {
    if (dpOver[s]) {
      const sorted = [...dpOver[s]!].sort((a, b) => b - a);
      const trimBy = s - target;
      return {
        durations: sorted,
        totalPlannedSeconds: s,
        exactMatch: false,
        editorialTrimNote: `Trim ${trimBy}s during final assembly to hit exact ${target}s target`,
      };
    }
  }

  const count = Math.max(1, Math.ceil(target / smallest));
  const total = count * smallest;
  return {
    durations: Array.from({ length: count }, () => smallest),
    totalPlannedSeconds: total,
    exactMatch: total === target,
    ...(total !== target
      ? {
          editorialTrimNote: `Trim ${total - target}s during final assembly to hit exact ${target}s target`,
        }
      : {}),
  };
}

/** Assigns narrative roles (`hook`, `setup`, `body`, `reward`) for `count` scenes. */
export function assignSceneRoles(count: number): SceneRole[] {
  if (count <= 1) return ["hook"];
  if (count === 2) return ["hook", "reward"];
  if (count === 3) return ["hook", "body", "reward"];
  const roles: SceneRole[] = ["hook", "setup"];
  for (let i = 2; i < count - 1; i += 1) {
    roles.push("body");
  }
  roles.push("reward");
  return roles;
}

export interface PlanProjectOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  scenesFile?: string;
  force?: boolean;
  confirmPrompt?: boolean;
}

export interface PlanProjectResult {
  manifest: ProjectManifest;
  capabilities: GatewayCapabilities;
  storyboard: PutStoryboardResponse;
  uploadedReferenceAssetIds: string[];
  storyboardFiles: {
    script: string;
    characters: string;
    storyboard: string;
  };
}

/**
 * Inspects Relay capabilities, uploads reference assets from `refs/`, generates
 * storyboard artifacts under `storyboard/`, records `put_storyboard` intent,
 * and syncs storyboard revision with Relay.
 */
export async function planProject(
  options: PlanProjectOptions,
): Promise<PlanProjectResult> {
  const { workspaceDir, client } = options;
  let manifest = await readManifest(workspaceDir);

  if (!manifest.projectId) {
    throw new Error(
      "Workspace has no remote projectId yet. Run `init` (without --no-remote) or `resume` first.",
    );
  }
  if (manifest.scenes.length > 0 && manifest.storyboardRevision > 0 && !options.force) {
    throw new Error(
      `Storyboard is already synced at revision ${manifest.storyboardRevision}. Pass --force to plan a new revision.`,
    );
  }

  // Always inspect capabilities BEFORE finalizing scene durations
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  if (!capabilities.video.enabled) {
    throw new Error("Relay capabilities indicate video generation is disabled");
  }

  const uploadedReferenceAssetIds = await syncReferenceAssets(
    workspaceDir,
    client,
    manifest,
    capabilities,
  );
  manifest = await readManifest(workspaceDir);

  const sceneRefLimit = Math.max(0, capabilities.video.max_reference_assets);
  const sceneRefIds = uploadedReferenceAssetIds.slice(0, sceneRefLimit);

  let scenes: StoryboardScene[];
  let totalDurationSeconds = manifest.brief.targetDurationSeconds;
  let dependencyExplanation: string;
  let category = "animated-short";
  let assets: StoryboardAssetRef[] = buildStoryboardAssetRefs(
    manifest,
    uploadedReferenceAssetIds.slice(0, capabilities.image.max_reference_assets),
  );

  if (options.scenesFile) {
    const loaded = await loadCustomScenesFile(
      options.scenesFile,
      capabilities,
      sceneRefIds,
    );
    scenes = loaded.scenes;
    totalDurationSeconds = loaded.totalDurationSeconds;
    category = loaded.category ?? category;
    if (loaded.assets) assets = loaded.assets;
    dependencyExplanation =
      loaded.dependencyExplanation ??
      `Custom storyboard with ${scenes.length} sequential scenes totaling ${totalDurationSeconds}s.`;
  } else {
    const split = planSceneDurations(
      manifest.brief.targetDurationSeconds,
      capabilities.video.supported_durations_seconds,
    );
    const roles = assignSceneRoles(split.durations.length);
    const prevRefsById = new Map(
      manifest.scenes.map((s) => [s.id, s.referenceAssetIds]),
    );
    scenes = buildDefaultScenes(
      manifest,
      split.durations,
      roles,
      sceneRefIds,
      split.editorialTrimNote,
    ).map((s) => {
      const existingRefs = prevRefsById.get(s.id);
      if (existingRefs && existingRefs.length > 0) {
        return { ...s, reference_asset_ids: existingRefs.slice(0, sceneRefLimit) };
      }
      return s;
    });
    totalDurationSeconds = split.totalPlannedSeconds;
    dependencyExplanation = `${scenes.length} sequential scenes (${split.durations.join("s + ")}s = ${totalDurationSeconds}s) maintaining visual continuity across ${manifest.brief.topic}.`;
  }

  // Write local storyboard documentation & machine-readable storyboard.json atomically
  const storyboardFiles = await writeStoryboardArtifacts(workspaceDir, manifest, {
    capabilities,
    totalDurationSeconds,
    dependencyExplanation,
    assets,
    scenes,
  });

  if (options.force && manifest.scenes.length > 0 && !options.confirmPrompt) {
    const prevById = new Map(manifest.scenes.map((s) => [s.id, s.referenceAssetIds]));
    const refsChanged = scenes.some((s) => {
      const prev = prevById.get(s.id) ?? [];
      const next = s.reference_asset_ids ?? [];
      return JSON.stringify(prev) !== JSON.stringify(next);
    });
    if (refsChanged) {
      throw new Error(
        "prompt_confirmation_required: Reference list or order changed; re-confirm video_prompt and pass --confirm-prompt.",
      );
    }
  }

  const putPayload: PutStoryboardRequest = {
    expected_revision: manifest.stateRevision,
    topic: manifest.brief.topic,
    category,
    total_duration_seconds: totalDurationSeconds,
    dependency_explanation: dependencyExplanation,
    assets,
    scenes,
  };

  const { intent } = await recordIntent(workspaceDir, {
    kind: "put_storyboard",
    idempotencyKey: createIdempotencyKey(`sb-rev${manifest.stateRevision}`),
    payload: putPayload,
  });

  let response: PutStoryboardResponse;
  try {
    response = await withTransientRetry(() =>
      client.putStoryboard(manifest.projectId!, putPayload),
    );
    await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
      resolvedId: `${response.project_id}:sb:${response.storyboard_revision}`,
    });
  } catch (err) {
    let surfaceErr: unknown = err;
    if (
      err instanceof GatewayError &&
      err.status === 409 &&
      err.code === "revision_conflict"
    ) {
      surfaceErr = new GatewayError(
        409,
        {
          code: "revision_conflict",
          message: `Storyboard revision conflict (expected_revision=${putPayload.expected_revision}): ${err.message}. Run \`status --sync\` and reconcile remote changes before re-running \`plan --force\`.`,
          retryable: false,
          request_id: err.requestId,
          details: err.details,
        },
        err,
      );
    }
    await updateIntentStatus(
      workspaceDir,
      intent.intentId,
      intentStatusForError(surfaceErr),
      { error: (surfaceErr as Error).message },
    );
    throw surfaceErr;
  }

  let updatedManifest = await reconcileStoryboard(workspaceDir, response);
  const setReference = client.setCharacterReference?.bind(client);
  if (manifest.scenes.length === 0 && capabilities.supports_character_reference && setReference) {
    for (const assetId of uploadedReferenceAssetIds.slice(0, 2)) {
      try {
        const attached = await withTransientRetry(() =>
          setReference(response.project_id, { asset_id: assetId }),
        );
        if (attached.state_revision === updatedManifest.stateRevision + 1) {
          updatedManifest = { ...updatedManifest, stateRevision: attached.state_revision };
          await writeManifest(workspaceDir, updatedManifest);
        }
      } catch (error) {
        // Keep the images already selected on the canvas when its slots are full.
        if (!(error instanceof GatewayError && error.code === "character_reference_limit")) throw error;
        break;
      }
    }
  }
  return {
    manifest: updatedManifest,
    capabilities,
    storyboard: { ...response, state_revision: updatedManifest.stateRevision },
    uploadedReferenceAssetIds,
    storyboardFiles,
  };
}

export async function reviseScenePrompts(
  workspaceDir: string,
  client: DeskGatewayClient,
  sceneId: string,
  prompts: Partial<Pick<StoryboardScene, "start_prompt" | "end_prompt" | "video_prompt">>,
): Promise<{
  manifest: ProjectManifest;
  scene: StoryboardScene;
  storyboardFiles: PlanProjectResult["storyboardFiles"];
}> {
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId) throw new Error("Workspace has no Relay project. Open the existing project before revising its scenes.");
  const snapshot = await withTransientRetry(() => client.getProject(projectId));
  const currentScene = snapshot.scenes.find((scene) => scene.id === sceneId);
  if (!currentScene) throw new Error(`Scene '${sceneId}' was not found in this project's storyboard.`);
  const scene = { ...currentScene, ...prompts };
  const scenes = snapshot.scenes.map((current) => current.id === sceneId ? scene : current);
  const totalDurationSeconds = scenes.reduce((seconds, current) => seconds + current.duration_seconds, 0);

  const priorArtifacts = await readFile(resolveWorkspacePath(workspaceDir, "storyboard/storyboard.json"), "utf8")
    .then((json) => JSON.parse(json) as {
      assets?: StoryboardAssetRef[];
      dependencyExplanation?: string;
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  const response = await client.putStoryboard(projectId, {
    expected_revision: snapshot.state_revision,
    topic: snapshot.topic,
    total_duration_seconds: totalDurationSeconds,
    scenes,
  });
  const updatedManifest = await reconcileStoryboard(workspaceDir, response);
  const storyboardFiles = await writeStoryboardArtifacts(workspaceDir, updatedManifest, {
    capabilities,
    totalDurationSeconds,
    dependencyExplanation: priorArtifacts?.dependencyExplanation ?? "",
    assets: priorArtifacts?.assets ?? [],
    scenes: response.scenes,
  });
  return { manifest: updatedManifest, scene, storyboardFiles };
}

async function discoverReferenceFiles(
  workspaceDir: string,
  manifest: ProjectManifest,
): Promise<string[]> {
  const discovered = new Set<string>();
  for (const rel of manifest.brief.referenceFiles) {
    discovered.add(toWorkspaceRelativePath(workspaceDir, rel));
  }

  const refsDir = resolveWorkspacePath(workspaceDir, "refs");
  try {
    const entries = await readdir(refsDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (IMAGE_MIME_BY_EXT[ext]) {
        discovered.add(`refs/${entry.name}`);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return [...discovered];
}

async function syncReferenceAssets(
  workspaceDir: string,
  client: DeskGatewayClient,
  manifest: ProjectManifest,
  capabilities: GatewayCapabilities,
): Promise<string[]> {
  const projectId = manifest.projectId!;
  const maxRefs = Math.max(
    capabilities.image.max_reference_assets,
    capabilities.video.max_reference_assets,
  );
  if (maxRefs === 0) return [];

  const refPaths = (await discoverReferenceFiles(workspaceDir, manifest)).slice(
    0,
    maxRefs,
  );
  if (refPaths.length === 0) return [];

  const remoteAssets = await listAllAssets(client, projectId, { kind: "reference" });
  const assetIds: string[] = [];

  for (const relPath of refPaths) {
    const absPath = resolveWorkspacePath(workspaceDir, relPath);
    const bytes = await readFile(absPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ext = path.extname(relPath).toLowerCase();
    const contentType = IMAGE_MIME_BY_EXT[ext] ?? "application/octet-stream";
    const filename = path.basename(relPath);

    // Check local manifest first
    const existingLocal = Object.values(manifest.assets).find(
      (a) => a.kind === "reference" && a.sha256 === sha256 && a.verified,
    );
    if (existingLocal) {
      assetIds.push(existingLocal.assetId);
      continue;
    }

    // Check remote assets by SHA-256
    const existingRemote = remoteAssets.find((a) => a.sha256 === sha256);
    if (existingRemote) {
      await registerVerifiedAsset(workspaceDir, {
        assetId: existingRemote.id,
        projectId,
        sceneId: null,
        jobId: null,
        kind: "reference",
        relativePath: relPath,
        contentType: existingRemote.content_type,
        expectedSha256: existingRemote.sha256,
        uploadedAt: existingRemote.created_at,
      });
      assetIds.push(existingRemote.id);
      continue;
    }

    const uploadPayload = {
      kind: "reference" as const,
      filename,
      content_type: contentType,
      sha256,
      content_base64: bytes.toString("base64"),
      metadata: { source_path: relPath },
    };

    const idempotencyKey = deterministicIdempotencyKey(`ref-${projectId}`, {
      filename,
      sha256,
    });

    const { intent } = await recordIntent(workspaceDir, {
      kind: "upload_asset",
      idempotencyKey,
      payload: { filename, sha256, kind: "reference" },
    });

    try {
      const uploaded = await withTransientRetry(() =>
        client.uploadAsset(projectId, uploadPayload, idempotencyKey),
      );
      await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
        resolvedId: uploaded.id,
      });
      await registerVerifiedAsset(workspaceDir, {
        assetId: uploaded.id,
        projectId,
        sceneId: null,
        jobId: null,
        kind: "reference",
        relativePath: relPath,
        contentType: uploaded.content_type,
        expectedSha256: uploaded.sha256,
        uploadedAt: uploaded.created_at,
      });
      assetIds.push(uploaded.id);
    } catch (err) {
      await updateIntentStatus(
        workspaceDir,
        intent.intentId,
        intentStatusForError(err),
        { error: (err as Error).message },
      );
      throw err;
    }
  }

  return assetIds;
}

function buildStoryboardAssetRefs(
  manifest: ProjectManifest,
  refAssetIds: string[],
): StoryboardAssetRef[] {
  const styleNote = manifest.brief.style
    ? `, ${manifest.brief.style} visual style`
    : "";
  return [
    {
      id: "lead-subject",
      name: `${manifest.brief.title} Primary Subject`,
      kind: "character",
      prompt: `Primary subject for ${manifest.brief.topic}${styleNote}`,
      uses_character_ref: refAssetIds.length > 0,
      ...(refAssetIds.length > 0 ? { reference_asset_ids: refAssetIds } : {}),
    },
  ];
}

function buildDefaultScenes(
  manifest: ProjectManifest,
  durations: number[],
  roles: SceneRole[],
  refAssetIds: string[],
  editorialTrimNote?: string,
): StoryboardScene[] {
  const topic = manifest.brief.topic;
  const stylePrefix = manifest.brief.style ? `${manifest.brief.style}, ` : "";
  const total = durations.length;

  const beatLabels: Record<SceneRole, string[]> = {
    hook: ["Opening Hook"],
    setup: ["Rising Setup"],
    body: ["Journey Progression", "Turning Point", "Climax Beat"],
    reward: ["Resolution & Payoff"],
  };

  let bodyIndex = 0;
  return durations.map((duration, idx) => {
    const role = roles[idx] ?? "body";
    const sceneId = `scene-${idx + 1}`;
    let name: string;
    if (role === "body") {
      const options = beatLabels.body;
      name = options[bodyIndex % options.length]!;
      if (durations.filter((_, j) => roles[j] === "body").length > 1) {
        name = `${name} ${bodyIndex + 1}`;
      }
      bodyIndex += 1;
    } else {
      name = beatLabels[role][0]!;
    }

    const isLast = idx === total - 1;
    const notes =
      isLast && editorialTrimNote
        ? editorialTrimNote
        : `Scene ${idx + 1} of ${total} (${role}) maintaining lighting and subject continuity.`;

    return {
      id: sceneId,
      name,
      role,
      duration_seconds: duration,
      editorial_trim_notes: notes,
      start_prompt: `${stylePrefix}Opening frame for ${name} (${role}): ${topic}.`,
      end_prompt: `${stylePrefix}Closing frame for ${name} (${role}), advancing: ${topic}.`,
      video_prompt: `${stylePrefix}Smooth cinematic motion for ${name} (${role}, ${duration}s): ${topic}.`,
      scale_anchor_desc: `Keep primary subject proportions consistent with scene 1 across ${manifest.brief.aspectRatio} frame`,
      state_change: `Beat ${idx + 1}/${total} progresses narrative arc (${role})`,
      ...(refAssetIds.length > 0 ? { reference_asset_ids: refAssetIds } : {}),
    };
  });
}

async function loadCustomScenesFile(
  scenesFile: string,
  capabilities: GatewayCapabilities,
  defaultRefIds: string[],
): Promise<{
  scenes: StoryboardScene[];
  totalDurationSeconds: number;
  category?: string;
  dependencyExplanation?: string;
  assets?: StoryboardAssetRef[];
}> {
  const raw = await readFile(path.resolve(scenesFile), "utf8");
  const parsed = JSON.parse(raw) as unknown;

  let rawScenes: StoryboardScene[];
  let category: string | undefined;
  let dependencyExplanation: string | undefined;
  let assets: StoryboardAssetRef[] | undefined;

  if (Array.isArray(parsed)) {
    rawScenes = parsed as StoryboardScene[];
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const container =
      obj.put_request && typeof obj.put_request === "object"
        ? (obj.put_request as Record<string, unknown>)
        : obj;
    if (!Array.isArray(container.scenes)) {
      throw new Error(`Invalid scenes file ${scenesFile}: expected 'scenes' array`);
    }
    rawScenes = container.scenes as StoryboardScene[];
    if (typeof container.category === "string") category = container.category;
    if (typeof container.dependency_explanation === "string") {
      dependencyExplanation = container.dependency_explanation;
    }
    if (Array.isArray(container.assets)) {
      assets = container.assets as StoryboardAssetRef[];
    }
  } else {
    throw new Error(`Invalid JSON structure in scenes file ${scenesFile}`);
  }

  if (rawScenes.length === 0) {
    throw new Error(`Scenes file ${scenesFile} must contain at least one scene`);
  }

  const supported = new Set(capabilities.video.supported_durations_seconds);
  const scenes: StoryboardScene[] = rawScenes.map((scene, idx) => {
    if (!supported.has(scene.duration_seconds)) {
      throw new Error(
        `Scene '${scene.id || idx + 1}' duration ${scene.duration_seconds}s is not supported by Relay capabilities [${[...supported].join(", ")}]`,
      );
    }
    return {
      ...scene,
      id: scene.id || `scene-${idx + 1}`,
      reference_asset_ids: Array.isArray(scene.reference_asset_ids)
        ? scene.reference_asset_ids.slice(0, capabilities.video.max_reference_assets)
        : defaultRefIds,
    };
  });

  const totalDurationSeconds = scenes.reduce((acc, s) => acc + s.duration_seconds, 0);
  return { scenes, totalDurationSeconds, category, dependencyExplanation, assets };
}

async function writeStoryboardArtifacts(
  workspaceDir: string,
  manifest: ProjectManifest,
  data: {
    capabilities: GatewayCapabilities;
    totalDurationSeconds: number;
    dependencyExplanation: string;
    assets: StoryboardAssetRef[];
    scenes: StoryboardScene[];
  },
): Promise<{ script: string; characters: string; storyboard: string }> {
  const scriptRel = "storyboard/script.md";
  const charsRel = "storyboard/characters.md";
  const sbRel = "storyboard/storyboard.json";

  const scriptLines: string[] = [
    `# ${manifest.brief.title}`,
    "",
    `- **Topic:** ${manifest.brief.topic}`,
    `- **Summary:** ${manifest.brief.summary}`,
    `- **Target Duration:** ${manifest.brief.targetDurationSeconds}s (Planned: ${data.totalDurationSeconds}s)`,
    `- **Aspect Ratio:** ${manifest.brief.aspectRatio}`,
    ...(manifest.brief.style ? [`- **Style:** ${manifest.brief.style}`] : []),
    "",
    "## Scene Breakdown",
    "",
  ];

  let cursor = 0;
  for (const scene of data.scenes) {
    const start = cursor;
    const end = cursor + scene.duration_seconds;
    cursor = end;
    scriptLines.push(
      `### ${scene.id}: ${scene.name} (${scene.role}, ${start}s-${end}s / ${scene.duration_seconds}s)`,
      "",
      `- **Start Frame:** ${scene.start_prompt}`,
      `- **Motion / Video:** ${scene.video_prompt}`,
      `- **End Frame:** ${scene.end_prompt}`,
      ...(scene.editorial_trim_notes ? [`- **Editorial Notes:** ${scene.editorial_trim_notes}`] : []),
      "",
    );
  }

  const charLines: string[] = [
    `# Visual & Subject Continuity — ${manifest.brief.title}`,
    "",
    "## Defined Assets",
    "",
  ];
  for (const asset of data.assets) {
    charLines.push(
      `### ${asset.name} (\`${asset.id}\`)`,
      `- **Kind:** ${asset.kind}`,
      `- **Prompt:** ${asset.prompt}`,
      `- **Reference Asset IDs:** ${asset.reference_asset_ids?.join(", ") || "none"}`,
      "",
    );
  }
  charLines.push("## Scene Continuity Anchors", "");
  for (const scene of data.scenes) {
    charLines.push(
      `- **${scene.id}:** Scale anchor: ${scene.scale_anchor_desc ?? "consistent proportions"} | State change: ${scene.state_change ?? "continuous progression"}`,
    );
  }
  charLines.push("");

  await atomicWriteFile(
    resolveWorkspacePath(workspaceDir, scriptRel),
    `${scriptLines.join("\n")}\n`,
  );
  await atomicWriteFile(
    resolveWorkspacePath(workspaceDir, charsRel),
    `${charLines.join("\n")}\n`,
  );
  await atomicWriteJson(resolveWorkspacePath(workspaceDir, sbRel), {
    projectId: manifest.projectId,
    topic: manifest.brief.topic,
    totalDurationSeconds: data.totalDurationSeconds,
    dependencyExplanation: data.dependencyExplanation,
    capabilitiesVideoDurations: data.capabilities.video.supported_durations_seconds,
    assets: data.assets,
    scenes: data.scenes,
    generatedAt: new Date().toISOString(),
  });

  return {
    script: scriptRel,
    characters: charsRel,
    storyboard: sbRel,
  };
}
