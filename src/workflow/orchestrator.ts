import type { DeskGatewayClient } from "../client/types.js";
import {
  createIdempotencyKey,
  readManifest,
  reconcileJob,
  recordIntent,
  writeManifest,
} from "../manifest.js";
import type {
  GatewayCapabilities,
  GatewayJob,
  ManifestJob,
  ManifestScene,
  NodeType,
  ProjectManifest,
} from "../types.js";
import { downloadVerifyAndRegisterAsset } from "./mediaVerify.js";
import {
  buildCreateJobPayload,
  sleep,
  withTransientRetry,
} from "./payloads.js";

export interface OrchestrateOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  capabilities?: GatewayCapabilities;
  pollIntervalMs?: number;
  timeoutMs?: number;
  keyframes?: boolean;
  /** When true, dispatch and download only `start`/`end` keyframes and stop before `video`. */
  keyframesOnly?: boolean;
  /** Optional hook/limit on transient createJob retries (default: 4). */
  maxCreateRetries?: number;
}

export interface OrchestrateResult {
  manifest: ProjectManifest;
  capabilities: GatewayCapabilities;
  dispatchedJobIds: string[];
  downloadedAssets: string[];
  failedJobs: ManifestJob[];
  cancelledJobs: ManifestJob[];
  timedOut: boolean;
}

/** Returns required node types in dependency order for a scene. */
export function getRequiredNodes(
  capabilities: GatewayCapabilities,
  keyframes?: boolean,
  keyframesOnly?: boolean,
): NodeType[] {
  if (keyframesOnly) {
    return ["start", "end"];
  }
  const useStartEnd =
    keyframes !== undefined
      ? keyframes
      : Boolean(capabilities.video.supports_start_end_frames);
  return useStartEnd ? ["start", "end", "video"] : ["video"];
}

/** Returns the most recent job recorded for `(sceneId, nodeType)`. */
export function getLatestJobForNode(
  manifest: ProjectManifest,
  sceneId: string,
  nodeType: NodeType,
): ManifestJob | undefined {
  const matching = Object.values(manifest.jobs)
    .filter((j) => j.sceneId === sceneId && j.nodeType === nodeType)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
  const manifest = await readManifest(workspaceDir);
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

  if (!changed) return manifest;
  const updated = { ...manifest, scenes: nextScenes };
  await writeManifest(workspaceDir, updated);
  return updated;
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
  const requiredNodes = getRequiredNodes(
    capabilities,
    options.keyframes,
    options.keyframesOnly,
  );
  const pollIntervalMs = Math.max(
    50,
    options.pollIntervalMs ?? capabilities.polling_interval_ms ?? 500,
  );
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;

  const dispatchedJobIds: string[] = [];
  const downloadedAssets: string[] = [];
  const projectId = manifest.projectId;
  let timedOut = false;

  for (;;) {
    manifest = await readManifest(workspaceDir);

    // 1. Download any succeeded jobs whose assets are not yet locally verified
    for (const job of Object.values(manifest.jobs)) {
      if (job.status !== "succeeded") continue;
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
        });
        downloadedAssets.push(relativePath);
        manifest = await readManifest(workspaceDir);
      }
    }

    // 2. Dispatch any ready nodes whose dependencies are satisfied
    for (const scene of manifest.scenes) {
      for (const nodeType of requiredNodes) {
        if (isNodeLocallyVerified(manifest, scene, nodeType)) continue;

        const latest = getLatestJobForNode(manifest, scene.id, nodeType);
        if (latest) {
          // Active, failed, or cancelled nodes are not auto-re-dispatched here
          continue;
        }

        // Enforce dependency order: `video` waits for `start` & `end` when enabled
        if (nodeType === "video") {
          const prereqsReady = requiredNodes
            .filter((n) => n !== "video")
            .every((prereq) => isNodeLocallyVerified(manifest, scene, prereq));
          if (!prereqsReady) continue;
        }

        const job = await dispatchSingleNodeJob({
          workspaceDir,
          client,
          projectId,
          manifest,
          scene,
          nodeType,
          capabilities,
          maxCreateRetries: options.maxCreateRetries,
        });
        dispatchedJobIds.push(job.id);
        manifest = await readManifest(workspaceDir);
      }
    }

    manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

    // 3. Collect remaining active jobs to poll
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
      if (hasJobChanged(active, updatedJob)) {
        await reconcileJob(workspaceDir, updatedJob);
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
  idempotencyKey?: string;
  maxCreateRetries?: number;
}

/**
 * Records a `create_job` pending intent BEFORE calling `client.createJob(...)`,
 * retries transient errors with the exact same `idempotencyKey`, and reconciles
 * the resulting `GatewayJob` into `project.json`.
 */
export async function dispatchSingleNodeJob(
  options: DispatchSingleNodeJobOptions,
): Promise<GatewayJob> {
  const { workspaceDir, client, projectId, manifest, scene, nodeType } = options;
  const payload = buildCreateJobPayload(
    manifest,
    scene,
    nodeType,
    options.capabilities,
  );
  const idempotencyKey =
    options.idempotencyKey ??
    createIdempotencyKey(`job-${scene.id}-${nodeType}`);

  await recordIntent(workspaceDir, {
    kind: "create_job",
    idempotencyKey,
    sceneId: scene.id,
    nodeType,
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
    prev.errorCode !== next.error_code
  );
}
