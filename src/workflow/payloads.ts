import { GatewayError } from "../client/types.js";
import type { DeskGatewayClient, ListAssetsQuery, ListJobsQuery } from "../client/types.js";
import type {
  CreateJobRequest,
  CreateProjectRequest,
  GatewayAsset,
  GatewayCapabilities,
  GatewayJob,
  ManifestJob,
  ManifestScene,
  NodeType,
  OrchestratorMode,
  ProjectBrief,
  ProjectManifest,
  StudioType,
} from "../types.js";

export interface VideoCapabilityWarning {
  code: string;
  message: string;
  remediation: string;
  affectedSceneIds?: string[];
}

/** Returns true when the Gateway supports passing Start/End frame references to video jobs. */
export function supportsVideoFrameReferences(capabilities?: GatewayCapabilities): boolean {
  if (!capabilities) return true;
  if (capabilities.video.enabled === false) return false;
  if (capabilities.video.supports_start_end_frames === true) return true;
  if (typeof capabilities.video.supports_frame_references === "boolean") {
    return (
      capabilities.video.supports_frame_references &&
      capabilities.video.max_reference_assets >= 2
    );
  }
  return capabilities.video.max_reference_assets >= 2;
}

/** Builds structured warnings for Frames mode when exact locking or frame references are unavailable. */
export function buildVideoCapabilityWarnings(
  capabilities: GatewayCapabilities,
  options?: {
    studioType?: StudioType;
    keyframes?: boolean;
    affectedSceneIds?: string[];
  },
): VideoCapabilityWarning[] {
  const studioType = options?.studioType;
  const affected = options?.affectedSceneIds;
  const warnings: VideoCapabilityWarning[] = [];
  const hasFrameRefs = supportsVideoFrameReferences(capabilities);

  if (capabilities.video.supports_start_end_frames === false) {
    if (studioType === "start_end_frames" || (affected && affected.length > 0)) {
      warnings.push({
        code: "start_end_frames_unsupported",
        message: hasFrameRefs
          ? "Gateway capabilities report supports_start_end_frames=false; Start -> End images are sent as reference_asset_ids only, so generated video may drift from exact first/last frames."
          : "Gateway capabilities report supports_start_end_frames=false; exact first/last keyframe locking is not supported by this Gateway.",
        remediation:
          "Use studio-type 'ingredients' (single opening frame + detailed video_prompt end state) or route affected scenes to an external first/last frame service.",
        ...(affected && affected.length > 0 ? { affectedSceneIds: affected } : {}),
      });
    }
  }

  if (
    studioType !== "ingredients" &&
    options?.keyframes !== false &&
    !hasFrameRefs &&
    (studioType === "start_end_frames" || capabilities.video.supports_frame_references === false)
  ) {
    warnings.push({
      code: "frame_references_unsupported",
      message:
        "Gateway lacks video frame-reference support (supports_frame_references=false or max_reference_assets < 2); default Frames video will dispatch without Start/End frame references.",
      remediation:
        "Enable video_from_image on a Muse4AI video account, pass --no-keyframes when video_from_text is supported, or use an external service.",
      ...(affected && affected.length > 0 ? { affectedSceneIds: affected } : {}),
    });
  }

  return warnings;
}

/** Builds the canonical `POST /projects` payload from workspace brief & orchestrator. */
export function buildCreateProjectPayload(
  brief: ProjectBrief,
  orchestrator: OrchestratorMode,
  productionConfig?: ProjectManifest["productionConfig"],
): CreateProjectRequest {
  return {
    name: brief.title.trim().slice(0, 80),
    description: brief.summary.trim().slice(0, 500),
    topic: brief.topic,
    aspect_ratio: brief.aspectRatio,
    orchestrator,
    ...(brief.studioType ? { studio_type: brief.studioType } : {}),
    ...(brief.openaiAgentId ? { openai_agent_id: brief.openaiAgentId } : {}),
    ...(brief.museRecipients?.length ? { muse_recipients: brief.museRecipients } : {}),
    ...(productionConfig?.qualityTier ? { quality_tier: productionConfig.qualityTier } : {}),
    ...(productionConfig?.qaMode ? { qa_mode: productionConfig.qaMode } : {}),
    brief: {
      summary: brief.summary,
      target_duration_seconds: brief.targetDurationSeconds,
      ...(brief.style ? { style: brief.style } : {}),
    },
  };
}

/**
 * Resolves effective `review_candidates` flag from project quality preset vs CLI flag.
 * - `balanced`/`strict` (or `qaMode` `careful`/`strict`): always `true` even if flag omitted.
 * - `fast` (or `qaMode` `none`): always `false` even if `--review-candidates` is passed.
 * - Legacy projects without explicit preset: honors `explicitReviewFlag`.
 */
export function resolveEffectiveReviewCandidates(
  manifest: ProjectManifest,
  explicitReviewFlag?: boolean,
): boolean {
  const qaMode = manifest.productionConfig?.qaMode;
  const qualityTier = manifest.productionConfig?.qualityTier;
  if (qaMode === "careful" || qaMode === "strict") {
    return true;
  }
  if (qaMode === "none") {
    return false;
  }
  if (qualityTier === "balanced" || qualityTier === "strict") {
    return true;
  }
  if (qualityTier === "fast") {
    return false;
  }
  return Boolean(explicitReviewFlag);
}

/** Collects active/completed non-stale jobs that fell below their quality worker threshold. */
export function collectQualityWarnings(jobs: ManifestJob[]) {
  return jobs
    .filter(
      (j) =>
        !j.stale &&
        (j.status === "queued" || j.status === "running" || j.status === "succeeded") &&
        j.qualityThresholdMet === false,
    )
    .map((j) => ({
      jobId: j.jobId,
      sceneId: j.sceneId,
      nodeType: j.nodeType,
      qualityTier: j.qualityTier ?? null,
      distinctWorkerCount: j.distinctWorkerCount ?? 0,
      requiredMinWorkers: j.requiredMinWorkers ?? 1,
      warning:
        j.qualityWarning ??
        `Quality threshold not met (${j.distinctWorkerCount ?? 0}/${j.requiredMinWorkers ?? 1} distinct workers).`,
    }));
}

export function resolveExplicitNodeCount(
  manifest: ProjectManifest,
  scene: ManifestScene,
  nodeType: NodeType,
): number | undefined {
  if (nodeType === "video") {
    return scene.videoCount ?? manifest.productionConfig?.videoCount;
  }
  return scene.imageCount ?? manifest.productionConfig?.imageCount;
}

export function resolveNodeTargetCount(
  manifest: ProjectManifest,
  scene: ManifestScene,
  nodeType: NodeType,
  reviewCandidates?: boolean,
): number {
  return (
    resolveExplicitNodeCount(manifest, scene, nodeType) ??
    (nodeType === "video" ? 1 : reviewCandidates ? 4 : 1)
  );
}

/**
 * Builds the canonical `POST /projects/{id}/jobs` payload for a scene node.
 * Keeping this deterministic ensures `resumeProject` replays the exact same
 * payload fingerprint when recovering a crashed `create_job` intent.
 */
export function buildCreateJobPayload(
  manifest: ProjectManifest,
  scene: ManifestScene,
  nodeType: NodeType,
  capabilities?: GatewayCapabilities,
  reviewCandidates?: boolean,
  options?: {
    countOverride?: number;
    topUp?: boolean;
    keyframes?: boolean;
    preferredAgent?: string;
    excludeAgentIds?: string[];
  },
): CreateJobRequest {
  const isVideo = nodeType === "video";
  const jobType = isVideo ? "video" : "image";

  const maxRefs = isVideo
    ? (capabilities?.video.max_reference_assets ?? 2)
    : (capabilities?.image.max_reference_assets ?? 4);

  const candidateRefs: string[] = [];
  let videoMode: "frames" | "ingredients" | undefined;
  if (isVideo) {
    const studioType = manifest.brief.studioType ?? "start_end_frames";
    if (studioType === "ingredients") {
      videoMode = "ingredients";
      const startAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.startImagePath, scene.startAssetId);
      const sceneKeyframes = findSceneKeyframeAssetIds(manifest, scene.id);
      if (startAsset) {
        candidateRefs.push(startAsset);
      }
      for (const refId of scene.referenceAssetIds) {
        if (sceneKeyframes.has(refId)) continue;
        if (!candidateRefs.includes(refId)) candidateRefs.push(refId);
      }
    } else {
      // Start-End Frames: use verified Start & End in order Start -> End when available.
      const startAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.startImagePath, scene.startAssetId);
      const endAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.endImagePath, scene.endAssetId);
      const canUseFrameRefs = supportsVideoFrameReferences(capabilities);
      if (
        startAsset &&
        endAsset &&
        (startAsset !== endAsset || (scene.startAssetId === startAsset && scene.endAssetId === endAsset))
      ) {
        videoMode = "frames";
        if (canUseFrameRefs) {
          candidateRefs.push(startAsset, endAsset);
        }
      } else {
        const requireStartEndFrames =
          options?.keyframes !== false &&
          canUseFrameRefs &&
          Boolean(
            capabilities?.video.supports_start_end_frames ||
              capabilities?.video.supports_frame_references ||
              manifest.brief.studioType === "start_end_frames" ||
              scene.startImagePath ||
              scene.endImagePath,
          );
        if (requireStartEndFrames) {
          throw new Error(
            `Cannot dispatch video for scene '${scene.id}' in start_end_frames mode: both verified Start and End frames are required.`,
          );
        }
        if (manifest.brief.studioType === "start_end_frames") {
          videoMode = "frames";
        }
      }
    }
  } else {
    if (nodeType === "end" && manifest.brief.studioType !== "ingredients") {
      const startAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.startImagePath, scene.startAssetId);
      if (startAsset) candidateRefs.push(startAsset);
    }
    for (const refId of scene.referenceAssetIds) {
      if (!candidateRefs.includes(refId)) candidateRefs.push(refId);
    }
  }

  const effectiveMax = isVideo
    ? videoMode === "frames"
      ? (supportsVideoFrameReferences(capabilities) ? Math.min(maxRefs, 2) : 0)
      : Math.max(0, Math.min(maxRefs, 5))
    : maxRefs;
  if (isVideo && videoMode === "ingredients") {
    const startAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.startImagePath, scene.startAssetId);
    if (
      startAsset &&
      (capabilities?.video.supports_frame_references === false || effectiveMax < 1)
    ) {
      throw new Error(
        `Cannot attach start frame '${startAsset}' to video for scene '${scene.id}': Gateway video capabilities do not allow frame references.`,
      );
    }
  }
  const referenceAssetIds = candidateRefs.slice(0, Math.max(0, effectiveMax));

  const prompt =
    nodeType === "start"
      ? (scene.startPrompt?.trim()
          ? scene.startPrompt
          : manifest.brief.studioType === "ingredients" && scene.videoPrompt?.trim()
            ? scene.videoPrompt.trim()
            : scene.startPrompt)
      : nodeType === "end"
        ? scene.endPrompt
        : scene.videoPrompt;
  if (nodeType === "start" && manifest.brief.studioType === "ingredients" && !prompt?.trim()) {
    throw new Error(
      `Cannot build start job payload for scene '${scene.id}': missing start_prompt.`,
    );
  }

  const explicitCount = options?.countOverride ?? resolveExplicitNodeCount(manifest, scene, nodeType);
  const qaMode = manifest.productionConfig?.qaMode;
  const qualityTier = manifest.productionConfig?.qualityTier;
  const isPresetQa =
    qaMode === "careful" ||
    qaMode === "strict" ||
    (qaMode === undefined && (qualityTier === "balanced" || qualityTier === "strict"));
  const effectiveReview = resolveEffectiveReviewCandidates(manifest, reviewCandidates);

  const reviewFrame = !isVideo && effectiveReview;
  const reviewVideo =
    isVideo &&
    effectiveReview &&
    (isPresetQa || (explicitCount !== undefined && explicitCount > 1));
  const effectiveCount = explicitCount ?? (reviewFrame ? 4 : undefined);
  if (reviewFrame && capabilities?.supports_frame_candidate_review !== true) {
    throw new GatewayError(422, {
      code: "frame_review_unsupported",
      message: "Update the Relay Gateway before requesting keyframe candidate review.",
      retryable: false,
    });
  }

  return {
    scene_id: scene.id,
    job_type: jobType,
    node_type: nodeType,
    ...(effectiveCount !== undefined && (options?.countOverride !== undefined || effectiveCount > 1 || reviewFrame || reviewVideo)
      ? { count: effectiveCount }
      : {}),
    ...(reviewFrame || reviewVideo ? { review_candidates: true } : {}),
    ...(options?.topUp ? { top_up: true } : {}),
    prompt,
    ...(isVideo ? { duration_seconds: scene.durationSeconds } : {}),
    ...(isVideo && videoMode ? { video_mode: videoMode } : {}),
    aspect_ratio: manifest.brief.aspectRatio,
    ...(referenceAssetIds.length > 0 ? { reference_asset_ids: referenceAssetIds } : {}),
    ...(options?.preferredAgent ? { preferred_agent: options.preferredAgent } : {}),
    ...(options?.excludeAgentIds?.length ? { exclude_agent_ids: options.excludeAgentIds } : {}),
  };
}

/**
 * Returns asset IDs belonging to start/end keyframes of `sceneId` so stale
 * keyframes (e.g. a replaced start frame A) are never kept in `reference_asset_ids`.
 */
export function findSceneKeyframeAssetIds(
  manifest: ProjectManifest,
  sceneId: string,
): Set<string> {
  const scene = manifest.scenes.find((s) => s.id === sceneId);
  const ids = new Set<string>();
  for (const asset of Object.values(manifest.assets)) {
    if (asset.sceneId !== sceneId) continue;
    if (
      (scene?.startImagePath && asset.relativePath === scene.startImagePath) ||
      (scene?.endImagePath && asset.relativePath === scene.endImagePath)
    ) {
      ids.add(asset.assetId);
      continue;
    }
    const jobNode = asset.jobId ? manifest.jobs[asset.jobId]?.nodeType : undefined;
    if (jobNode === "start" || jobNode === "end") {
      ids.add(asset.assetId);
      continue;
    }
    const fileName = asset.relativePath.split("/").pop() ?? "";
    if (
      (asset.kind === "image" || asset.kind === "reference") &&
      (fileName.startsWith("start") || fileName.startsWith("end"))
    ) {
      ids.add(asset.assetId);
    }
  }
  return ids;
}

function findVerifiedSceneAssetId(
  manifest: ProjectManifest,
  sceneId: string,
  relativePath?: string,
  explicitAssetId?: string,
): string | undefined {
  if (!relativePath) return undefined;
  if (explicitAssetId && manifest.assets[explicitAssetId]?.verified) {
    return explicitAssetId;
  }
  const match = Object.values(manifest.assets).find(
    (asset) =>
      asset.sceneId === sceneId &&
      asset.relativePath === relativePath &&
      asset.verified,
  );
  return match?.assetId;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
}

/**
 * Executes an async operation, retrying only on retryable `GatewayError`
 * instances (e.g., 503, 429, 502, 504, or network drops).
 */
export async function withTransientRetry<T>(
  operation: () => Promise<T>,
  options?: RetryOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 4);
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? 200);

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const isRetryable = err instanceof GatewayError && err.retryable;
      if (!isRetryable || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
}

/** Fetches all paginated jobs for a project. */
export async function listAllJobs(
  client: DeskGatewayClient,
  projectId: string,
  query?: Omit<ListJobsQuery, "cursor">,
): Promise<GatewayJob[]> {
  const items: GatewayJob[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await withTransientRetry(() =>
      client.listJobs(projectId, { ...query, limit: query?.limit ?? 100, cursor }),
    );
    items.push(...page.items);
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return items;
}

/** Fetches all paginated assets for a project. */
export async function listAllAssets(
  client: DeskGatewayClient,
  projectId: string,
  query?: Omit<ListAssetsQuery, "cursor">,
): Promise<GatewayAsset[]> {
  const items: GatewayAsset[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await withTransientRetry(() =>
      client.listAssets(projectId, { ...query, limit: query?.limit ?? 100, cursor }),
    );
    items.push(...page.items);
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return items;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Returns `"failed"` only when Relay explicitly rejected the request with a
 * non-retryable `GatewayError`; keeps `"pending"` on transient/network errors so
 * `resume` can safely recover via the stored `idempotencyKey`.
 */
export function intentStatusForError(err: unknown): "pending" | "failed" {
  if (err instanceof GatewayError && !err.retryable) {
    return "failed";
  }
  return "pending";
}
