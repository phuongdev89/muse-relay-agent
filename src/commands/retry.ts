import type { NodeType } from "../types.js";
import { retryScene } from "../workflow/recovery.js";
import {
  asNumber,
  asString,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";

export async function runRetryCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    scene: { type: "string" },
    node: { type: "string" },
    "poll-interval-ms": { type: "string" },
    "timeout-ms": { type: "string" },
    "no-wait": { type: "boolean" },
    "review-candidates": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk retry --workspace <dir> --scene <sceneId> [--node <start|end|video>] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-wait] [--review-candidates]",
    };
  }

  const sceneId = asString(parsed.values.scene);
  if (!sceneId) {
    throw new CliError("invalid_arguments", "Missing required --scene <sceneId> for `retry`.");
  }

  const nodeRaw = asString(parsed.values.node);
  if (nodeRaw && nodeRaw !== "start" && nodeRaw !== "end" && nodeRaw !== "video") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --node '${nodeRaw}'; expected 'start', 'end', or 'video'.`,
    );
  }

  const client = await runtime.getClient();
  const result = await retryScene({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    sceneId,
    nodeType: nodeRaw as NodeType | undefined,
    wait: !parsed.values["no-wait"],
    reviewCandidates: Boolean(parsed.values["review-candidates"]),
    pollIntervalMs: asNumber(parsed.values["poll-interval-ms"], "poll-interval-ms"),
    timeoutMs: asNumber(parsed.values["timeout-ms"], "timeout-ms"),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    sceneId: result.sceneId,
    nodeType: result.nodeType,
    idempotencyKey: result.idempotencyKey,
    job: result.job,
    downloadedAssets: result.downloadedAssets,
  };
}
