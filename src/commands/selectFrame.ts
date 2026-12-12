import { readManifest, registerVerifiedAsset, resolveWorkspacePath, updateManifest } from "../manifest.js";
import { verifyMediaFile } from "../workflow/mediaVerify.js";
import { getCurrentRoundJobsForNode, isEarlyReviewReady } from "../workflow/orchestrator.js";
import { withTransientRetry } from "../workflow/payloads.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

export async function runSelectFrameCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    job: { type: "string" },
    asset: { type: "string" },
    reject: { type: "boolean" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return { usage: "desk select-frame --workspace <dir> --job <jobId> [--asset <assetId>] [--reject]" };
  }
  const jobId = asString(parsed.values.job);
  const assetId = asString(parsed.values.asset);
  const reject = Boolean(parsed.values.reject);
  if (!jobId || (!reject && !assetId)) {
    throw new CliError("invalid_arguments", "Select a job and asset from frameCandidates using --job and --asset (or pass --reject to reject candidates).");
  }

  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  const job = manifest.jobs[jobId];
  const roundJobs = job ? getCurrentRoundJobsForNode(manifest, job.sceneId, job.nodeType) : [];
  const inCurrentRound = Boolean(job && roundJobs.some((r) => r.jobId === jobId));
  if (reject) {
    if (!projectId || !job || (job.status !== "succeeded" && job.status !== "running") || !job.reviewCandidates ||
        (job.nodeType !== "start" && job.nodeType !== "end" && job.nodeType !== "video") ||
        !inCurrentRound) {
      throw new CliError("frame_candidate_not_found", "Select a completed or active candidate job to reject.");
    }
    const client = await runtime.getClient();
    const rejectFrame = client.rejectFrame?.bind(client);
    if (!rejectFrame) {
      throw new CliError("frame_rejection_unsupported", "This Gateway client does not support keyframe rejection.");
    }
    await withTransientRetry(() => rejectFrame(projectId, jobId, assetId));
    if (!assetId) {
      await updateManifest(workspaceDir, (current) => {
        const nextJobs = { ...current.jobs };
        for (const rj of getCurrentRoundJobsForNode(current, job.sceneId, job.nodeType)) {
          nextJobs[rj.jobId] = { ...rj, phase: "rejected" };
        }
        return { ...current, jobs: nextJobs };
      });
    }
    return { jobId, ...(assetId ? { assetId } : {}), sceneId: job.sceneId, nodeType: job.nodeType, rejected: true };
  }

  const asset = manifest.assets[assetId!];
  if (!projectId || !job || !asset?.verified || (job.status !== "succeeded" && job.status !== "running") ||
      !job.reviewCandidates || !job.assetIds.includes(assetId!) ||
      (job.nodeType !== "start" && job.nodeType !== "end" && job.nodeType !== "video") ||
      !inCurrentRound) {
    throw new CliError("frame_candidate_not_found", "Select a verified candidate from the current keyframe or video candidate round.");
  }
  const hasActiveRoundJob = roundJobs.some((r) => r.status === "running" || r.status === "queued");
  if (hasActiveRoundJob) {
    const reviewRoundJobs = roundJobs.filter((r) => r.reviewCandidates);
    const expectedCount = reviewRoundJobs.reduce((sum, r) => sum + (r.workerCount ?? 1), 0);
    const receivedCount = new Set(
      reviewRoundJobs.flatMap((r) => r.assetIds).filter((id) => manifest.assets[id]?.verified),
    ).size;
    if (!isEarlyReviewReady(receivedCount, expectedCount)) {
      throw new CliError(
        "early_selection_threshold_not_met",
        `Cannot select early while round is active: received ${receivedCount}/${expectedCount} (requires > 2/3).`,
      );
    }
  }
  const scene = manifest.scenes.find((scene) => scene.id === job.sceneId);
  const selected =
    job.nodeType === "start"
      ? scene?.startImagePath
      : job.nodeType === "end"
        ? scene?.endImagePath
        : scene?.videoPath;
  if (selected && selected !== asset.relativePath) {
    throw new CliError("frame_already_selected", "This node already has an approved asset.");
  }

  const client = await runtime.getClient();
  const selectFrame = client.selectFrame?.bind(client);
  if (!selectFrame) throw new CliError("frame_selection_unsupported", "This Gateway client does not support candidate selection.");
  await verifyMediaFile(resolveWorkspacePath(workspaceDir, asset.relativePath), asset.contentType, asset.sha256);
  await withTransientRetry(() => selectFrame(projectId, jobId, assetId!));
  await registerVerifiedAsset(workspaceDir, {
    ...asset,
    nodeType: job.nodeType,
    expectedSha256: asset.sha256,
  });
  const now = new Date().toISOString();
  await updateManifest(workspaceDir, (current) => {
    const nextJobs = { ...current.jobs };
    let jobsUpdated = false;
    for (const rj of getCurrentRoundJobsForNode(current, job.sceneId, job.nodeType)) {
      if (rj.jobId === jobId && rj.status === "running") {
        nextJobs[rj.jobId] = { ...rj, status: "succeeded", completedAt: now, updatedAt: now };
        jobsUpdated = true;
      } else if (rj.jobId !== jobId && (rj.status === "running" || rj.status === "queued")) {
        nextJobs[rj.jobId] = { ...rj, status: "cancelled", completedAt: now, updatedAt: now };
        jobsUpdated = true;
      }
    }
    return jobsUpdated ? { ...current, jobs: nextJobs } : null;
  });
  return { jobId, assetId, sceneId: job.sceneId, nodeType: job.nodeType, path: asset.relativePath };
}
