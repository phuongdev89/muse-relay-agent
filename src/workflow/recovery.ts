import path from "node:path";
import type { DeskGatewayClient } from "../client/types.js";
import {
  computePayloadFingerprint,
  createIdempotencyKey,
  readManifest,
  reconcileJob,
  reconcileProjectSnapshot,
  registerVerifiedAsset,
  updateIntentStatus,
} from "../manifest.js";
import type {
  GatewayCapabilities,
  GatewayJob,
  NodeType,
  PendingIntent,
  ProjectManifest,
} from "../types.js";
import { downloadVerifyAndRegisterAsset } from "./mediaVerify.js";
import {
  dispatchAndPollSceneJobs,
  dispatchSingleNodeJob,
  getRequiredNodes,
  isNodeLocallyVerified,
  syncSceneStatuses,
} from "./orchestrator.js";
import {
  buildCreateJobPayload,
  buildCreateProjectPayload,
  listAllAssets,
  listAllJobs,
  sleep,
  withTransientRetry,
} from "./payloads.js";

export interface SyncSnapshotOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  downloadSucceededAssets?: boolean;
}

export interface SyncSnapshotResult {
  manifest: ProjectManifest;
  jobsSynced: number;
  assetsDownloaded: string[];
}

/**
 * Pulls authoritative snapshot from Relay (`getProject`, `listJobs`, `listAssets`),
 * reconciles `project.json`, and optionally downloads/verifies any missing
 * succeeded outputs.
 */
export async function syncProjectSnapshot(
  options: SyncSnapshotOptions,
): Promise<SyncSnapshotResult> {
  const { workspaceDir, client } = options;
  let manifest = await readManifest(workspaceDir);
  if (!manifest.projectId) {
    throw new Error("Workspace has no remote projectId to sync.");
  }

  const projectId = manifest.projectId;
  const project = await withTransientRetry(() => client.getProject(projectId));
  manifest = await reconcileProjectSnapshot(workspaceDir, project);

  // If storyboard revision or group_id advanced on Relay while intents were pending, commit them
  for (const intent of manifest.pendingIntents) {
    if (
      intent.status === "pending" &&
      intent.kind === "put_storyboard" &&
      project.storyboard_revision > 0 &&
      project.scenes.length > 0
    ) {
      await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
        resolvedId: `${project.id}:sb:${project.storyboard_revision}`,
      });
    } else if (
      intent.status === "pending" &&
      intent.kind === "create_group" &&
      project.group_id
    ) {
      await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
        resolvedId: project.group_id,
      });
    }
  }

  const jobs = await listAllJobs(client, projectId);
  for (const job of jobs) {
    await reconcileJob(workspaceDir, job);
  }

  const remoteAssets = await listAllAssets(client, projectId);
  const remoteById = new Map(remoteAssets.map((a) => [a.id, a]));
  const assetsDownloaded: string[] = [];

  if (options.downloadSucceededAssets !== false) {
    manifest = await readManifest(workspaceDir);
    for (const job of jobs) {
      if (job.status !== "succeeded") continue;
      for (const assetId of job.asset_ids) {
        if (manifest.assets[assetId]?.verified) continue;
        const { relativePath } = await downloadVerifyAndRegisterAsset({
          workspaceDir,
          client,
          projectId,
          assetId,
          sceneId: job.scene_id,
          jobId: job.id,
          nodeType: job.node_type,
          remoteAsset: remoteById.get(assetId),
          candidate: job.review_candidates ?? manifest.jobs[job.id]?.reviewCandidates,
        });
        assetsDownloaded.push(relativePath);
        manifest = await readManifest(workspaceDir);
      }
    }
  }

  const caps = await withTransientRetry(() => client.getCapabilities()).catch(
    () => undefined,
  );
  const requiredNodes = caps
    ? getRequiredNodes(caps)
    : (["start", "end", "video"] as NodeType[]);
  manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

  return {
    manifest,
    jobsSynced: jobs.length,
    assetsDownloaded,
  };
}

export interface ResumeProjectOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  syncOnly?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  keyframes?: boolean;
  keyframesOnly?: boolean;
  reviewCandidates?: boolean;
}

export interface ResumeProjectResult {
  manifest: ProjectManifest;
  capabilities: GatewayCapabilities;
  recoveredIntents: Array<{
    intentId: string;
    kind: PendingIntent["kind"];
    idempotencyKey: string;
    resolvedId?: string;
    action: "replayed" | "matched_remote";
  }>;
  jobsSynced: number;
  dispatchedJobIds: string[];
  downloadedAssets: string[];
  failedJobs: ProjectManifest["jobs"][string][];
  cancelledJobs: ProjectManifest["jobs"][string][];
  timedOut: boolean;
}

/**
 * Crash-safe recovery & resumption workflow:
 * 1. Reads `project.json`
 * 2. Resolves any `pending` intents first (`create_project`, `create_job`, etc.)
 *    replaying with the EXACT SAME `idempotencyKey`
 * 3. Fetches Relay snapshot and reconciles `project.json` + missing assets
 * 4. Continues dispatching/polling remaining scene jobs unless `syncOnly` is true.
 */
export async function resumeProject(
  options: ResumeProjectOptions,
): Promise<ResumeProjectResult> {
  const { workspaceDir, client } = options;
  let manifest = await readManifest(workspaceDir);
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  const recoveredIntents: ResumeProjectResult["recoveredIntents"] = [];

  // Step 2a: Resolve pending `create_project` intent if projectId is not yet saved
  if (!manifest.projectId) {
    const pendingCreate = manifest.pendingIntents.find(
      (i) => i.status === "pending" && i.kind === "create_project",
    );
    if (!pendingCreate) {
      throw new Error(
        "Workspace has no projectId and no pending create_project intent. Re-run `init` without --no-remote.",
      );
    }

    const createPayload = buildCreateProjectPayload(
      manifest.brief,
      manifest.orchestrator,
    );
    const project = await withTransientRetry(() =>
      client.createProject(createPayload, pendingCreate.idempotencyKey),
    );
    await updateIntentStatus(
      workspaceDir,
      pendingCreate.intentId,
      "committed",
      { resolvedId: project.id },
    );
    manifest = await reconcileProjectSnapshot(workspaceDir, project);
    recoveredIntents.push({
      intentId: pendingCreate.intentId,
      kind: pendingCreate.kind,
      idempotencyKey: pendingCreate.idempotencyKey,
      resolvedId: project.id,
      action: "replayed",
    });
  }

  const projectId = manifest.projectId!;

  // Step 2b: Resolve pending `create_job` intents using listJobs match or idempotent replay
  manifest = await readManifest(workspaceDir);
  const pendingJobIntents = manifest.pendingIntents.filter(
    (i) => i.status === "pending" && i.kind === "create_job",
  );

  if (pendingJobIntents.length > 0) {
    const remoteJobs = await listAllJobs(client, projectId);
    const byIdemKey = new Map(remoteJobs.map((j) => [j.idempotency_key, j]));

    for (const intent of pendingJobIntents) {
      const existing = byIdemKey.get(intent.idempotencyKey);
      if (existing) {
        await reconcileJob(workspaceDir, existing);
        recoveredIntents.push({
          intentId: intent.intentId,
          kind: intent.kind,
          idempotencyKey: intent.idempotencyKey,
          resolvedId: existing.id,
          action: "matched_remote",
        });
        continue;
      }

      const scene = manifest.scenes.find((s) => s.id === intent.sceneId);
      const nodeType = intent.nodeType ?? "video";
      if (!scene) {
        await updateIntentStatus(workspaceDir, intent.intentId, "failed", {
          error: `Scene '${intent.sceneId ?? "<unknown>"}' not found during recovery`,
        });
        continue;
      }

      let payload = buildCreateJobPayload(
        manifest, scene, nodeType, capabilities, intent.reviewCandidates,
      );
      if (nodeType === "end" && computePayloadFingerprint(payload) !== intent.payloadHash) {
        // Older End intents were submitted without the Start frame reference.
        const legacyPayload = buildCreateJobPayload(
          manifest, { ...scene, startImagePath: undefined }, nodeType, capabilities, intent.reviewCandidates,
        );
        if (computePayloadFingerprint(legacyPayload) === intent.payloadHash) {
          payload = legacyPayload;
        }
      }
      const replayedJob = await withTransientRetry(() =>
        client.createJob(projectId, payload, intent.idempotencyKey),
      );
      await reconcileJob(workspaceDir, replayedJob);
      recoveredIntents.push({
        intentId: intent.intentId,
        kind: intent.kind,
        idempotencyKey: intent.idempotencyKey,
        resolvedId: replayedJob.id,
        action: "replayed",
      });
    }
  }

  // Step 2c: Reconcile any pending `upload_asset` intents against remote assets
  manifest = await readManifest(workspaceDir);
  const pendingUploads = manifest.pendingIntents.filter(
    (i) => i.status === "pending" && i.kind === "upload_asset",
  );
  if (pendingUploads.length > 0) {
    const remoteAssets = await listAllAssets(client, projectId);
    for (const intent of pendingUploads) {
      const matched = remoteAssets.find((a) => {
        const refHash = computePayloadFingerprint({
          filename: a.filename,
          sha256: a.sha256,
          kind: a.kind,
        });
        const exportHash = computePayloadFingerprint({
          filename: a.filename,
          sha256: a.sha256,
          kind: a.kind,
          is_export: a.is_export,
        });
        return intent.payloadHash === refHash || intent.payloadHash === exportHash;
      });
      if (matched) {
        await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
          resolvedId: matched.id,
        });
        const rel =
          matched.kind === "export"
            ? "exports/final.mp4"
            : manifest.brief.referenceFiles.find(
                (rf) => path.posix.basename(rf) === matched.filename,
              );
        if (rel && !manifest.assets[matched.id]) {
          await registerVerifiedAsset(workspaceDir, {
            assetId: matched.id,
            projectId,
            sceneId: matched.scene_id,
            jobId: matched.job_id,
            kind: matched.kind,
            relativePath: rel,
            contentType: matched.content_type,
            expectedSha256: matched.sha256,
            uploadedAt: matched.created_at,
          });
        }
        recoveredIntents.push({
          intentId: intent.intentId,
          kind: intent.kind,
          idempotencyKey: intent.idempotencyKey,
          resolvedId: matched.id,
          action: "matched_remote",
        });
      }
    }
  }

  // Step 3: Pull Relay snapshot & reconcile
  const synced = await syncProjectSnapshot({
    workspaceDir,
    client,
    downloadSucceededAssets: true,
  });

  if (options.syncOnly) {
    const requiredNodes = getRequiredNodes(
      capabilities,
      options.keyframes,
      options.keyframesOnly,
    );
    const jobs = Object.values(synced.manifest.jobs);
    const latest = synced.manifest.scenes.flatMap((s) =>
      requiredNodes
        .map((n) =>
          jobs
            .filter((j) => j.sceneId === s.id && j.nodeType === n)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .pop(),
        )
        .filter((j): j is NonNullable<typeof j> => Boolean(j)),
    );

    return {
      manifest: synced.manifest,
      capabilities,
      recoveredIntents,
      jobsSynced: synced.jobsSynced,
      dispatchedJobIds: [],
      downloadedAssets: synced.assetsDownloaded,
      failedJobs: latest.filter((j) => j.status === "failed"),
      cancelledJobs: latest.filter((j) => j.status === "cancelled"),
      timedOut: false,
    };
  }

  // Step 4: Continue orchestrating remaining/active scene jobs
  const orchestrated = await dispatchAndPollSceneJobs({
    reviewCandidates: options.reviewCandidates,
    workspaceDir,
    client,
    capabilities,
    pollIntervalMs: options.pollIntervalMs,
    timeoutMs: options.timeoutMs,
    keyframes: options.keyframes,
    keyframesOnly: options.keyframesOnly,
  });

  return {
    manifest: orchestrated.manifest,
    capabilities,
    recoveredIntents,
    jobsSynced: synced.jobsSynced,
    dispatchedJobIds: orchestrated.dispatchedJobIds,
    downloadedAssets: [
      ...synced.assetsDownloaded,
      ...orchestrated.downloadedAssets,
    ],
    failedJobs: orchestrated.failedJobs,
    cancelledJobs: orchestrated.cancelledJobs,
    timedOut: orchestrated.timedOut,
  };
}

export interface RetrySceneOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  sceneId: string;
  nodeType?: NodeType;
  wait?: boolean;
  reviewCandidates?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export interface RetrySceneResult {
  manifest: ProjectManifest;
  sceneId: string;
  nodeType: NodeType;
  job: GatewayJob;
  idempotencyKey: string;
  downloadedAssets: string[];
}

/**
 * Intentionally retries a failed, cancelled, or specific scene node using a
 * brand-new `idempotencyKey`, ONLY after verifying on Relay that no active
 * (`queued` / `running`) job exists for that target.
 */
export async function retryScene(
  options: RetrySceneOptions,
): Promise<RetrySceneResult> {
  const { workspaceDir, client, sceneId } = options;
  let manifest = await readManifest(workspaceDir);
  if (!manifest.projectId) {
    throw new Error("Workspace has no remote projectId.");
  }

  const projectId = manifest.projectId;
  const scene = manifest.scenes.find((s) => s.id === sceneId);
  if (!scene) {
    throw new Error(`Scene '${sceneId}' does not exist in project storyboard.`);
  }

  const capabilities = await withTransientRetry(() => client.getCapabilities());
  const requiredNodes = getRequiredNodes(capabilities);

  // Check authoritative Relay job list for this scene BEFORE creating a new job
  const remoteSceneJobs = await listAllJobs(client, projectId, { scene_id: sceneId });
  for (const job of remoteSceneJobs) {
    await reconcileJob(workspaceDir, job);
  }
  manifest = await readManifest(workspaceDir);

  const targetNode =
    options.nodeType ??
    pickNodeToRetry(manifest, sceneId, requiredNodes, remoteSceneJobs);

  // Verify no non-terminal job is still running/queued for (sceneId, targetNode)
  const activeRemote = remoteSceneJobs.filter(
    (j) =>
      j.node_type === targetNode &&
      (j.status === "queued" || j.status === "running"),
  );
  if (activeRemote.length > 0) {
    const activeIds = activeRemote.map((j) => `${j.id} (${j.status})`).join(", ");
    throw new Error(
      `Cannot retry scene '${sceneId}' node '${targetNode}': non-terminal job still active on Relay [${activeIds}]. Cancel it before retrying.`,
    );
  }

  // Also explicitly verify any locally tracked active jobs for this node via getJob
  for (const localJob of Object.values(manifest.jobs)) {
    if (
      localJob.sceneId === sceneId &&
      localJob.nodeType === targetNode &&
      (localJob.status === "queued" || localJob.status === "running")
    ) {
      const fresh = await withTransientRetry(() =>
        client.getJob(projectId, localJob.jobId),
      );
      await reconcileJob(workspaceDir, fresh);
      if (fresh.status === "queued" || fresh.status === "running") {
        throw new Error(
          `Cannot retry scene '${sceneId}' node '${targetNode}': job '${fresh.id}' is currently '${fresh.status}'. Cancel it first.`,
        );
      }
    }
  }

  manifest = await readManifest(workspaceDir);
  const refreshedScene = manifest.scenes.find((s) => s.id === sceneId)!;

  if (targetNode === "end" && manifest.brief.studioType !== "ingredients" &&
      !isNodeLocallyVerified(manifest, refreshedScene, "start")) {
    throw new Error(
      `Cannot retry End for '${sceneId}' while its Start frame has no verified asset.`,
    );
  }

  // Enforce prerequisite keyframes if retrying `video`
  if (targetNode === "video" && capabilities.video.supports_start_end_frames) {
    const missingPrereqs = requiredNodes
      .filter((n) => n !== "video")
      .filter((n) => {
        const p = n === "start" ? refreshedScene.startImagePath : refreshedScene.endImagePath;
        return !p;
      });
    if (missingPrereqs.length > 0) {
      throw new Error(
        `Cannot retry video for '${sceneId}' while prerequisite node(s) [${missingPrereqs.join(", ")}] have no verified asset. Retry the missing keyframe node first.`,
      );
    }
  }

  // Allocate a BRAND NEW idempotency key for this intentional retry
  const newKey = createIdempotencyKey(`retry-${sceneId}-${targetNode}`);
  let currentJob = await dispatchSingleNodeJob({
    workspaceDir,
    client,
    projectId,
    manifest,
    scene: refreshedScene,
    nodeType: targetNode,
    capabilities,
    idempotencyKey: newKey,
    reviewCandidates: options.reviewCandidates,
  });

  const downloadedAssets: string[] = [];
  if (options.wait !== false) {
    const pollIntervalMs = Math.max(
      50,
      options.pollIntervalMs ?? capabilities.polling_interval_ms ?? 500,
    );
    const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;

    while (
      (currentJob.status === "queued" || currentJob.status === "running") &&
      Date.now() < deadline
    ) {
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
      currentJob = await withTransientRetry(() =>
        client.getJob(projectId, currentJob.id),
      );
      await reconcileJob(workspaceDir, currentJob);
    }

    if (currentJob.status === "succeeded") {
      for (const assetId of currentJob.asset_ids) {
        const { relativePath } = await downloadVerifyAndRegisterAsset({
          workspaceDir,
          client,
          projectId,
          assetId,
          sceneId,
          jobId: currentJob.id,
          nodeType: targetNode,
          candidate: currentJob.review_candidates,
        });
        downloadedAssets.push(relativePath);
      }
    }
  }

  manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

  return {
    manifest,
    sceneId,
    nodeType: targetNode,
    job: currentJob,
    idempotencyKey: newKey,
    downloadedAssets,
  };
}

function pickNodeToRetry(
  manifest: ProjectManifest,
  sceneId: string,
  requiredNodes: NodeType[],
  remoteSceneJobs: GatewayJob[],
): NodeType {
  // Prefer the earliest required node whose latest job failed or was cancelled
  for (const node of requiredNodes) {
    const latestRemote = remoteSceneJobs
      .filter((j) => j.node_type === node)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .pop();
    if (
      latestRemote &&
      (latestRemote.status === "failed" || latestRemote.status === "cancelled")
    ) {
      return node;
    }
  }

  // Otherwise pick the first missing required node
  const scene = manifest.scenes.find((s) => s.id === sceneId);
  if (scene) {
    for (const node of requiredNodes) {
      const hasAsset =
        node === "start"
          ? Boolean(scene.startImagePath)
          : node === "end"
            ? Boolean(scene.endImagePath)
            : Boolean(scene.videoPath);
      if (!hasAsset) return node;
    }
  }

  return "video";
}
