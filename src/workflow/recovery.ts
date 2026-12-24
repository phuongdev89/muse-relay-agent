import { access } from "node:fs/promises";
import path from "node:path";
import type { DeskGatewayClient } from "../client/types.js";
import {
  computePayloadFingerprint,
  createIdempotencyKey,
  readManifest,
  reconcileJob,
  reconcileProjectSnapshot,
  registerVerifiedAsset,
  resolveWorkspacePath,
  updateIntentStatus,
  updateManifest,
} from "../manifest.js";
import type {
  GatewayCapabilities,
  GatewayJob,
  GatewayProject,
  NodeType,
  PendingIntent,
  ProjectManifest,
} from "../types.js";
import {
  downloadVerifyAndRegisterAsset,
  materializeVerifiedNodeAsset,
} from "./mediaVerify.js";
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
  buildVideoCapabilityWarnings,
  listAllAssets,
  listAllJobs,
  resolveEffectiveReviewCandidates,
  sleep,
  supportsVideoFrameReferences,
  withTransientRetry,
  type VideoCapabilityWarning,
} from "./payloads.js";
import { JobProgressTracker, manifestJobToGatewayJob } from "./progressLogger.js";
import { syncStoryboardArtifactsFromManifest } from "./planner.js";

export interface SyncSnapshotOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  downloadSucceededAssets?: boolean;
}

export interface SyncSnapshotResult {
  manifest: ProjectManifest;
  manager?: GatewayProject["manager"];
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
  const beforeSyncManifest = await readManifest(workspaceDir);
  const beforeSyncById = new Map(beforeSyncManifest.scenes.map((s) => [s.id, s]));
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
      if (job.status !== "succeeded" && !(job.status === "running" && job.review_candidates)) continue;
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
          candidate: Boolean(
            job.review_candidates ||
              manifest.jobs[job.id]?.reviewCandidates ||
              ((manifest.productionConfig?.qualityTier === "fast" ||
                manifest.productionConfig?.qaMode === "none") &&
                job.node_type !== "video" &&
                job.asset_ids.length > 1),
          ),
        });
        assetsDownloaded.push(relativePath);
        manifest = await readManifest(workspaceDir);
      }
    }
  }

  // Reconcile canonical node selections (`start_frame`, `end_frame`, `video`) from Gateway snapshot
  const canonicalNodeConfigs = [
    {
      nodeType: "start" as const,
      getRemote: (s: (typeof project.scenes)[number]) => s.start_frame,
      getPath: (s: ProjectManifest["scenes"][number]) => s.startImagePath,
      getAssetId: (s: ProjectManifest["scenes"][number]) => s.startAssetId,
      applyPath: (
        s: ProjectManifest["scenes"][number],
        p: string | undefined,
        assetId: string | undefined,
        ref?: NonNullable<(typeof project.scenes)[number]["start_frame"]>,
      ) => ({
        ...s,
        startImagePath: p,
        ...(p && assetId ? { startAssetId: assetId } : { startAssetId: undefined }),
        ...(p && ref?.selected_job_id ? { startSelectedJobId: ref.selected_job_id } : {}),
        ...(p && ref?.selected_round_job_ids ? { startSelectedRoundJobIds: ref.selected_round_job_ids } : {}),
        ...(!p ? { startSelectedJobId: undefined, startSelectedRoundJobIds: undefined } : {}),
      }),
    },
    {
      nodeType: "end" as const,
      getRemote: (s: (typeof project.scenes)[number]) => s.end_frame,
      getPath: (s: ProjectManifest["scenes"][number]) => s.endImagePath,
      getAssetId: (s: ProjectManifest["scenes"][number]) => s.endAssetId,
      applyPath: (
        s: ProjectManifest["scenes"][number],
        p: string | undefined,
        assetId: string | undefined,
        ref?: NonNullable<(typeof project.scenes)[number]["end_frame"]>,
      ) => ({
        ...s,
        endImagePath: p,
        ...(p && assetId ? { endAssetId: assetId } : { endAssetId: undefined }),
        ...(p && ref?.selected_job_id ? { endSelectedJobId: ref.selected_job_id } : {}),
        ...(p && ref?.selected_round_job_ids ? { endSelectedRoundJobIds: ref.selected_round_job_ids } : {}),
        ...(!p ? { endSelectedJobId: undefined, endSelectedRoundJobIds: undefined } : {}),
      }),
    },
    {
      nodeType: "video" as const,
      getRemote: (s: (typeof project.scenes)[number]) => s.video,
      getPath: (s: ProjectManifest["scenes"][number]) => s.videoPath,
      getAssetId: (s: ProjectManifest["scenes"][number]) => s.videoAssetId,
      applyPath: (
        s: ProjectManifest["scenes"][number],
        p: string | undefined,
        assetId: string | undefined,
        ref?: NonNullable<(typeof project.scenes)[number]["video"]>,
      ) => ({
        ...s,
        videoPath: p,
        ...(p && assetId ? { videoAssetId: assetId } : { videoAssetId: undefined }),
        ...(p && ref?.selected_job_id ? { videoSelectedJobId: ref.selected_job_id } : {}),
        ...(p && ref?.selected_round_job_ids ? { videoSelectedRoundJobIds: ref.selected_round_job_ids } : {}),
        ...(!p ? { videoSelectedJobId: undefined, videoSelectedRoundJobIds: undefined } : {}),
      }),
    },
  ];

  manifest = await readManifest(workspaceDir);
  const nodePathUpdates = new Map<
    string,
    {
      path: string | undefined;
      assetId: string | undefined;
      remoteRef?: { selected_job_id?: string | null; selected_round_job_ids?: string[] };
    }
  >();
  const staleNodes = new Map<string, string | null | undefined>();

  for (const scene of project.scenes) {
    for (const cfg of canonicalNodeConfigs) {
      const remoteRef = cfg.getRemote(scene);
      if (remoteRef === undefined) continue;

      const canonicalAssetId = remoteRef?.asset_id?.trim();
      const canonicalFilePath = remoteRef?.file_path?.trim();

      let targetAssetId: string | undefined;
      let targetAsset = canonicalAssetId
        ? remoteById.get(canonicalAssetId)
        : undefined;

      if (canonicalAssetId) {
        targetAssetId = canonicalAssetId;
      } else if (canonicalFilePath) {
        targetAsset = remoteAssets.find(
          (a) =>
            a.file_path === canonicalFilePath ||
            a.storage_path === canonicalFilePath,
        );
        targetAssetId = targetAsset?.id;
      }

      const updateKey = `${scene.id}:${cfg.nodeType}`;
      const beforeScene = beforeSyncById.get(scene.id);
      const mScene = manifest.scenes.find((s) => s.id === scene.id);
      const prevLocalPath = beforeScene ? cfg.getPath(beforeScene) : undefined;
      const prevLocalAssetId = beforeScene ? cfg.getAssetId(beforeScene) : undefined;
      const currentLocalPath = mScene ? cfg.getPath(mScene) : undefined;
      const currentLocalAssetId = mScene ? cfg.getAssetId(mScene) : undefined;
      const canonicalPrefix = `assets/${scene.id}/${cfg.nodeType}.`;

      if (targetAssetId) {
        const needsMaterialize =
          options.downloadSucceededAssets !== false &&
          (!manifest.assets[targetAssetId]?.verified ||
            !currentLocalPath ||
            !currentLocalPath.startsWith(canonicalPrefix) ||
            currentLocalAssetId !== targetAssetId);

        let resolvedPath = currentLocalPath;
        if (needsMaterialize) {
          const hadAssetBefore = Boolean(manifest.assets[targetAssetId]?.verified);
          const { relativePath } = await materializeVerifiedNodeAsset({
            workspaceDir,
            client,
            projectId,
            assetId: targetAssetId,
            sceneId: scene.id,
            jobId: targetAsset?.job_id ?? remoteRef?.selected_job_id ?? null,
            nodeType: cfg.nodeType,
            remoteAsset: targetAsset,
          });
          if (!hadAssetBefore) {
            assetsDownloaded.push(relativePath);
          }
          manifest = await readManifest(workspaceDir);
          resolvedPath = relativePath;
        } else {
          const verifiedAsset = manifest.assets[targetAssetId];
          if (verifiedAsset?.verified && verifiedAsset.relativePath.startsWith(canonicalPrefix)) {
            resolvedPath = verifiedAsset.relativePath;
          }
        }

        if (
          mScene &&
          resolvedPath &&
          (prevLocalPath !== resolvedPath ||
            prevLocalAssetId !== targetAssetId ||
            currentLocalPath !== resolvedPath ||
            currentLocalAssetId !== targetAssetId)
        ) {
          nodePathUpdates.set(updateKey, { path: resolvedPath, assetId: targetAssetId, remoteRef });
          if (
            prevLocalPath !== undefined &&
            (prevLocalPath !== resolvedPath || (prevLocalAssetId && prevLocalAssetId !== targetAssetId))
          ) {
            staleNodes.set(updateKey, remoteRef?.selected_job_id);
          }
        }
      } else if (!canonicalAssetId && !canonicalFilePath) {
        // Gateway explicitly cleared/reset this node (e.g. Canvas unselect or downstream invalidation)
        if (
          mScene &&
          (prevLocalPath !== undefined ||
            prevLocalAssetId !== undefined ||
            currentLocalPath !== undefined ||
            currentLocalAssetId !== undefined)
        ) {
          nodePathUpdates.set(updateKey, { path: undefined, assetId: undefined, remoteRef });
          staleNodes.set(updateKey, null);
        }
      }
    }
  }

  if (nodePathUpdates.size > 0 || staleNodes.size > 0) {
    await updateManifest(workspaceDir, (current) => {
      const nextJobs = { ...current.jobs };
      for (const [id, existingJob] of Object.entries(nextJobs)) {
        const key = `${existingJob.sceneId}:${existingJob.nodeType}`;
        if (!staleNodes.has(key) || existingJob.stale) continue;
        const activeSelectionJobId = staleNodes.get(key);
        if (!activeSelectionJobId || existingJob.jobId !== activeSelectionJobId) {
          nextJobs[id] = { ...existingJob, stale: true };
        }
      }

      const nextScenes = current.scenes.map((s) => {
        let updatedScene = s;
        for (const cfg of canonicalNodeConfigs) {
          const upd = nodePathUpdates.get(`${s.id}:${cfg.nodeType}`);
          if (upd) {
            updatedScene = cfg.applyPath(updatedScene, upd.path, upd.assetId, upd.remoteRef);
          }
        }
        return updatedScene;
      });

      return { ...current, jobs: nextJobs, scenes: nextScenes };
    });
  }

  const caps = await withTransientRetry(() => client.getCapabilities()).catch(
    () => undefined,
  );
  const requiredNodes = caps
    ? getRequiredNodes(caps, undefined, undefined, manifest.brief.studioType)
    : (manifest.brief.studioType === "ingredients"
        ? (["start", "video"] as NodeType[])
        : (["start", "end", "video"] as NodeType[]));
  manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

  if (project.scenes.length > 0) {
    const storyboardArtifacts = [
      resolveWorkspacePath(workspaceDir, "storyboard/storyboard.json"),
      resolveWorkspacePath(workspaceDir, "storyboard/script.md"),
      resolveWorkspacePath(workspaceDir, "storyboard/characters.md"),
    ];
    const hasStoryboard = await Promise.any(
      storyboardArtifacts.map((p) => access(p).then(() => true)),
    ).catch(() => false);
    if (hasStoryboard) {
      await syncStoryboardArtifactsFromManifest(workspaceDir, manifest);
    }
  }

  return {
    manifest,
    manager: project.manager,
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
  noEarlyReview?: boolean;
  quiet?: boolean;
  progressWriter?: (line: string) => void;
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
  warnings?: VideoCapabilityWarning[];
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
      manifest.productionConfig,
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

      let payload: ReturnType<typeof buildCreateJobPayload>;
      try {
        payload = buildCreateJobPayload(
          manifest, scene, nodeType, capabilities, intent.reviewCandidates,
        );
      } catch (err) {
        if (nodeType === "video") {
          const fallbackPayload = buildCreateJobPayload(
            manifest, scene, nodeType, undefined, intent.reviewCandidates,
          );
          if (computePayloadFingerprint(fallbackPayload) === intent.payloadHash) {
            payload = fallbackPayload;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (nodeType === "end" && computePayloadFingerprint(payload) !== intent.payloadHash) {
        // Older End intents were submitted without the Start frame reference.
        const legacyPayload = buildCreateJobPayload(
          manifest, { ...scene, startImagePath: undefined }, nodeType, capabilities, intent.reviewCandidates,
        );
        if (computePayloadFingerprint(legacyPayload) === intent.payloadHash) {
          payload = legacyPayload;
        }
      }
      if (intent.skipCharacterReferences) payload.skip_character_references = true;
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
      synced.manifest.brief.studioType,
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
  if (synced.manifest.orchestrator === "cinema_manager") {
    if (!client.startCinemaManager) {
      throw new Error("Gateway does not support starting Cinema Manager production.");
    }
    const alreadyComplete = synced.manifest.scenes.length > 0 &&
      synced.manifest.scenes.every((scene) => scene.status === "ready");
    if (!alreadyComplete) await client.startCinemaManager(projectId);
    const pollIntervalMs = Math.max(
      50,
      options.pollIntervalMs ?? capabilities.polling_interval_ms ?? 500,
    );
    const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    let currentSynced = alreadyComplete ? synced : await syncProjectSnapshot({
      workspaceDir,
      client,
      downloadSucceededAssets: true,
    });
    const downloadedAssets = [...synced.assetsDownloaded];
    if (currentSynced !== synced) downloadedAssets.push(...currentSynced.assetsDownloaded);
    let timedOut = false;

    const progressTracker = new JobProgressTracker({
      quiet: options.quiet,
      writer: options.progressWriter,
    });
    const preExistingTerminalIds = new Set(
      Object.values(synced.manifest.jobs)
        .filter((j) => j.status !== "queued" && j.status !== "running")
        .map((j) => j.jobId),
    );
    const trackedJobIds = new Set<string>();
    const observeManagerJobs = (m: ProjectManifest): void => {
      for (const job of Object.values(m.jobs)) {
        const isActive = job.status === "queued" || job.status === "running";
        if (isActive || trackedJobIds.has(job.jobId) || !preExistingTerminalIds.has(job.jobId)) {
          trackedJobIds.add(job.jobId);
          progressTracker.observe(manifestJobToGatewayJob(job));
        }
      }
    };
    if (!alreadyComplete) {
      observeManagerJobs(currentSynced.manifest);
    }

    for (;;) {
      const jobs = Object.values(currentSynced.manifest.jobs);
      const hasActiveJobs = jobs.some(
        (j) => j.status === "queued" || j.status === "running",
      );
      const allScenesDone =
        currentSynced.manifest.scenes.length > 0 &&
        currentSynced.manifest.scenes.every(
          (s) => s.status === "ready",
        );

      if (!hasActiveJobs && allScenesDone) {
        break;
      }
      const managerStatus = currentSynced.manager?.status;
      if (managerStatus && managerStatus !== "running") {
        const reason = currentSynced.manager?.last_error;
        throw new Error(`Cinema Manager stopped with status '${managerStatus}' before project '${projectId}' completed.${reason ? ` ${reason}` : " Inspect the project Canvas for details."}`);
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      currentSynced = await syncProjectSnapshot({
        workspaceDir,
        client,
        downloadSucceededAssets: true,
      });
      downloadedAssets.push(...currentSynced.assetsDownloaded);
      observeManagerJobs(currentSynced.manifest);
    }

    const requiredNodes = getRequiredNodes(
      capabilities,
      options.keyframes,
      options.keyframesOnly,
      currentSynced.manifest.brief.studioType,
    );
    const finalJobs = Object.values(currentSynced.manifest.jobs);
    const latest = currentSynced.manifest.scenes.flatMap((s) =>
      requiredNodes
        .map((n) =>
          finalJobs
            .filter((j) => j.sceneId === s.id && j.nodeType === n)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .pop(),
        )
        .filter((j): j is NonNullable<typeof j> => Boolean(j)),
    );

    return {
      manifest: currentSynced.manifest,
      capabilities,
      recoveredIntents,
      jobsSynced: currentSynced.jobsSynced,
      dispatchedJobIds: [],
      downloadedAssets: [...new Set(downloadedAssets)],
      failedJobs: latest.filter((j) => j.status === "failed"),
      cancelledJobs: latest.filter((j) => j.status === "cancelled"),
      timedOut,
    };
  }

  const effectiveReview = resolveEffectiveReviewCandidates(
    synced.manifest,
    options.reviewCandidates,
  );
  const orchestrated = await dispatchAndPollSceneJobs({
    reviewCandidates: effectiveReview,
    noEarlyReview: options.noEarlyReview,
    workspaceDir,
    client,
    capabilities,
    pollIntervalMs: options.pollIntervalMs,
    timeoutMs: options.timeoutMs,
    keyframes: options.keyframes,
    keyframesOnly: options.keyframesOnly,
    quiet: options.quiet,
    progressWriter: options.progressWriter,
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
    ...(orchestrated.warnings?.length ? { warnings: orchestrated.warnings } : {}),
  };
}

export interface RetrySceneOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  sceneId: string;
  nodeType?: NodeType;
  countOverride?: number;
  preferredAgent?: string;
  excludeAgentIds?: string[];
  wait?: boolean;
  reviewCandidates?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  quiet?: boolean;
  progressWriter?: (line: string) => void;
}

export interface RetrySceneResult {
  manifest: ProjectManifest;
  sceneId: string;
  nodeType: NodeType;
  job?: GatewayJob;
  idempotencyKey?: string;
  status?: string;
  nodeStatus?: string;
  error?: string | { code?: string; message?: string } | null;
  downloadedAssets: string[];
}

export interface RetryScenesOptions {
  skipCharacterReferences?: boolean;
  workspaceDir: string;
  client: DeskGatewayClient;
  sceneIds: string[];
  nodeType?: NodeType;
  countOverride?: number;
  preferredAgent?: string;
  excludeAgentIds?: string[];
  wait?: boolean;
  reviewCandidates?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  quiet?: boolean;
  progressWriter?: (line: string) => void;
}

export interface RetrySceneEntryResult {
  sceneId: string;
  nodeType?: NodeType;
  job?: GatewayJob;
  idempotencyKey?: string;
  status?: string;
  nodeStatus?: string;
  assigned_agent?: GatewayJob["assigned_agent"];
  error_code?: string | null;
  error_message?: string | null;
  retryable?: boolean;
  error?: string | { code?: string; message?: string } | null;
  downloadedAssets: string[];
  /** Internal: set when pre-dispatch validation or dispatch threw an error. */
  dispatchError?: unknown;
}

export interface RetryScenesResult {
  manifest: ProjectManifest;
  timedOut: boolean;
  results: RetrySceneEntryResult[];
}

/**
 * Intentionally retries a failed, cancelled, or specific scene node using a
 * brand-new `idempotencyKey`, ONLY after verifying on Relay that no active
 * (`queued` / `running`) job exists for that target.
 */
export async function retryScene(
  options: RetrySceneOptions,
): Promise<RetrySceneResult> {
  const batch = await retryScenes({
    ...options,
    sceneIds: [options.sceneId],
  });
  const entry = batch.results[0]!;
  if (entry.dispatchError !== undefined) {
    throw entry.dispatchError;
  }
  return {
    manifest: batch.manifest,
    sceneId: entry.sceneId,
    nodeType: entry.nodeType ?? options.nodeType ?? "video",
    ...(entry.job ? { job: entry.job } : {}),
    ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.nodeStatus !== undefined ? { nodeStatus: entry.nodeStatus } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    downloadedAssets: entry.downloadedAssets,
  };
}

/**
 * Retries one or more `(scene, node)` targets in parallel using one shared
 * polling loop and lock-protected atomic `project.json` updates.
 */
export async function retryScenes(
  options: RetryScenesOptions,
): Promise<RetryScenesResult> {
  const { workspaceDir, client } = options;
  const uniqueSceneIds = [...new Set(options.sceneIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueSceneIds.length === 0) {
    throw new Error("At least one sceneId is required for retry.");
  }

  let manifest = await readManifest(workspaceDir);
  if (!manifest.projectId) {
    throw new Error("Workspace has no remote projectId.");
  }

  const projectId = manifest.projectId;
  // Sync project snapshot (including productionConfig) from Relay before dispatching
  const project = await withTransientRetry(() => client.getProject(projectId));
  manifest = await reconcileProjectSnapshot(workspaceDir, project);

  for (const sceneId of uniqueSceneIds) {
    if (!manifest.scenes.some((s) => s.id === sceneId)) {
      throw new Error(`Scene '${sceneId}' does not exist in project storyboard.`);
    }
  }

  const capabilities = await withTransientRetry(() => client.getCapabilities());
  const requiredNodes = getRequiredNodes(
    capabilities,
    undefined,
    undefined,
    manifest.brief.studioType,
  );

  // Check authoritative Relay job list BEFORE creating any new jobs
  const targetSceneSet = new Set(uniqueSceneIds);
  const remoteAllJobs = await listAllJobs(client, projectId);
  for (const job of remoteAllJobs) {
    if (job.scene_id && targetSceneSet.has(job.scene_id)) {
      await reconcileJob(workspaceDir, job);
    }
  }
  manifest = await readManifest(workspaceDir);
  const effectiveReview = resolveEffectiveReviewCandidates(
    manifest,
    options.reviewCandidates,
  );

  if (manifest.orchestrator === "cinema_manager") {
    if (options.countOverride !== undefined || options.reviewCandidates) {
      throw new Error(
        "Cinema Manager orchestrator does not support --count or --review-candidates on retry; switch orchestrator to 'desk' or omit those flags.",
      );
    }
    const retryCm = client.retryCinemaManagerNode?.bind(client);
    if (!retryCm) {
      throw new Error("This Gateway client does not support Cinema Manager node retry.");
    }
    const retryOptions =
      options.preferredAgent || options.excludeAgentIds?.length
        ? {
            ...(options.preferredAgent ? { preferredAgent: options.preferredAgent } : {}),
            ...(options.excludeAgentIds?.length ? { excludeAgentIds: options.excludeAgentIds } : {}),
          }
        : undefined;

    const cmSettled = await Promise.allSettled(
      uniqueSceneIds.map(async (sceneId) => {
        const remoteSceneJobs = remoteAllJobs.filter((j) => j.scene_id === sceneId);
        const targetNode =
          options.nodeType ??
          pickNodeToRetry(manifest, sceneId, requiredNodes, remoteSceneJobs);
        const retryResponse = await withTransientRetry(() =>
          retryOptions
            ? retryCm(projectId, sceneId, targetNode, retryOptions)
            : retryCm(projectId, sceneId, targetNode),
        );
        return { sceneId, targetNode, retryResponse };
      }),
    );

    const synced = await syncProjectSnapshot({
      workspaceDir,
      client,
      downloadSucceededAssets: options.wait !== false,
    });

    const results: RetrySceneEntryResult[] = cmSettled.map((outcome, idx) => {
      const sceneId = uniqueSceneIds[idx]!;
      if (outcome.status === "rejected") {
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        return {
          sceneId,
          status: "error",
          error: msg,
          error_message: msg,
          downloadedAssets: [],
          dispatchError: outcome.reason,
        };
      }
      const { targetNode, retryResponse } = outcome.value;
      const nodeStatus =
        retryResponse && typeof retryResponse === "object"
          ? (retryResponse.node_status ?? retryResponse.status)
          : undefined;
      const retryError =
        retryResponse && typeof retryResponse === "object"
          ? retryResponse.error
          : undefined;
      const latestJob = Object.values(synced.manifest.jobs)
        .filter((j) => j.sceneId === sceneId && j.nodeType === targetNode)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .pop();
      const job: GatewayJob | undefined = latestJob
        ? {
            id: latestJob.jobId,
            project_id: projectId,
            scene_id: sceneId,
            job_type: targetNode === "video" ? "video" : "image",
            node_type: targetNode,
            status: latestJob.status,
            idempotency_key: latestJob.idempotencyKey,
            assigned_agent: latestJob.assignedAgent ?? null,
            ...(latestJob.subTasks !== undefined ? { subTasks: latestJob.subTasks } : {}),
            ...(latestJob.agentDistribution !== undefined
              ? { agentDistribution: latestJob.agentDistribution }
              : {}),
            asset_ids: latestJob.assetIds,
            error_code: latestJob.errorCode ?? null,
            error_message: latestJob.errorMessage ?? null,
            retryable: latestJob.retryable ?? false,
            cancel_requested: false,
            created_at: latestJob.createdAt,
            updated_at: latestJob.updatedAt,
          }
        : undefined;
      const sceneDownloadedAssets = synced.assetsDownloaded.filter(
        (relPath) =>
          relPath.startsWith(`assets/${sceneId}/`) ||
          Object.values(synced.manifest.assets).some(
            (a) => a.sceneId === sceneId && a.relativePath === relPath,
          ),
      );
      return {
        sceneId,
        nodeType: targetNode,
        ...(job
          ? {
              job,
              idempotencyKey: job.idempotency_key,
              status: job.status,
              assigned_agent: job.assigned_agent ?? null,
              error_code: job.error_code,
              error_message: job.error_message,
              retryable: job.retryable,
            }
          : { ...(nodeStatus !== undefined ? { status: nodeStatus } : {}) }),
        ...(nodeStatus !== undefined ? { nodeStatus } : {}),
        ...(retryError !== undefined && retryError !== null ? { error: retryError } : {}),
        downloadedAssets: sceneDownloadedAssets,
      };
    });

    return { manifest: synced.manifest, timedOut: false, results };
  }

  // Desk orchestrator: validate & dispatch all (scene, node) targets in parallel
  const dispatchSettled = await Promise.allSettled(
    uniqueSceneIds.map(async (sceneId) => {
      const remoteSceneJobs = remoteAllJobs.filter((j) => j.scene_id === sceneId);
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

      // Explicitly verify any locally tracked active jobs for this node via getJob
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

      const refreshedManifest = await readManifest(workspaceDir);
      const refreshedScene = refreshedManifest.scenes.find((s) => s.id === sceneId)!;

      if (
        targetNode === "end" &&
        refreshedManifest.brief.studioType !== "ingredients" &&
        !isNodeLocallyVerified(refreshedManifest, refreshedScene, "start")
      ) {
        throw new Error(
          `Cannot retry End for '${sceneId}' while its Start frame has no verified asset.`,
        );
      }

      if (
        targetNode === "video" &&
        refreshedManifest.brief.studioType !== "ingredients" &&
        (capabilities.video.supports_start_end_frames ||
          supportsVideoFrameReferences(capabilities))
      ) {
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

      const newKey = createIdempotencyKey(`retry-${sceneId}-${targetNode}`);
      const job = await dispatchSingleNodeJob({
        workspaceDir,
        client,
        projectId,
        manifest: refreshedManifest,
        scene: refreshedScene,
        nodeType: targetNode,
        capabilities,
        idempotencyKey: newKey,
        countOverride: options.countOverride,
        skipCharacterReferences: options.skipCharacterReferences,
        reviewCandidates: effectiveReview,
        preferredAgent: options.preferredAgent,
        excludeAgentIds: options.excludeAgentIds,
      });

      return { sceneId, targetNode, newKey, job };
    }),
  );

  const entries: RetrySceneEntryResult[] = dispatchSettled.map((outcome, idx) => {
    const sceneId = uniqueSceneIds[idx]!;
    if (outcome.status === "rejected") {
      const err = outcome.reason;
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string"
          ? (err as { code: string }).code
          : null;
      return {
        sceneId,
        status: "error",
        error: msg,
        error_code: code,
        error_message: msg,
        retryable: false,
        downloadedAssets: [],
        dispatchError: err,
      };
    }
    const { targetNode, newKey, job } = outcome.value;
    return {
      sceneId,
      nodeType: targetNode,
      idempotencyKey: newKey,
      job,
      status: job.status,
      assigned_agent: job.assigned_agent ?? null,
      error_code: job.error_code,
      error_message: job.error_message,
      retryable: job.retryable,
      downloadedAssets: [],
    };
  });

  let timedOut = false;
  if (options.wait !== false) {
    const progressTracker = new JobProgressTracker({
      quiet: options.quiet,
      writer: options.progressWriter,
    });
    for (const entry of entries) {
      if (entry.job) {
        progressTracker.observe(entry.job);
      }
    }

    const pollIntervalMs = Math.max(
      50,
      options.pollIntervalMs ?? capabilities.polling_interval_ms ?? 500,
    );
    const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;

    while (
      entries.some((e) => e.job && (e.job.status === "queued" || e.job.status === "running")) &&
      Date.now() < deadline
    ) {
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
      const activeEntries = entries.filter(
        (e) => e.job && (e.job.status === "queued" || e.job.status === "running"),
      );
      const polledJobs = await Promise.all(
        activeEntries.map((entry) =>
          withTransientRetry(() => client.getJob(projectId, entry.job!.id)),
        ),
      );
      for (let i = 0; i < activeEntries.length; i += 1) {
        const entry = activeEntries[i]!;
        const freshJob = polledJobs[i]!;
        entry.job = freshJob;
        entry.status = freshJob.status;
        entry.assigned_agent = freshJob.assigned_agent ?? null;
        entry.error_code = freshJob.error_code;
        entry.error_message = freshJob.error_message;
        entry.retryable = freshJob.retryable;
        progressTracker.observe(freshJob);
        await reconcileJob(workspaceDir, freshJob);
      }
    }

    timedOut = entries.some(
      (e) => e.job && (e.job.status === "queued" || e.job.status === "running"),
    );

    // Download and verify assets for all succeeded jobs
    for (const entry of entries) {
      if (entry.job?.status === "succeeded" && entry.nodeType) {
        for (const assetId of entry.job.asset_ids) {
          const { relativePath } = await downloadVerifyAndRegisterAsset({
            workspaceDir,
            client,
            projectId,
            assetId,
            sceneId: entry.sceneId,
            jobId: entry.job.id,
            nodeType: entry.nodeType,
            candidate: Boolean(
              entry.job.review_candidates ||
                ((manifest.productionConfig?.qualityTier === "fast" ||
                  manifest.productionConfig?.qaMode === "none") &&
                  entry.job.node_type !== "video" &&
                  entry.job.asset_ids.length > 1),
            ),
          });
          entry.downloadedAssets.push(relativePath);
        }
      }
    }
  }

  manifest = await syncSceneStatuses(workspaceDir, requiredNodes);

  return {
    manifest,
    timedOut,
    results: entries,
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
