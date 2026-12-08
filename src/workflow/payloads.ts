import { GatewayError } from "../client/types.js";
import type { DeskGatewayClient, ListAssetsQuery, ListJobsQuery } from "../client/types.js";
import type {
  CreateJobRequest,
  CreateProjectRequest,
  GatewayAsset,
  GatewayCapabilities,
  GatewayJob,
  ManifestScene,
  NodeType,
  OrchestratorMode,
  ProjectBrief,
  ProjectManifest,
} from "../types.js";

/** Builds the canonical `POST /projects` payload from workspace brief & orchestrator. */
export function buildCreateProjectPayload(
  brief: ProjectBrief,
  orchestrator: OrchestratorMode,
): CreateProjectRequest {
  return {
    name: brief.title.trim().slice(0, 80),
    description: brief.summary.trim().slice(0, 500),
    topic: brief.topic,
    aspect_ratio: brief.aspectRatio,
    orchestrator,
    ...(brief.openaiAgentId ? { openai_agent_id: brief.openaiAgentId } : {}),
    ...(brief.museRecipients?.length ? { muse_recipients: brief.museRecipients } : {}),
    brief: {
      summary: brief.summary,
      target_duration_seconds: brief.targetDurationSeconds,
      ...(brief.style ? { style: brief.style } : {}),
    },
  };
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
): CreateJobRequest {
  const isVideo = nodeType === "video";
  const jobType = isVideo ? "video" : "image";

  const maxRefs = isVideo
    ? (capabilities?.video.max_reference_assets ?? 2)
    : (capabilities?.image.max_reference_assets ?? 4);

  const candidateRefs: string[] = [];
  if (isVideo) {
    // Prefer verified start/end keyframes when available, falling back to scene refs
    const startAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.startImagePath);
    const endAsset = findVerifiedSceneAssetId(manifest, scene.id, scene.endImagePath);
    if (startAsset) candidateRefs.push(startAsset);
    if (endAsset) candidateRefs.push(endAsset);
    for (const refId of scene.referenceAssetIds) {
      if (!candidateRefs.includes(refId)) candidateRefs.push(refId);
    }
  } else {
    for (const refId of scene.referenceAssetIds) {
      if (!candidateRefs.includes(refId)) candidateRefs.push(refId);
    }
  }

  const referenceAssetIds = candidateRefs.slice(0, Math.max(0, maxRefs));

  const prompt =
    nodeType === "start"
      ? scene.startPrompt
      : nodeType === "end"
        ? scene.endPrompt
        : scene.videoPrompt;

  return {
    scene_id: scene.id,
    job_type: jobType,
    node_type: nodeType,
    prompt,
    ...(isVideo ? { duration_seconds: scene.durationSeconds } : {}),
    aspect_ratio: manifest.brief.aspectRatio,
    ...(referenceAssetIds.length > 0 ? { reference_asset_ids: referenceAssetIds } : {}),
  };
}

function findVerifiedSceneAssetId(
  manifest: ProjectManifest,
  sceneId: string,
  relativePath?: string,
): string | undefined {
  if (!relativePath) return undefined;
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
