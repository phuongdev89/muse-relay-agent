import { resumeProject } from "../workflow/recovery.js";
import { asNumber, buildCommandRuntime, parseCommandArgs } from "./context.js";

export async function runResumeCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "sync-only": { type: "boolean" },
    "poll-interval-ms": { type: "string" },
    "timeout-ms": { type: "string" },
    "no-keyframes": { type: "boolean" },
    "keyframes-only": { type: "boolean" },
    "stop-after-keyframes": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk resume --workspace <dir> [--sync-only] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-keyframes] [--keyframes-only]",
    };
  }

  const client = await runtime.getClient();
  const result = await resumeProject({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    syncOnly: Boolean(parsed.values["sync-only"]),
    pollIntervalMs: asNumber(parsed.values["poll-interval-ms"], "poll-interval-ms"),
    timeoutMs: asNumber(parsed.values["timeout-ms"], "timeout-ms"),
    keyframes: parsed.values["no-keyframes"] ? false : undefined,
    keyframesOnly: Boolean(
      parsed.values["keyframes-only"] || parsed.values["stop-after-keyframes"],
    ),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    webUrl: result.manifest.webUrl,
    recoveredIntents: result.recoveredIntents,
    jobsSynced: result.jobsSynced,
    dispatchedJobIds: result.dispatchedJobIds,
    downloadedAssets: result.downloadedAssets,
    timedOut: result.timedOut,
    failedJobs: result.failedJobs.map((j) => ({
      jobId: j.jobId,
      sceneId: j.sceneId,
      nodeType: j.nodeType,
      errorCode: j.errorCode,
      errorMessage: j.errorMessage,
      retryable: j.retryable,
    })),
    cancelledJobs: result.cancelledJobs.map((j) => ({
      jobId: j.jobId,
      sceneId: j.sceneId,
      nodeType: j.nodeType,
    })),
    scenes: result.manifest.scenes.map((s) => ({
      id: s.id,
      status: s.status,
      startImagePath: s.startImagePath ?? null,
      endImagePath: s.endImagePath ?? null,
      videoPath: s.videoPath ?? null,
    })),
  };
}
