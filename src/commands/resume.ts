import { getLatestJobForNode } from "../workflow/orchestrator.js";
import { resumeProject } from "../workflow/recovery.js";
import { asNumber, buildCommandRuntime, parseCommandArgs } from "./context.js";

export async function runResumeCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "sync-only": { type: "boolean" },
    "poll-interval-ms": { type: "string" },
    "timeout-ms": { type: "string" },
    "no-keyframes": { type: "boolean" },
    "keyframes-only": { type: "boolean" },
    "review-candidates": { type: "boolean" },
    "stop-after-keyframes": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk resume --workspace <dir> [--sync-only] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-keyframes] [--keyframes-only] [--review-candidates]",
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
    reviewCandidates: Boolean(parsed.values["review-candidates"]),
    keyframesOnly: Boolean(
      parsed.values["keyframes-only"] || parsed.values["stop-after-keyframes"],
    ),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    ...(result.manifest.manager ? { manager: result.manifest.manager } : {}),
    webUrl: result.manifest.webUrl,
    recoveredIntents: result.recoveredIntents,
    jobsSynced: result.jobsSynced,
    ...(result.manifest.orchestrator === "cinema_manager" ? {
      activeJobIds: Object.values(result.manifest.jobs)
        .filter((job) => job.status === "running" || job.status === "queued")
        .map((job) => job.jobId),
    } : {}),
    dispatchedJobIds: result.dispatchedJobIds,
    downloadedAssets: result.downloadedAssets,
    timedOut: result.timedOut,
    frameCandidates: Object.values(result.manifest.jobs)
      .filter((job) => job.reviewCandidates && job.status === "succeeded")
      .flatMap((job) => {
        const scene = result.manifest.scenes.find((scene) => scene.id === job.sceneId);
        const selected = job.nodeType === "start" ? scene?.startImagePath : scene?.endImagePath;
        const latestJob = getLatestJobForNode(result.manifest, job.sceneId, job.nodeType);
        return selected || latestJob?.jobId !== job.jobId ? [] : [{
          jobId: job.jobId,
          sceneId: job.sceneId,
          nodeType: job.nodeType,
          workerCount: job.workerCount,
          assets: job.assetIds.flatMap((id) => {
            const asset = result.manifest.assets[id];
            return asset?.verified ? [{ assetId: id, path: asset.relativePath }] : [];
          }),
        }];
      }),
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
