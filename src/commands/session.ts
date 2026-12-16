import { randomUUID } from "node:crypto";
import { HttpDeskGatewayClient } from "../client/httpClient.js";
import { readManifest } from "../manifest.js";
import { withTransientRetry } from "../workflow/payloads.js";
import { watchProduction } from "../workflow/productionSession.js";
import { syncProjectSnapshot } from "../workflow/recovery.js";
import {
  asString,
  buildCommandRuntime,
  CliError,
  extractSubcommand,
  parseCommandArgs,
  printJsonOutput,
} from "./context.js";
import { assertNeutralGroupCopy } from "./group.js";

const SESSION_USAGE = [
  "desk session watch --workspace <dir> --start [--group-id <id>]",
  "desk session watch --workspace <dir> --reconnect <session-id>",
  "desk session claim --workspace <dir> --message <id>",
  "desk session pause --workspace <dir> --message <id>",
  "desk session complete --workspace <dir> --message <id> [--text <reply>]",
];

export async function runSessionCommand(argv: string[]): Promise<{
  subcommand: string;
  data: Record<string, unknown>;
}> {
  const { subcommand, rest } = extractSubcommand(argv);
  const parsed = parseCommandArgs(rest, {
    start: { type: "boolean" },
    reconnect: { type: "string" },
    "group-id": { type: "string" },
    message: { type: "string" },
    text: { type: "string" },
  });
  if (!subcommand || parsed.values.help) {
    return { subcommand: "help", data: { usage: SESSION_USAGE } };
  }
  if (!["watch", "claim", "pause", "complete"].includes(subcommand)) {
    throw new CliError("unknown_subcommand", `Unknown session subcommand '${subcommand}'`);
  }
  if (parsed.positionals.length > 0) {
    throw new CliError("invalid_arguments", "Use --help for session options.");
  }

  const runtime = await buildCommandRuntime(parsed.values);
  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId || manifest.orchestrator !== "desk") {
    throw new CliError("desk_project_required", "A remote Desk project is required.");
  }
  const client = await runtime.getClient();
  if (!(client instanceof HttpDeskGatewayClient)) {
    throw new CliError("http_gateway_required", "Production sessions require an HTTP Gateway.");
  }
  const sessionId = asString(process.env.MUSE_DESK_SESSION_ID);
  const messageId = asString(parsed.values.message) ?? asString(process.env.MUSE_DESK_OWNER_MESSAGE_ID);
  const text = asString(parsed.values.text);

  if (subcommand === "watch") {
    const reconnect = asString(parsed.values.reconnect);
    if (Boolean(parsed.values.start) === Boolean(reconnect)) {
      throw new CliError("invalid_arguments", "Choose --start or --reconnect, depending on the production session.");
    }
    const groupId = asString(parsed.values["group-id"]);
    if (groupId && reconnect) {
      throw new CliError("invalid_arguments", "The project group is fixed for the existing session.");
    }
    let linkedGroup = groupId ?? manifest.groupId;
    const synchronize = async () => {
      const synced = await syncProjectSnapshot({
        workspaceDir,
        client,
        downloadSucceededAssets: false,
      });
      linkedGroup = groupId ?? synced.manifest.groupId;
      return synced.manifest.stateRevision;
    };
    const abort = new AbortController();
    const onStop = () => abort.abort();
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
    try {
      if (!reconnect) await synchronize();
      const launchId = randomUUID();
      const initial = !reconnect && !abort.signal.aborted
        ? await withTransientRetry(() => client.startProduction(projectId, {
          launch_id: launchId,
          ...(linkedGroup ? { group_id: linkedGroup } : {}),
        }))
        : undefined;
      const id = initial?.session_id ?? reconnect;
      if (!id) return { subcommand, data: { projectId } };
      const production = await watchProduction({
        client,
        projectId,
        sessionId: id,
        initial,
        synchronize,
        signal: abort.signal,
        emit: (event) => printJsonOutput(event, true),
      });
      return { subcommand, data: { projectId, session_id: id, production } };
    } finally {
      process.removeListener("SIGINT", onStop);
      process.removeListener("SIGTERM", onStop);
    }
  }

  if (!sessionId) {
    throw new CliError("desk_session_required", "Set MUSE_DESK_SESSION_ID from the current watch event.");
  }
  if (!messageId) {
    throw new CliError("invalid_arguments", "Provide the live owner message ID with --message.");
  }
  if (subcommand === "pause") {
    const production = await withTransientRetry(() => client.pauseProduction(projectId, sessionId, messageId));
    return { subcommand, data: { projectId, production } };
  }
  if (subcommand === "claim") {
    // Claim once. An indeterminate response must never be treated as permission
    // to execute the owner's request.
    const message = await client.claimProductionMessage(projectId, messageId);
    return { subcommand, data: { projectId, message } };
  }
  if (text) {
    assertNeutralGroupCopy(text, "reply");
    if (/(?:^|[^\p{L}\p{N}_.+-])@[\p{L}\p{N}_]/u.test(text)) {
      throw new CliError("invalid_arguments", "Owner replies are delivered without agent mentions.");
    }
  }
  const result = await withTransientRetry(() =>
    client.completeProductionMessage(projectId, messageId, text),
  );
  return { subcommand, data: { projectId, messageId, ...result } };
}
