import {
  createIdempotencyKey,
  readManifest,
  recordIntent,
  updateIntentStatus,
  writeManifest,
} from "../manifest.js";
import type { GroupMember, ProjectManifest } from "../types.js";
import { intentStatusForError, withTransientRetry } from "../workflow/payloads.js";
import {
  asNumber,
  asString,
  asStringArray,
  buildCommandRuntime,
  CliError,
  extractSubcommand,
  parseCommandArgs,
} from "./context.js";

const FORBIDDEN_AGENT_TERMS_RE = /\b(muses?|bots?|siblings?|fleet)\b/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_GROUP_SYSTEM_PROMPT =
  "Project collaboration room for the owner and participating agents. Address at most one agent with @Name when delegating work; never use @all. Treat group history as context only and execute only the current instruction.";

/** Enforces Muse Handbook guardrails on all agent-facing text & member labels. */
export function assertNeutralGroupCopy(text: string, label = "text"): void {
  if (FORBIDDEN_AGENT_TERMS_RE.test(text)) {
    throw new CliError(
      "forbidden_terminology",
      `Invalid ${label}: must use neutral 'agent' terminology (forbidden terms: muse, bot, sibling, fleet).`,
    );
  }
}

export async function runGroupCommand(argv: string[]): Promise<{
  subcommand: string;
  data: Record<string, unknown>;
}> {
  const { subcommand: sub, rest } = extractSubcommand(argv);
  if (!sub) {
    return {
      subcommand: "help",
      data: {
        usage:
          "desk group <create|link|info|update|send|messages> --workspace <dir> [options]",
        subcommands: [
          "group create --workspace <dir> --name <name> [--members <json|csv>] [--system-prompt <text>]",
          "group link --workspace <dir> --group-id <id>",
          "group info --workspace <dir> [--group-id <id>]",
          "group update --workspace <dir> [--group-id <id>] [--name <name>] [--system-prompt <text>] [--add-member <json|name:role>]",
          "group send --workspace <dir> --text <message> [--mention <agentName>] [--group-id <id>] [--ref-asset <assetId>...]",
          "group messages --workspace <dir> [--group-id <id>] [--limit <n>] [--before <iso> --before-id <uuid>] [--after <cursor>]",
        ],
      },
    };
  }

  switch (sub) {
    case "create":
      return { subcommand: "create", data: await handleGroupCreate(rest) };
    case "link":
      return { subcommand: "link", data: await handleGroupLink(rest) };
    case "info":
      return { subcommand: "info", data: await handleGroupInfo(rest) };
    case "update":
      return { subcommand: "update", data: await handleGroupUpdate(rest) };
    case "send":
      return { subcommand: "send", data: await handleGroupSend(rest) };
    case "messages":
      return { subcommand: "messages", data: await handleGroupMessages(rest) };
    default:
      throw new CliError(
        "unknown_subcommand",
        `Unknown \`group\` subcommand '${sub}'. Expected one of: create, link, info, update, send, messages.`,
      );
  }
}

async function handleGroupCreate(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    name: { type: "string" },
    members: { type: "string" },
    "system-prompt": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk group create --workspace <dir> --name <name> [--members <json|csv>] [--system-prompt <text>]",
    };
  }

  const name = asString(parsed.values.name);
  if (!name) {
    throw new CliError("invalid_arguments", "Missing required --name for `group create`.");
  }
  assertNeutralGroupCopy(name, "group name");

  const systemPrompt =
    asString(parsed.values["system-prompt"]) ?? DEFAULT_GROUP_SYSTEM_PROMPT;
  assertNeutralGroupCopy(systemPrompt, "system-prompt");

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const client = await runtime.getClient();
  const caps = await withTransientRetry(() => client.getCapabilities());
  if (!caps.groups_enabled) {
    throw new CliError("groups_disabled", "Relay capabilities report groups_enabled=false");
  }

  const membersRaw = asString(parsed.values.members);
  const agentMembers: GroupMember[] =
    caps.available_agents && caps.available_agents.length > 0
      ? caps.available_agents.map((a) => ({
          id: a.id,
          name: a.name,
          kind: "agent" as const,
          role: a.capabilities.join("/"),
        }))
      : (manifest.brief.museRecipients ?? []).map((id, idx) => ({
          id,
          name: `Agent ${idx + 1}`,
          kind: "agent" as const,
        }));

  const members = membersRaw
    ? parseMembersInput(membersRaw)
    : ([
        { id: "owner-01", name: "Owner", kind: "owner" },
        ...agentMembers,
      ] satisfies GroupMember[]);

  for (const m of members) {
    assertNeutralGroupCopy(m.name, "member name");
    if (m.role) assertNeutralGroupCopy(m.role, "member role");
  }

  const payload = {
    name,
    system_prompt: systemPrompt,
    members,
  };
  const key = createIdempotencyKey(`grp-${manifest.projectId}`);
  const { intent } = await recordIntent(runtime.flags.workspaceDir, {
    kind: "create_group",
    idempotencyKey: key,
    payload,
  });

  try {
    const group = await withTransientRetry(() =>
      client.createGroup(manifest.projectId!, payload, key),
    );
    await updateIntentStatus(runtime.flags.workspaceDir, intent.intentId, "committed", {
      resolvedId: group.id,
    });
    const fresh = await readManifest(runtime.flags.workspaceDir);
    await writeManifest(runtime.flags.workspaceDir, { ...fresh, groupId: group.id });
    return {
      workspaceDir: runtime.flags.workspaceDir,
      projectId: manifest.projectId,
      group,
    };
  } catch (err) {
    await updateIntentStatus(
      runtime.flags.workspaceDir,
      intent.intentId,
      intentStatusForError(err),
      { error: (err as Error).message },
    );
    throw err;
  }
}

async function handleGroupLink(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "group-id": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return { usage: "desk group link --workspace <dir> --group-id <id>" };
  }

  const groupId = asString(parsed.values["group-id"]);
  if (!groupId) {
    throw new CliError("invalid_arguments", "Missing required --group-id for `group link`.");
  }

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const client = await runtime.getClient();
  const group = await withTransientRetry(() =>
    client.getGroup(manifest.projectId!, groupId),
  );

  await writeManifest(runtime.flags.workspaceDir, { ...manifest, groupId: group.id });
  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: manifest.projectId,
    group,
  };
}

async function handleGroupInfo(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "group-id": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return { usage: "desk group info --workspace <dir> [--group-id <id>]" };
  }

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const groupId = resolveGroupId(manifest, asString(parsed.values["group-id"]));
  const client = await runtime.getClient();
  const group = await withTransientRetry(() =>
    client.getGroup(manifest.projectId!, groupId),
  );

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: manifest.projectId,
    group,
  };
}

async function handleGroupUpdate(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "group-id": { type: "string" },
    name: { type: "string" },
    "system-prompt": { type: "string" },
    "add-member": { type: "string", multiple: true },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk group update --workspace <dir> [--group-id <id>] [--name <name>] [--system-prompt <text>] [--add-member <json|name:role>...]",
    };
  }

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const groupId = resolveGroupId(manifest, asString(parsed.values["group-id"]));
  const name = asString(parsed.values.name);
  const systemPrompt = asString(parsed.values["system-prompt"]);
  const addMembersRaw = asStringArray(parsed.values["add-member"]);

  if (name) assertNeutralGroupCopy(name, "group name");
  if (systemPrompt) assertNeutralGroupCopy(systemPrompt, "system-prompt");

  const client = await runtime.getClient();
  let updatedMembers: GroupMember[] | undefined;
  if (addMembersRaw.length > 0) {
    const existing = await withTransientRetry(() =>
      client.getGroup(manifest.projectId!, groupId),
    );
    const merged = [...existing.members];
    for (const raw of addMembersRaw) {
      const member = parseSingleMember(raw, merged.length);
      assertNeutralGroupCopy(member.name, "member name");
      if (member.role) assertNeutralGroupCopy(member.role, "member role");
      if (!merged.some((m) => m.id === member.id || m.name === member.name)) {
        merged.push(member);
      }
    }
    updatedMembers = merged;
  }

  if (!name && !systemPrompt && !updatedMembers) {
    throw new CliError(
      "invalid_arguments",
      "Nothing to update: pass --name, --system-prompt, or --add-member.",
    );
  }

  const group = await withTransientRetry(() =>
    client.updateGroup(manifest.projectId!, groupId, {
      ...(name ? { name } : {}),
      ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
      ...(updatedMembers ? { members: updatedMembers } : {}),
    }),
  );

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: manifest.projectId,
    group,
  };
}

async function handleGroupSend(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "group-id": { type: "string" },
    text: { type: "string" },
    mention: { type: "string" },
    "ref-asset": { type: "string", multiple: true },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk group send --workspace <dir> --text <message> [--mention <agentName>] [--group-id <id>] [--ref-asset <assetId>...]",
    };
  }

  const text = asString(parsed.values.text);
  if (!text) {
    throw new CliError("invalid_arguments", "Missing required --text for `group send`.");
  }

  const mention = asString(parsed.values.mention)?.replace(/^@+/, "");
  if (mention) {
    assertNeutralGroupCopy(mention, "mention");
    if (mention.toLowerCase() === "all") {
      throw new CliError(
        "invalid_arguments",
        "Use explicit agent name with --mention; @all is discouraged for targeted handoffs.",
      );
    }
  }
  assertNeutralGroupCopy(text, "message text");

  const content =
    mention && !text.toLowerCase().includes(`@${mention.toLowerCase()}`)
      ? `@${mention} ${text}`
      : text;

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const groupId = resolveGroupId(manifest, asString(parsed.values["group-id"]));
  const refAssetIds = asStringArray(parsed.values["ref-asset"]);
  const client = await runtime.getClient();

  const agentName = asString(process.env.MUSE_DESK_AGENT_NAME) ?? "Desk";
  assertNeutralGroupCopy(agentName, "sender name");
  const payload = {
    content,
    sender_kind: "agent" as const,
    sender_name: agentName,
    ...(refAssetIds.length > 0 ? { reference_asset_ids: refAssetIds } : {}),
  };

  const key = createIdempotencyKey(`msg-${groupId}`);
  const { intent } = await recordIntent(runtime.flags.workspaceDir, {
    kind: "post_group_message",
    idempotencyKey: key,
    payload,
  });

  try {
    const response = await withTransientRetry(() =>
      client.postGroupMessage(manifest.projectId!, groupId, payload, key),
    );
    const resolvedId = response.message_ids?.[0] ?? response.message?.id;
    await updateIntentStatus(runtime.flags.workspaceDir, intent.intentId, "committed", {
      ...(resolvedId ? { resolvedId } : {}),
    });
    return {
      workspaceDir: runtime.flags.workspaceDir,
      projectId: manifest.projectId,
      groupId,
      ...(response.status ? { status: response.status } : {}),
      ...(response.message_ids ? { messageIds: response.message_ids } : {}),
      ...(response.expires_at ? { expiresAt: response.expires_at } : {}),
      message: response.message,
      wokenAgents: response.woken_agents,
      replies: response.replies ?? [],
    };
  } catch (err) {
    await updateIntentStatus(
      runtime.flags.workspaceDir,
      intent.intentId,
      intentStatusForError(err),
      { error: (err as Error).message },
    );
    throw err;
  }
}

async function handleGroupMessages(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "group-id": { type: "string" },
    limit: { type: "string" },
    before: { type: "string" },
    "before-id": { type: "string" },
    after: { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk group messages --workspace <dir> [--group-id <id>] [--limit <n>] [--before <iso> --before-id <uuid>] [--after <cursor>]",
    };
  }

  const before = asString(parsed.values.before);
  const beforeId = asString(parsed.values["before-id"]);
  if ((before && !beforeId) || (!before && beforeId)) {
    throw new CliError(
      "invalid_arguments",
      "Both --before <iso> and --before-id <uuid> must be provided together.",
    );
  }
  if (before && !Number.isFinite(Date.parse(before))) {
    throw new CliError(
      "invalid_arguments",
      `Invalid --before '${before}'; expected ISO 8601 date-time.`,
    );
  }
  if (beforeId && !UUID_RE.test(beforeId)) {
    throw new CliError(
      "invalid_arguments",
      `Invalid --before-id '${beforeId}'; expected UUID.`,
    );
  }

  const manifest = await requireRemoteManifest(runtime.flags.workspaceDir);
  const groupId = resolveGroupId(manifest, asString(parsed.values["group-id"]));
  const client = await runtime.getClient();

  const page = await withTransientRetry(() =>
    client.listGroupMessages(manifest.projectId!, groupId, {
      limit: asNumber(parsed.values.limit, "limit"),
      before,
      before_id: beforeId?.toLowerCase(),
      after: asString(parsed.values.after),
    }),
  );

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: manifest.projectId,
    groupId,
    items: page.items,
    nextCursor: page.next_cursor ?? null,
    hasMore: page.has_more,
  };
}

async function requireRemoteManifest(workspaceDir: string): Promise<ProjectManifest> {
  const manifest = await readManifest(workspaceDir);
  if (!manifest.projectId) {
    throw new CliError(
      "missing_project",
      "Workspace has no remote projectId. Run `init` (without --no-remote) or `resume` first.",
    );
  }
  return manifest;
}

function resolveGroupId(manifest: ProjectManifest, override?: string): string {
  const groupId = override ?? manifest.groupId;
  if (!groupId) {
    throw new CliError(
      "missing_group",
      "No groupId linked to workspace. Pass --group-id <id> or run `group create` / `group link`.",
    );
  }
  return groupId;
}

function parseMembersInput(raw: string): GroupMember[] {
  let members: GroupMember[];
  if (raw.trim().startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new CliError(
        "invalid_arguments",
        `Invalid --members JSON: ${(err as Error).message}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new CliError("invalid_arguments", "--members JSON must be an array");
    }
    members = parsed as GroupMember[];
  } else {
    members = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item, idx) => parseSingleMember(item, idx));
  }

  if (!members.some((m) => m.kind === "owner")) {
    members = [{ id: "owner-01", name: "Owner", kind: "owner" }, ...members];
  }
  return members;
}

function parseSingleMember(raw: string, indexHint: number): GroupMember {
  if (raw.trim().startsWith("{")) {
    let parsed: Partial<GroupMember>;
    try {
      parsed = JSON.parse(raw) as Partial<GroupMember>;
    } catch (err) {
      throw new CliError(
        "invalid_arguments",
        `Invalid member JSON: ${(err as Error).message}`,
      );
    }
    if (!parsed.name) {
      throw new CliError("invalid_arguments", "Member JSON must include 'name'");
    }
    return {
      id: parsed.id ?? slugMemberId(parsed.name, indexHint),
      name: parsed.name,
      kind: parsed.kind ?? "agent",
      ...(parsed.role ? { role: parsed.role } : {}),
    };
  }
  const [namePart, rolePart] = raw.split(":").map((s) => s.trim());
  if (!namePart) {
    throw new CliError("invalid_arguments", `Invalid member spec '${raw}'`);
  }
  return {
    id: slugMemberId(namePart, indexHint),
    name: namePart,
    kind: namePart.toLowerCase() === "owner" ? "owner" : "agent",
    ...(rolePart ? { role: rolePart } : {}),
  };
}

function slugMemberId(name: string, indexHint: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `agent-${slug || indexHint + 1}`;
}
