import type { DeskGatewayClient } from "../client/types.js";
import {
  createIdempotencyKey,
  readManifest,
  reconcileJob,
  recordIntent,
  updateManifest,
} from "../manifest.js";
import type {
  CreateJobRequest,
  GatewayCapabilities,
  GatewayJob,
  ManifestJob,
  ManifestScene,
  NodeType,
  ProjectManifest,
  StudioType,
} from "../types.js";
import { downloadVerifyAndRegisterAsset } from "./mediaVerify.js";
import { reviseScene } from "./planner.js";
import {
  buildCreateJobPayload,
  buildVideoCapabilityWarnings,
  findSceneKeyframeAssetIds,
  resolveNodeTargetCount,
  sleep,
  supportsVideoFrameReferences,
  withTransientRetry,
  type VideoCapabilityWarning,
} from "./payloads.js";
import { JobProgressTracker, manifestJobToGatewayJob } from "./progressLogger.js";

export interface OrchestrateOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  capabilities?: GatewayCapabilities;
  pollIntervalMs?: number;
  timeoutMs?: number;
  keyframes?: boolean;
  /** When true, dispatch and download only `start`/`end` keyframes and stop before `video`. */
  keyframesOnly?: boolean;
  reviewCandidates?: boolean;
  /** When true, wait for all workers of active candidate jobs instead of returning early at >2/3. */
  noEarlyReview?: boolean;
  /** Optional hook/limit on transient createJob retries (default: 4). */
  maxCreateRetries?: number;
  /** Suppress real-time stderr progress logs during polling. */
  quiet?: boolean;
  /** Optional custom stderr writer (primarily for tests). */
  progressWriter?: (line: string) => void;
}

export interface OrchestrateResult {
  manifest: ProjectManifest;
  capabilities: GatewayCapabilities;
  dispatchedJobIds: string[];
  downloadedAssets: string[];
  failedJobs: ManifestJob[];
  cancelledJobs: ManifestJob[];
  timedOut: boolean;
  warnings?: VideoCapabilityWarning[];
}

/** Classifies `invalid_params` error messages and returns a payload patch if auto-fixable. */
export function classifyAndFixInvalidParams(
  payload: CreateJobRequest,
  errorMessage: string | null | undefined,
  verifiedFrameAssetIds?: string[],
): { fixable: boolean; patch?: Partial<CreateJobRequest> } {
  const msg = (errorMessage ?? "").toLowerCase();
  if (!msg) return { fixable: false };
  if (
    payload.job_type === "video" &&
    (msg.includes("max 2") || (msg.includes("frames") && msg.includes("reference")))
  ) {
    if (
      !verifiedFrameAssetIds ||
      verifiedFrameAssetIds.length !== 2 ||
      verifiedFrameAssetIds[0] === verifiedFrameAssetIds[1]
    ) {
      return { fixable: false };
    }
    return {
      fixable: true,
      patch: {
        video_mode: "frames",
        reference_asset_ids: verifiedFrameAssetIds.slice(0, 2),
      },
    };
  }
  if (
    payload.job_type === "video" &&
    (msg.includes("max 5") || (msg.includes("ingredients") && msg.includes("reference")))
  ) {
    return {
      fixable: true,
      patch: {
        video_mode: "ingredients",
        reference_asset_ids: (payload.reference_asset_ids ?? []).slice(0, 5),
      },
    };
  }
  return { fixable: false };
}

/** Returns required node types in dependency order for a scene. */
export function getRequiredNodes(
  capabilities: GatewayCapabilities,
  keyframes?: boolean,
  keyframesOnly?: boolean,
  studioType?: StudioType,
): NodeType[] {
  if (keyframesOnly) {
    return studioType === "ingredients" ? ["start"] : ["start", "end"];
  }
  if (studioType === "ingredients") {
    if (keyframes === false) {
      return ["video"];
    }
    if (
      capabilities.image.enabled === false &&
      capabilities.video.supports_frame_references === false
    ) {
      return ["video"];
    }
    return ["start", "video"];
  }
  const useStartEnd =
    keyframes !== undefined
      ? keyframes
      : supportsVideoFrameReferences(capabilities);
  return useStartEnd ? ["start", "end", "video"] : ["video"];
}

/** Returns true when received candidates strictly exceed 2/3 of expected count. */
export function isEarlyReviewReady(receivedCount: number, expectedCount: number): boolean {
  if (receivedCount <= 0 || expectedCount <= 0) return false;
  return receivedCount * 3 > expectedCount * 2;
}

/** Returns jobs belonging to the current unapproved/non-failed round for `(sceneId, nodeType)`. */
export function getCurrentRoundJobsForNode(
  manifest: ProjectManifest,
  sceneId: string,
  nodeType: NodeType,
): ManifestJob[] {
  const matching = Object.values(manifest.jobs)
    .filter((j) => j.sceneId === sceneId && j.nodeType === nodeType && !j.stale)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.jobId.localeCompare(b.jobId));
  let startIndex = 0;
  for (let i = matching.length - 1; i >= 0; i -= 1) {
    const job = matching[i]!;
    if (job.status === "failed" || job.status === "cancelled" || job.phase === "rejected") {
      startIndex = i + 1;
      break;
    }
    if (i > 0 && !job.topUp) {
      startIndex = i;
      break;
    }
  }
  return matching.slice(startIndex);
}

/** Returns the most recent active/current job recorded for `(sceneId, nodeType)`. */
export function getLatestJobForNode(
  manifest: ProjectManifest,
  sceneId: string,
  nodeType: NodeType,
): ManifestJob | undefined {
  const matching = Object.values(manifest.jobs)
    .filter((j) => j.sceneId === sceneId && j.nodeType === nodeType && !j.stale)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.jobId.localeCompare(b.jobId));
  return matching[matching.length - 1];
}

/** Checks whether `(scene, nodeType)` already has a locally verified asset. */
export function isNodeLocallyVerified(
  manifest: ProjectManifest,
  scene: ManifestScene,
  nodeType: NodeType,
): boolean {
  const relPath =
    nodeType === "start"
      ? scene.startImagePath
      : nodeType === "end"
        ? scene.endImagePath
        : scene.videoPath;
  if (!relPath) return false;
  const explicitAssetId =
    nodeType === "start"
      ? scene.startAssetId
      : nodeType === "end"
        ? scene.endAssetId
        : scene.videoAssetId;
  if (explicitAssetId && manifest.assets[explicitAssetId]?.verified) {
    return true;
  }
  return Object.values(manifest.assets).some(
    (asset) =>
      asset.sceneId === scene.id &&
      asset.relativePath === relPath &&
      asset.verified,
  );
}

/** Recomputes `scene.status` across all scenes from latest job states & verified outputs. */
export async function syncSceneStatuses(
  workspaceDir: string,
  requiredNodes: NodeType[],
): Promise<ProjectManifest> {
  return updateManifest(workspaceDir, (manifest) => {
    let changed = false;

    const nextScenes = manifest.scenes.map((scene) => {
      let nextStatus = scene.status;
      if (isNodeLocallyVerified(manifest, scene, "video")) {
        nextStatus = "ready";
      } else {
        const latestJobs = requiredNodes
          .map((n) => getLatestJobForNode(manifest, scene.id, n))
          .filter((j): j is ManifestJob => Boolean(j));

        if (latestJobs.some((j) => j.status === "queued" || j.status === "running")) {
          nextStatus = "generating";
        } else if (latestJobs.some((j) => j.status === "failed")) {
          nextStatus = "failed";
        } else if (latestJobs.some((j) => j.status === "cancelled")) {
          nextStatus = "cancelled";
        } else {
          nextStatus = "planned";
        }
      }

      if (nextStatus !== scene.status) {
        changed = true;
        return { ...scene, status: nextStatus };
      }
      return scene;
    });

    if (!changed) return null;
    return { ...manifest, scenes: nextScenes };
  });
}

/**
 * Dispatches unstarted scene jobs in dependency order (`start` & `end` before
 * `video`), persists intents + idempotency keys atomically BEFORE `createJob`,
 * polls active jobs, and downloads/verifies/registers completed outputs.
 */
export async function dispatchAndPollSceneJobs(
  options: OrchestrateOptions,
): Promise<OrchestrateResult> {
  const { workspaceDir, client } = options;
  let manifest = await readManifest(workspaceDir);
  if (!manifest.projectId) {
    throw new Error("Workspace has no projectId; run `init` or `resume` first.");
  }
  if (manifest.scenes.length === 0) {
    throw new Error("Workspace has no planned scenes; run `plan` first.");
  }

  const capabilities =
    options.capabilities ??
    (await withTransientRetry(() => client.getCapabilities()));
  const warnings = buildVideoCapabilityWarnings(capabilities, {
    studioType: manifest.brief.studioType,
    keyframes: options.keyframes,
  });
  if (!options.quiet && warnings.length > 0) {
    const warnWriter =
      options.progressWriter ?? ((line: string) => process.stderr.write(`${line}\n`));
    for (const warning of warnings) {
      warnWriter(`[warn:${warning.code}] ${warning.message}`);
    }
  }
  const requiredNodes = getRequiredNodes(
    capabilities,
    options.keyframes,
    options.keyframesOnly,
    manifest.brief.studioType,
  );
  const pollIntervalMs = Math.max(
    50,
    options.pollIntervalMs ?? capabilities.polling_interval_ms ?? 500,
  );
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;

  const dispatchedJobIds: string[] = [];
  const downloadedAssets: string[] = [];
  const invalidParamsRetriedNodes = new Set<string>();
  const projectId = manifest.projectId;
  const progressTracker = new JobProgressTracker({
    quiet: options.quiet,
    writer: options.progressWriter,
  });
  for (const existingJob of Object.values(manifest.jobs)) {
    if (existingJob.status === "queued" || existingJob.status === "running") {
      progressTracker.observe(manifestJobToGatewayJob(existingJob));
    }
  }
  let timedOut = false;

  for (;;) {
    manifest = await readManifest(workspaceDir);

    // 1. Download any succeeded jobs (or running reviewCandidates jobs) whose assets are not yet locally verified
    for (const job of Object.values(manifest.jobs)) {
      if (job.status !== "succeeded" && !(job.status === "running" && job.reviewCandidates)) {
        continue;
      }
      for (const assetId of job.assetIds) {
        const alreadyVerified = manifest.assets[assetId]?.verified;
        if (alreadyVerified) continue;
        const { relativePath } = await downloadVerifyAndRegisterAsset({
          workspaceDir,
          client,
          projectId,
          assetId,
          sceneId: job.sceneId,
          jobId: job.jobId,
          nodeType: job.nodeType,
          candidate: Boolean(
            job.reviewCandidates ||
              ((manifest.productionConfig?.qualityTier === "fast" ||
                manifest.productionConfig?.qaMode === "none") &&
                job.nodeType !== "video" &&
                job.assetIds.length > 1),
          ),
        });
        downloadedAssets.push(relativePath);
        manifest = await readManifest(workspaceDir);
      }
    }

    let frameReviewPending = manifest.scenes.some((scene) =>
      (["start", "end"] as const).some((nodeType) => {
        if (isNodeLocallyVerified(manifest, scene, nodeType)) return false;
        const roundJobs = getCurrentRoundJobsForNode(manifest, scene.id, nodeType);
        return roundJobs.some((job) =>
          job.reviewCandidates && (
            job.status === "queued" || job.status === "running" || job.status === "succeeded"
          ),
        );
      }),
    );

    // 2. Dispatch any ready nodes whose dependencies are satisfied (or top-up if target count increased)
    for (const scene of manifest.scenes) {
      for (const nodeType of requiredNodes) {
        if (isNodeLocallyVerified(manifest, scene, nodeType)) continue;

        const latest = getLatestJobForNode(manifest, scene.id, nodeType);
        const roundJobs = getCurrentRoundJobsForNode(manifest, scene.id, nodeType);
        const targetCount = resolveNodeTargetCount(manifest, scene, nodeType, options.reviewCandidates);

        if (latest) {
          if (roundJobs.length === 0) {
            // Active, failed, or cancelled nodes without a current round are not auto-re-dispatched here
            continue;
          }
          const canTopUp = Boolean(
            options.reviewCandidates ||
            roundJobs.some((j) => j.reviewCandidates || j.status === "queued" || j.status === "running"),
          );
          if (!canTopUp) continue;
          const sentCount = roundJobs.reduce((sum, j) => sum + (j.workerCount ?? 1), 0);
          const missingCount = targetCount - sentCount;
          if (missingCount <= 0) {
            continue;
          }
          const topUpJob = await dispatchSingleNodeJob({
            workspaceDir,
            client,
            projectId,
            manifest,
            scene,
            nodeType,
            capabilities,
            maxCreateRetries: options.maxCreateRetries,
            reviewCandidates: options.reviewCandidates,
            countOverride: missingCount,
            topUp: true,
          });
          dispatchedJobIds.push(topUpJob.id);
          progressTracker.observe(topUpJob);
          if (topUpJob.review_candidates && nodeType !== "video") frameReviewPending = true;
          manifest = await readManifest(workspaceDir);
          continue;
        }

        if (nodeType === "end" && manifest.brief.studioType !== "ingredients" &&
            !isNodeLocallyVerified(manifest, scene, "start")) {
          continue;
        }

        // Enforce dependency order: `video` waits for `start` & `end` when enabled
        if (nodeType === "video") {
          const prereqsReady = requiredNodes
            .filter((n) => n !== "video")
            .every((prereq) => isNodeLocallyVerified(manifest, scene, prereq));
          if (!prereqsReady) {
            continue;
          }
        }

        if (nodeType !== "video" && frameReviewPending) continue;

        if (
          nodeType === "start" &&
          manifest.brief.studioType === "ingredients"
        ) {
          if (capabilities.image.enabled === false) {
            throw new Error(
              `Cannot generate start frame for scene '${scene.id}' in ingredients mode: Gateway reports image.enabled=false and no verified start image is attached.`,
            );
          }
          if (!scene.startPrompt?.trim() && !scene.videoPrompt?.trim()) {
            throw new Error(
              `Cannot dispatch start frame for scene '${scene.id}' in ingredients mode: missing start_prompt.`,
            );
          }
        }

        let dispatchManifest = manifest;
        let dispatchScene = scene;
        if (
          nodeType === "video" &&
          manifest.brief.studioType === "ingredients"
        ) {
          const startAssetId =
            scene.startAssetId && manifest.assets[scene.startAssetId]?.verified
              ? scene.startAssetId
              : scene.startImagePath
                ? Object.values(manifest.assets).find(
                    (a) => a.sceneId === scene.id && a.relativePath === scene.startImagePath && a.verified,
                  )?.assetId
                : undefined;
          const sceneKeyframes = findSceneKeyframeAssetIds(manifest, scene.id);
          const effectiveIngredientsMax = Math.max(
            0,
            Math.min(capabilities.video.max_reference_assets, 5),
          );
          if (
            startAssetId &&
            (capabilities.video.supports_frame_references === false ||
              effectiveIngredientsMax < 1)
          ) {
            throw new Error(
              `Cannot attach start frame '${startAssetId}' to video for scene '${scene.id}': Gateway video capabilities do not allow frame references (supports_frame_references=${String(capabilities.video.supports_frame_references)}, max_reference_assets=${capabilities.video.max_reference_assets}).`,
            );
          }
          if (typeof client.reviseScene === "function" && startAssetId) {
            const hasStaleKeyframeRef = scene.referenceAssetIds.some(
              (id) => id !== startAssetId && sceneKeyframes.has(id),
            );
            const needsDeskRefSync =
              !scene.referenceAssetIds.includes(startAssetId) ||
              scene.referenceAssetIds[0] !== startAssetId ||
              scene.referenceAssetIds.length > effectiveIngredientsMax ||
              hasStaleKeyframeRef;
            if (needsDeskRefSync) {
              const nextRefs = [
                startAssetId,
                ...scene.referenceAssetIds
                  .filter((id) => id !== startAssetId && !sceneKeyframes.has(id))
                  .slice(0, Math.max(0, effectiveIngredientsMax - 1)),
              ];
              const revised = await reviseScene({
                workspaceDir,
                client,
                sceneId: scene.id,
                reference_asset_ids: nextRefs,
              });
              dispatchManifest = revised.manifest;
              dispatchScene = dispatchManifest.scenes.find((s) => s.id === scene.id) ?? scene;
            }
          }
        }

        const job = await dispatchSingleNodeJob({
          workspaceDir,
          client,
          projectId,
          manifest: dispatchManifest,
          scene: dispatchScene,
          nodeType,
          capabilities,
          maxCreateRetries: options.maxCreateRetries,
          reviewCandidates: options.reviewCandidates,
          keyframes: options.keyframes,
        });
        dispatchedJobIds.push(job.id);
        progressTracker.observe(job);
        if (job.review_candidates && nodeType !== "video") frameReviewPending = true;
        manifest = await readManifest(workspaceDir);
      }
    }

    manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

    // 3. Check if any reviewCandidates node is ready for early (>2/3) or completed review
    if (options.reviewCandidates) {
      let shouldPauseForReview = false;
      const seenUpdates = new Map<string, number>();
      for (const scene of manifest.scenes) {
        for (const nodeType of requiredNodes) {
          if (isNodeLocallyVerified(manifest, scene, nodeType)) continue;
          const roundJobs = getCurrentRoundJobsForNode(manifest, scene.id, nodeType).filter(
            (j) => j.reviewCandidates,
          );
          if (roundJobs.length === 0) continue;
          const expectedCount = roundJobs.reduce((sum, j) => sum + (j.workerCount ?? 1), 0);
          const verifiedIds = roundJobs
            .flatMap((j) => j.assetIds)
            .filter((id) => manifest.assets[id]?.verified);
          if (verifiedIds.length === 0) continue;

          const hasActive = roundJobs.some((j) => j.status === "queued" || j.status === "running");
          const hasSucceeded = roundJobs.some((j) => j.status === "succeeded");
          const maxSeen = Math.max(0, ...roundJobs.map((j) => j.earlyReviewSeenCount ?? 0));

          const completedReviewReady = !hasActive && hasSucceeded;
          const earlyReviewReady =
            !options.noEarlyReview &&
            hasActive &&
            isEarlyReviewReady(verifiedIds.length, expectedCount) &&
            verifiedIds.length > maxSeen;

          if (completedReviewReady || earlyReviewReady) {
            shouldPauseForReview = true;
            if (earlyReviewReady) {
              for (const rj of roundJobs) {
                if (rj.status === "running" || rj.status === "queued") {
                  seenUpdates.set(rj.jobId, verifiedIds.length);
                }
              }
            }
          }
        }
      }
      if (seenUpdates.size > 0) {
        manifest = await updateManifest(workspaceDir, (current) => {
          const nextJobs = { ...current.jobs };
          for (const [jId, seenCount] of seenUpdates) {
            const existing = nextJobs[jId];
            if (existing) {
              nextJobs[jId] = { ...existing, earlyReviewSeenCount: seenCount };
            }
          }
          return { ...current, jobs: nextJobs };
        });
      }
      if (shouldPauseForReview) {
        break;
      }
    }

    // 4. Collect remaining active jobs to poll
    const activeJobs = Object.values(manifest.jobs).filter(
      (j) => j.status === "queued" || j.status === "running",
    );
    if (activeJobs.length === 0) {
      break;
    }

    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }

    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));

    for (const active of activeJobs) {
      const updatedJob = await withTransientRetry(() =>
        client.getJob(projectId, active.jobId),
      );
      progressTracker.observe(updatedJob);
      if (hasJobChanged(active, updatedJob)) {
        await reconcileJob(workspaceDir, updatedJob);
        if (
          updatedJob.status === "failed" &&
          (updatedJob.error_code === "invalid_params" ||
            updatedJob.error_code === "invalid_input")
        ) {
          const nodeKey = `${updatedJob.scene_id}:${updatedJob.node_type}`;
          const scene = manifest.scenes.find((s) => s.id === updatedJob.scene_id);
          if (scene && !invalidParamsRetriedNodes.has(nodeKey)) {
            const basePayload = buildCreateJobPayload(
              manifest,
              scene,
              updatedJob.node_type,
              capabilities,
            );
            const verifiedFrameIds = [scene.startImagePath, scene.endImagePath]
              .map((relPath) =>
                relPath
                  ? Object.values(manifest.assets).find(
                      (a) =>
                        a.sceneId === scene.id &&
                        a.relativePath === relPath &&
                        a.verified,
                    )?.assetId
                  : undefined,
              )
              .filter((id): id is string => Boolean(id));
            const classified = classifyAndFixInvalidParams(
              basePayload,
              updatedJob.error_message,
              verifiedFrameIds,
            );
            if (classified.fixable && classified.patch) {
              const fixedPayload: CreateJobRequest = {
                ...basePayload,
                ...classified.patch,
              };
              if (JSON.stringify(fixedPayload) !== JSON.stringify(basePayload)) {
                invalidParamsRetriedNodes.add(nodeKey);
                const retried = await dispatchSingleNodeJob({
                  workspaceDir,
                  client,
                  projectId,
                  manifest,
                  scene,
                  nodeType: updatedJob.node_type,
                  capabilities,
                  payloadOverride: fixedPayload,
                  maxCreateRetries: options.maxCreateRetries,
                });
                dispatchedJobIds.push(retried.id);
                progressTracker.observe(retried);
              }
            }
          }
        }
      }
    }
  }

  manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

  const latestTerminalPerNode = manifest.scenes.flatMap((scene) =>
    requiredNodes
      .map((nodeType) => getLatestJobForNode(manifest, scene.id, nodeType))
      .filter((j): j is ManifestJob => Boolean(j)),
  );

  return {
    manifest,
    capabilities,
    dispatchedJobIds,
    downloadedAssets,
    failedJobs: latestTerminalPerNode.filter((j) => j.status === "failed"),
    cancelledJobs: latestTerminalPerNode.filter((j) => j.status === "cancelled"),
    timedOut,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface DispatchSingleNodeJobOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  projectId: string;
  manifest: ProjectManifest;
  scene: ManifestScene;
  nodeType: NodeType;
  capabilities?: GatewayCapabilities;
  payloadOverride?: CreateJobRequest;
  idempotencyKey?: string;
  maxCreateRetries?: number;
  countOverride?: number;
  topUp?: boolean;
  keyframes?: boolean;
  preferredAgent?: string;
  excludeAgentIds?: string[];
}

/**
 * Records a `create_job` pending intent BEFORE calling `client.createJob(...)`,
 * retries transient errors with the exact same `idempotencyKey`, and reconciles
 * the resulting `GatewayJob` into `project.json`.
 */
export async function dispatchSingleNodeJob(
  options: DispatchSingleNodeJobOptions & { reviewCandidates?: boolean; skipCharacterReferences?: boolean },
): Promise<GatewayJob> {
  const { workspaceDir, client, projectId, manifest, scene, nodeType } = options;
  const payload =
    options.payloadOverride ??
    buildCreateJobPayload(
      manifest,
      scene,
      nodeType,
      options.capabilities,
      options.reviewCandidates,
      options.countOverride !== undefined ||
      options.topUp !== undefined ||
      options.keyframes !== undefined ||
      options.preferredAgent !== undefined ||
      options.excludeAgentIds !== undefined
        ? {
            countOverride: options.countOverride,
            topUp: options.topUp,
            keyframes: options.keyframes,
            preferredAgent: options.preferredAgent,
            excludeAgentIds: options.excludeAgentIds,
          }
        : undefined,
    );
  if (options.skipCharacterReferences) {
    if (payload.job_type !== "video" || payload.video_mode !== "frames") {
      throw new Error("--skip-character-references only applies to frames video jobs.");
    }
    payload.skip_character_references = true;
  }
  const idempotencyKey =
    options.idempotencyKey ??
    createIdempotencyKey(`job-${scene.id}-${nodeType}`);

  await recordIntent(workspaceDir, {
    kind: "create_job",
    idempotencyKey,
    sceneId: scene.id,
    nodeType,
    reviewCandidates: payload.review_candidates,
    skipCharacterReferences: payload.skip_character_references,
    payload,
  });

  const job = await withTransientRetry(
    () => client.createJob(projectId, payload, idempotencyKey),
    { maxAttempts: options.maxCreateRetries ?? 4 },
  );

  await reconcileJob(workspaceDir, job);
  return job;
}

function hasJobChanged(prev: ManifestJob, next: GatewayJob): boolean {
  return (
    prev.status !== next.status ||
    prev.updatedAt !== next.updated_at ||
    prev.cancelRequested !== next.cancel_requested ||
    prev.assetIds.length !== next.asset_ids.length ||
    prev.errorCode !== next.error_code ||
    prev.distinctWorkerCount !== next.distinct_worker_count ||
    prev.qualityThresholdMet !== next.quality_threshold_met ||
    prev.qualityWarning !== next.quality_warning ||
    (prev.assignedAgent?.id ?? null) !== (next.assigned_agent?.id ?? null) ||
    (prev.assignedAgent?.name ?? null) !== (next.assigned_agent?.name ?? null) ||
    JSON.stringify(prev.subTasks ?? null) !== JSON.stringify(next.subTasks ?? null) ||
    JSON.stringify(prev.agentDistribution ?? null) !==
      JSON.stringify(next.agentDistribution ?? null)
  );
}
