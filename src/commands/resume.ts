import {
  getCurrentRoundJobsForNode,
  isEarlyReviewReady,
  isNodeLocallyVerified,
} from "../workflow/orchestrator.js";
import type { NodeType } from "../types.js";
import { collectQualityWarnings } from "../workflow/payloads.js";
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
    "no-early-review": { type: "boolean" },
    "wait-all": { type: "boolean" },
    "stop-after-keyframes": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk resume --workspace <dir> [--sync-only] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-keyframes] [--keyframes-only] [--review-candidates] [--no-early-review|--wait-all] [--quiet|-q]",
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
    reviewCandidates: parsed.values["review-candidates"] ? true : undefined,
    noEarlyReview: Boolean(parsed.values["no-early-review"] || parsed.values["wait-all"]),
    keyframesOnly: Boolean(
      parsed.values["keyframes-only"] || parsed.values["stop-after-keyframes"],
    ),
    quiet: runtime.flags.quiet,
  });

  const collectCandidates = (nodeTypes: NodeType[]) =>
    result.manifest.scenes.flatMap((scene) =>
      nodeTypes.flatMap((nodeType) => {
        if (isNodeLocallyVerified(result.manifest, scene, nodeType)) return [];
        const roundJobs = getCurrentRoundJobsForNode(result.manifest, scene.id, nodeType)
          .filter((job) => job.reviewCandidates || (job.nodeType !== "video" && job.assetIds.length > 1));
        if (roundJobs.length === 0) return [];
        const hasActive = roundJobs.some((j) => j.status === "queued" || j.status === "running");
        const expectedCount = roundJobs.reduce((sum, j) => sum + (j.workerCount ?? 1), 0);
        const assets = roundJobs.flatMap((job) =>
          job.assetIds.flatMap((id) => {
            const asset = result.manifest.assets[id];
            return asset?.verified ? [{ assetId: id, jobId: job.jobId, path: asset.relativePath }] : [];
          }),
        );
        if (assets.length === 0) return [];
        const primaryJob = roundJobs.find((j) => j.assetIds.some((id) => result.manifest.assets[id]?.verified)) ?? roundJobs[roundJobs.length - 1]!;
        return [{
          jobId: primaryJob.jobId,
          sceneId: scene.id,
          nodeType,
          workerCount: expectedCount,
          expectedCount,
          receivedCount: assets.length,
          earlyReview: hasActive,
          thresholdMet: isEarlyReviewReady(assets.length, expectedCount),
          assets,
        }];
      }),
    );

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    ...(result.manifest.manager ? { manager: result.manifest.manager } : {}),
    ...(result.manifest.productionConfig?.qualityTier
      ? { qualityTier: result.manifest.productionConfig.qualityTier }
      : {}),
    ...(result.manifest.productionConfig?.qaMode
      ? { qaMode: result.manifest.productionConfig.qaMode }
      : {}),
    ...(result.manifest.productionConfig?.qualityRequirements
      ? { qualityRequirements: result.manifest.productionConfig.qualityRequirements }
      : {}),
    qualityWarnings: collectQualityWarnings(Object.values(result.manifest.jobs)),
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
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
    ...(result.timedOut
      ? {
          activeJobs: Object.values(result.manifest.jobs)
            .filter((job) => job.status === "queued" || job.status === "running")
            .map((job) => ({
              jobId: job.jobId,
              sceneId: job.sceneId,
              nodeType: job.nodeType,
              status: job.status,
              assignedAgent: job.assignedAgent ? { ...job.assignedAgent } : null,
              ...(job.subTasks !== undefined ? { subTasks: structuredClone(job.subTasks) } : {}),
              ...(job.agentDistribution !== undefined
                ? { agentDistribution: { ...job.agentDistribution } }
                : {}),
            })),
        }
      : {}),
    frameCandidates: collectCandidates(["start", "end"]),
    videoCandidates: collectCandidates(["video"]),
    failedJobs: result.failedJobs.map((j) => ({
      jobId: j.jobId,
      sceneId: j.sceneId,
      nodeType: j.nodeType,
      assignedAgent: j.assignedAgent ? { ...j.assignedAgent } : null,
      assigned_agent: j.assignedAgent ? { ...j.assignedAgent } : null,
      errorCode: j.errorCode,
      error_code: j.errorCode,
      errorMessage: j.errorMessage,
      error_message: j.errorMessage,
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
