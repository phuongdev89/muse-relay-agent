import { readManifest, registerVerifiedAsset, resolveWorkspacePath } from "../manifest.js";
import { verifyMediaFile } from "../workflow/mediaVerify.js";
import { getLatestJobForNode } from "../workflow/orchestrator.js";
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
  if (reject) {
    if (!projectId || !job || job.status !== "succeeded" || !job.reviewCandidates ||
        (job.nodeType !== "start" && job.nodeType !== "end") ||
        getLatestJobForNode(manifest, job.sceneId, job.nodeType)?.jobId !== jobId) {
      throw new CliError("frame_candidate_not_found", "Select a completed keyframe candidate job to reject.");
    }
    const client = await runtime.getClient();
    const rejectFrame = client.rejectFrame?.bind(client);
    if (!rejectFrame) {
      throw new CliError("frame_rejection_unsupported", "This Gateway client does not support keyframe rejection.");
    }
    await withTransientRetry(() => rejectFrame(projectId, jobId, assetId));
    return { jobId, ...(assetId ? { assetId } : {}), sceneId: job.sceneId, nodeType: job.nodeType, rejected: true };
  }

  const asset = manifest.assets[assetId!];
  if (!projectId || !job || !asset?.verified || job.status !== "succeeded" ||
      !job.reviewCandidates || !job.assetIds.includes(assetId!) ||
      (job.nodeType !== "start" && job.nodeType !== "end") ||
      getLatestJobForNode(manifest, job.sceneId, job.nodeType)?.jobId !== jobId) {
    throw new CliError("frame_candidate_not_found", "Select a verified candidate from the latest completed keyframe job.");
  }
  const scene = manifest.scenes.find((scene) => scene.id === job.sceneId);
  const selected = job.nodeType === "start" ? scene?.startImagePath : scene?.endImagePath;
  if (selected && selected !== asset.relativePath) {
    throw new CliError("frame_already_selected", "This keyframe already has an approved image.");
  }

  const client = await runtime.getClient();
  const selectFrame = client.selectFrame?.bind(client);
  if (!selectFrame) throw new CliError("frame_selection_unsupported", "This Gateway client does not support keyframe selection.");
  await verifyMediaFile(resolveWorkspacePath(workspaceDir, asset.relativePath), asset.contentType, asset.sha256);
  await withTransientRetry(() => selectFrame(projectId, jobId, assetId!));
  await registerVerifiedAsset(workspaceDir, {
    ...asset,
    nodeType: job.nodeType,
    expectedSha256: asset.sha256,
  });
  return { jobId, assetId, sceneId: job.sceneId, nodeType: job.nodeType, path: asset.relativePath };
}
