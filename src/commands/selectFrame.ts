import path from "node:path";
import {
  readManifest,
  reconcileStoryboard,
  registerVerifiedAsset,
  resolveWorkspacePath,
  updateManifest,
} from "../manifest.js";
import type { ManifestScene, NodeType, ProjectManifest, StoryboardScene } from "../types.js";
import {
  materializeVerifiedNodeAsset,
  uploadDeduplicatedProjectImage,
  verifyMediaFile,
} from "../workflow/mediaVerify.js";
import {
  getCurrentRoundJobsForNode,
  getRequiredNodes,
  isEarlyReviewReady,
  syncSceneStatuses,
} from "../workflow/orchestrator.js";
import { findSceneKeyframeAssetIds, withTransientRetry } from "../workflow/payloads.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

function selectedPathForNode(scene: ManifestScene | undefined, nodeType: NodeType): string | undefined {
  if (!scene) return undefined;
  return nodeType === "start"
    ? scene.startImagePath
    : nodeType === "end"
      ? scene.endImagePath
      : scene.videoPath;
}

function selectedRoundIdsForNode(scene: ManifestScene | undefined, nodeType: NodeType): string[] {
  if (!scene) return [];
  if (nodeType === "start") {
    return scene.startSelectedRoundJobIds ?? (scene.startSelectedJobId ? [scene.startSelectedJobId] : []);
  }
  if (nodeType === "end") {
    return scene.endSelectedRoundJobIds ?? (scene.endSelectedJobId ? [scene.endSelectedJobId] : []);
  }
  return scene.videoSelectedRoundJobIds ?? (scene.videoSelectedJobId ? [scene.videoSelectedJobId] : []);
}

function downstreamNodesToReset(
  studioType: ProjectManifest["brief"]["studioType"],
  nodeType: NodeType,
): NodeType[] {
  if (nodeType === "start") {
    return studioType === "ingredients" ? ["video"] : ["end", "video"];
  }
  if (nodeType === "end") {
    return ["video"];
  }
  return [];
}

export async function runSelectFrameCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    job: { type: "string" },
    asset: { type: "string" },
    reject: { type: "boolean" },
    scene: { type: "string" },
    node: { type: "string" },
    file: { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk select-frame --workspace <dir> (--job <jobId> [--asset <assetId>] [--reject] | --scene <sceneId> --node <start|end> (--file <path> | --asset <assetId>))",
    };
  }
  const jobId = asString(parsed.values.job);
  const assetId = asString(parsed.values.asset);
  const reject = Boolean(parsed.values.reject);
  const sceneId = asString(parsed.values.scene);
  const nodeArg = asString(parsed.values.node);
  const fileArg = asString(parsed.values.file);

  const hasAttachMode = Boolean(sceneId || nodeArg || fileArg);
  const hasJobMode = Boolean(jobId || reject);
  if (hasAttachMode && hasJobMode) {
    throw new CliError(
      "invalid_arguments",
      "Cannot combine --job/--reject with direct attachment options (--scene, --node, --file).",
    );
  }

  if (hasAttachMode) {
    if (!sceneId || (nodeArg !== "start" && nodeArg !== "end")) {
      throw new CliError(
        "invalid_arguments",
        "Direct attachment requires --scene <sceneId> and --node start|end.",
      );
    }
    if ((fileArg && assetId) || (!fileArg && !assetId)) {
      throw new CliError(
        "invalid_arguments",
        "Direct attachment requires exactly one of --file <path> or --asset <assetId>.",
      );
    }

    const workspaceDir = runtime.flags.workspaceDir;
    const manifest = await readManifest(workspaceDir);
    const projectId = manifest.projectId;
    if (!projectId) {
      throw new CliError(
        "invalid_arguments",
        "Workspace has no projectId. Run `desk init` and `desk plan` first.",
      );
    }

    const client = await runtime.getClient();
    const remoteProject = await withTransientRetry(() => client.getProject(projectId));
    if (remoteProject.scenes.length === 0) {
      throw new CliError(
        "invalid_arguments",
        "Project has no storyboard scenes on Gateway. Run `desk plan` first.",
      );
    }
    const targetRemoteScene = remoteProject.scenes.find((s) => s.id === sceneId);
    if (!targetRemoteScene) {
      throw new CliError(
        "unknown_scene",
        `Scene '${sceneId}' does not exist in project storyboard.`,
      );
    }

    let resolvedAssetId: string;
    let sourceFilePath: string | undefined;
    if (fileArg) {
      sourceFilePath = path.resolve(fileArg);
      const uploaded = await uploadDeduplicatedProjectImage({
        workspaceDir,
        client,
        projectId,
        filePath: sourceFilePath,
        kind: "image",
        sourceLabel: path.basename(sourceFilePath),
      });
      resolvedAssetId = uploaded.asset.id;
    } else {
      resolvedAssetId = assetId!;
    }

    const localScene = manifest.scenes.find((s) => s.id === sceneId);
    const prevAssetId =
      nodeArg === "start"
        ? (targetRemoteScene.start_frame?.asset_id ?? localScene?.startAssetId ?? null)
        : (targetRemoteScene.end_frame?.asset_id ?? localScene?.endAssetId ?? null);

    const storyboardScenes: StoryboardScene[] = remoteProject.scenes.map((s) => ({
      id: s.id,
      name: s.name,
      role: s.role,
      duration_seconds: s.duration_seconds,
      ...(s.editorial_trim_notes !== undefined ? { editorial_trim_notes: s.editorial_trim_notes } : {}),
      start_prompt: s.start_prompt,
      end_prompt: s.end_prompt,
      video_prompt: s.video_prompt,
      ...(s.scale_anchor_desc !== undefined ? { scale_anchor_desc: s.scale_anchor_desc } : {}),
      ...(s.screen_direction !== undefined ? { screen_direction: s.screen_direction } : {}),
      ...(s.state_change !== undefined ? { state_change: s.state_change } : {}),
      ...(Array.isArray(s.reference_asset_ids) ? { reference_asset_ids: s.reference_asset_ids } : {}),
      ...(s.id === sceneId
        ? nodeArg === "start"
          ? { start_asset_id: resolvedAssetId }
          : { end_asset_id: resolvedAssetId }
        : {}),
    }));

    const totalDurationSeconds = storyboardScenes.reduce((acc, s) => acc + s.duration_seconds, 0);
    const response = await withTransientRetry(() =>
      client.putStoryboard(projectId, {
        expected_revision: remoteProject.state_revision,
        topic: remoteProject.topic ?? manifest.brief.topic,
        category: "animated-short",
        total_duration_seconds: totalDurationSeconds,
        dependency_explanation:
          manifest.brief.summary || remoteProject.topic || manifest.brief.title,
        scenes: storyboardScenes,
      }),
    );

    await reconcileStoryboard(workspaceDir, response);
    const { relativePath } = await materializeVerifiedNodeAsset({
      workspaceDir,
      client,
      projectId,
      assetId: resolvedAssetId,
      sceneId,
      nodeType: nodeArg,
      sourceFilePath,
    });

    const replaced = Boolean(prevAssetId && prevAssetId !== resolvedAssetId);
    const idempotentSame = prevAssetId === resolvedAssetId;
    const resetNodes = replaced ? downstreamNodesToReset(manifest.brief.studioType, nodeArg) : [];
    const staleDownstream = idempotentSame
      ? []
      : downstreamNodesToReset(manifest.brief.studioType, nodeArg);
    const resetNodeSet = new Set<NodeType>(resetNodes);
    const staleNodeSet = new Set<NodeType>(staleDownstream);
    const now = new Date().toISOString();

    await updateManifest(workspaceDir, (current) => {
      const nextJobs = { ...current.jobs };
      for (const [id, existingJob] of Object.entries(nextJobs)) {
        if (existingJob.sceneId !== sceneId) continue;
        if (existingJob.nodeType === nodeArg || staleNodeSet.has(existingJob.nodeType)) {
          nextJobs[id] = {
            ...existingJob,
            stale: true,
            ...(existingJob.status === "running" || existingJob.status === "queued"
              ? { status: "cancelled" as const, completedAt: now, updatedAt: now }
              : {}),
          };
        }
      }

      const nextScenes = current.scenes.map((curScene) => {
        if (curScene.id !== sceneId) return curScene;
        const updatedScene: ManifestScene = { ...curScene };
        if (nodeArg === "start") {
          updatedScene.startImagePath = relativePath;
          updatedScene.startAssetId = resolvedAssetId;
          delete updatedScene.startSelectedJobId;
          delete updatedScene.startSelectedRoundJobIds;
        } else {
          updatedScene.endImagePath = relativePath;
          updatedScene.endAssetId = resolvedAssetId;
          delete updatedScene.endSelectedJobId;
          delete updatedScene.endSelectedRoundJobIds;
        }
        if (resetNodeSet.has("end")) {
          delete updatedScene.endImagePath;
          delete updatedScene.endAssetId;
          delete updatedScene.endSelectedJobId;
          delete updatedScene.endSelectedRoundJobIds;
        }
        if (resetNodeSet.has("video")) {
          delete updatedScene.videoPath;
          delete updatedScene.videoAssetId;
          delete updatedScene.videoSelectedJobId;
          delete updatedScene.videoSelectedRoundJobIds;
        }
        return updatedScene;
      });

      return { ...current, jobs: nextJobs, scenes: nextScenes };
    });

    const caps = await withTransientRetry(() => client.getCapabilities()).catch(() => undefined);
    const requiredNodes = caps ? getRequiredNodes(caps) : (["start", "end", "video"] as NodeType[]);
    await syncSceneStatuses(workspaceDir, requiredNodes);

    return {
      mode: "attach",
      sceneId,
      nodeType: nodeArg,
      assetId: resolvedAssetId,
      path: relativePath,
      replaced,
      resetNodes,
      stateRevision: response.state_revision,
      storyboardRevision: response.storyboard_revision,
    };
  }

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
    if (!projectId || !job || (job.status !== "succeeded" && job.status !== "running") ||
        (!job.reviewCandidates && !(job.nodeType !== "video" && job.assetIds.length > 1)) ||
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
  const scene = job ? manifest.scenes.find((s) => s.id === job.sceneId) : undefined;
  const validNodeType = Boolean(
    job && (job.nodeType === "start" || job.nodeType === "end" || job.nodeType === "video"),
  );
  const validAssetScope = Boolean(
    projectId &&
      job &&
      scene &&
      asset?.verified &&
      asset.projectId === projectId &&
      asset.sceneId === job.sceneId &&
      (job.status === "succeeded" || job.status === "running") &&
      (job.reviewCandidates || (job.nodeType !== "video" && job.assetIds.length > 1)) &&
      job.assetIds.includes(assetId!) &&
      validNodeType,
  );
  if (!validAssetScope || !job || !scene || !asset || !projectId) {
    throw new CliError("frame_candidate_not_found", "Select a verified candidate from the current keyframe or video candidate round.");
  }

  const selected = selectedPathForNode(scene, job.nodeType);
  const approvedRoundIds = selectedRoundIdsForNode(scene, job.nodeType);
  const isSameApprovedAsset = Boolean(selected && selected === asset.relativePath);
  if (isSameApprovedAsset && (inCurrentRound || approvedRoundIds.length === 0 || approvedRoundIds.includes(jobId))) {
    const client = await runtime.getClient();
    const selectFrame = client.selectFrame?.bind(client);
    if (!selectFrame) throw new CliError("frame_selection_unsupported", "This Gateway client does not support candidate selection.");
    await verifyMediaFile(resolveWorkspacePath(workspaceDir, asset.relativePath), asset.contentType, asset.sha256);
    await withTransientRetry(() => selectFrame(projectId, jobId, assetId!));
    return {
      jobId,
      assetId,
      sceneId: job.sceneId,
      nodeType: job.nodeType,
      path: asset.relativePath,
      replaced: false,
      resetNodes: [] as NodeType[],
    };
  }

  if (!inCurrentRound) {
    throw new CliError(
      "frame_candidate_stale",
      "Candidate belongs to a superseded, cancelled, failed, or rejected round.",
    );
  }

  if (selected && selected !== asset.relativePath) {
    const existingApprovedAsset = Object.values(manifest.assets).find(
      (entry) => entry.sceneId === scene.id && entry.relativePath === selected && entry.verified,
    );
    const inSameApprovedRound =
      approvedRoundIds.length > 0
        ? roundJobs.some((r) => approvedRoundIds.includes(r.jobId))
        : Boolean(existingApprovedAsset?.jobId && roundJobs.some((r) => r.jobId === existingApprovedAsset.jobId));
    if (inSameApprovedRound) {
      throw new CliError("frame_already_selected", "This node already has an approved asset.");
    }
  }

  const hasActiveRoundJob = roundJobs.some((r) => r.status === "running" || r.status === "queued");
  if (hasActiveRoundJob) {
    const reviewRoundJobs = roundJobs.filter(
      (r) => r.reviewCandidates || (r.nodeType !== "video" && (r.workerCount ?? r.assetIds.length) > 1),
    );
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

  const client = await runtime.getClient();
  const selectFrame = client.selectFrame?.bind(client);
  if (!selectFrame) throw new CliError("frame_selection_unsupported", "This Gateway client does not support candidate selection.");
  await verifyMediaFile(resolveWorkspacePath(workspaceDir, asset.relativePath), asset.contentType, asset.sha256);
  // Keep previously approved assets untouched until Gateway confirms the new selection.
  await withTransientRetry(() => selectFrame(projectId, jobId, assetId!));
  await registerVerifiedAsset(workspaceDir, {
    ...asset,
    nodeType: job.nodeType,
    expectedSha256: asset.sha256,
  });

  const now = new Date().toISOString();
  const roundJobIds = roundJobs.map((rj) => rj.jobId);
  const replaced = Boolean(selected && selected !== asset.relativePath);
  const resetNodes = replaced ? downstreamNodesToReset(manifest.brief.studioType, job.nodeType) : [];
  const resetNodeSet = new Set<NodeType>(resetNodes);

  await updateManifest(workspaceDir, (current) => {
    const nextJobs = { ...current.jobs };
    const currentRoundSet = new Set(roundJobIds);
    for (const [id, existingJob] of Object.entries(nextJobs)) {
      if (existingJob.sceneId !== job.sceneId) continue;
      if (existingJob.nodeType === job.nodeType) {
        if (!currentRoundSet.has(id)) {
          if (!existingJob.stale) {
            nextJobs[id] = { ...existingJob, stale: true };
          }
          continue;
        }
        if (id === jobId && existingJob.status === "running") {
          nextJobs[id] = { ...existingJob, status: "succeeded", completedAt: now, updatedAt: now };
        } else if (id !== jobId && (existingJob.status === "running" || existingJob.status === "queued")) {
          nextJobs[id] = { ...existingJob, status: "cancelled", completedAt: now, updatedAt: now };
        }
      } else if (resetNodeSet.has(existingJob.nodeType) && !existingJob.stale) {
        nextJobs[id] = {
          ...existingJob,
          stale: true,
          ...(existingJob.status === "running" || existingJob.status === "queued"
            ? { status: "cancelled" as const, completedAt: now, updatedAt: now }
            : {}),
        };
      }
    }

    const sceneKeyframes =
      job.nodeType === "start" && current.brief.studioType === "ingredients"
        ? findSceneKeyframeAssetIds(current, job.sceneId)
        : undefined;

    const nextScenes = current.scenes.map((curScene) => {
      if (curScene.id !== job.sceneId) return curScene;
      const updatedScene: ManifestScene = { ...curScene };
      if (job.nodeType === "start") {
        updatedScene.startSelectedJobId = jobId;
        updatedScene.startSelectedRoundJobIds = roundJobIds;
        if (sceneKeyframes) {
          updatedScene.referenceAssetIds = updatedScene.referenceAssetIds.filter(
            (id) => id === assetId || !sceneKeyframes.has(id),
          );
        }
      } else if (job.nodeType === "end") {
        updatedScene.endSelectedJobId = jobId;
        updatedScene.endSelectedRoundJobIds = roundJobIds;
      } else {
        updatedScene.videoSelectedJobId = jobId;
        updatedScene.videoSelectedRoundJobIds = roundJobIds;
      }
      if (resetNodeSet.has("end")) {
        delete updatedScene.endImagePath;
        delete updatedScene.endSelectedJobId;
        delete updatedScene.endSelectedRoundJobIds;
      }
      if (resetNodeSet.has("video")) {
        delete updatedScene.videoPath;
        delete updatedScene.videoSelectedJobId;
        delete updatedScene.videoSelectedRoundJobIds;
      }
      return updatedScene;
    });

    return { ...current, jobs: nextJobs, scenes: nextScenes };
  });

  const caps = await withTransientRetry(() => client.getCapabilities()).catch(() => undefined);
  const requiredNodes = caps
    ? getRequiredNodes(caps, undefined, undefined, manifest.brief.studioType)
    : (manifest.brief.studioType === "ingredients"
        ? (["start", "video"] as NodeType[])
        : (["start", "end", "video"] as NodeType[]));
  await syncSceneStatuses(workspaceDir, requiredNodes);

  return {
    jobId,
    assetId,
    sceneId: job.sceneId,
    nodeType: job.nodeType,
    path: asset.relativePath,
    replaced,
    resetNodes,
  };
}
