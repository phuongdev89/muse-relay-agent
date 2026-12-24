import { readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../commands/context.js";
import { GatewayError, type DeskGatewayClient } from "../client/types.js";
import { atomicWriteFile, atomicWriteJson } from "../fsAtomic.js";
import {
  createIdempotencyKey,
  getManifestPath,
  readManifest,
  reconcileSceneRevision,
  reconcileStoryboard,
  recordIntent,
  resolveWorkspacePath,
  toWorkspaceRelativePath,
  updateIntentStatus,
  updateManifest,
  writeManifest,
} from "../manifest.js";
import type {
  GatewayAsset,
  GatewayCapabilities,
  ManifestScene,
  NodeType,
  ProjectManifest,
  PutStoryboardRequest,
  PutStoryboardResponse,
  ReviseChangedField,
  ReviseSceneRequest,
  SceneRole,
  StoryboardAssetRef,
  StoryboardScene,
} from "../types.js";
import {
  materializeVerifiedNodeAsset,
  uploadDeduplicatedProjectImage,
} from "./mediaVerify.js";
import { getRequiredNodes, syncSceneStatuses } from "./orchestrator.js";
import {
  buildVideoCapabilityWarnings,
  intentStatusForError,
  listAllAssets,
  withTransientRetry,
  type VideoCapabilityWarning,
} from "./payloads.js";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface PlannedDurationsResult {
  durations: number[];
  totalPlannedSeconds: number;
  exactMatch: boolean;
  editorialTrimNote?: string;
}

function getSupportedVideoDurations(capabilities: GatewayCapabilities): number[] {
  const maxDuration = capabilities.video.max_duration_seconds;
  const raw = capabilities.video.supported_durations_seconds;
  if (typeof maxDuration === "number" && Number.isFinite(maxDuration) && maxDuration > 0) {
    return raw.filter((d) => d <= maxDuration);
  }
  return raw;
}

/**
 * Computes scene durations from `capabilities.video.supported_durations_seconds`
 * to match `targetDurationSeconds` (e.g., 40s -> 5 x 8s when 8s is supported).
 */
export function planSceneDurations(
  targetDurationSeconds: number,
  supportedDurations: number[],
): PlannedDurationsResult {
  const target = Math.max(1, Math.round(targetDurationSeconds));
  const choices = [...new Set(supportedDurations.filter((d) => Number.isFinite(d) && d > 0))]
    .map((d) => Math.round(d))
    .sort((a, b) => b - a);

  if (choices.length === 0) {
    throw new Error("Capabilities report no valid supported video durations");
  }

  // Fast path: exact division by largest supported duration (e.g., 40 / 8 = 5 scenes)
  const largest = choices[0]!;
  if (target % largest === 0) {
    const count = target / largest;
    return {
      durations: Array.from({ length: count }, () => largest),
      totalPlannedSeconds: target,
      exactMatch: true,
    };
  }

  // DP to find exact sum minimizing scene count and preferring larger durations
  const dp: Array<number[] | null> = Array.from({ length: target + 1 }, () => null);
  dp[0] = [];
  for (let s = 1; s <= target; s += 1) {
    for (const d of choices) {
      if (s - d >= 0 && dp[s - d] !== null) {
        const candidate = [...dp[s - d]!, d];
        const current = dp[s];
        if (!current || candidate.length < current.length) {
          dp[s] = candidate;
        }
      }
    }
  }

  const exact = dp[target];
  if (exact && exact.length > 0) {
    const sorted = [...exact].sort((a, b) => b - a);
    return {
      durations: sorted,
      totalPlannedSeconds: target,
      exactMatch: true,
    };
  }

  // Fallback: smallest reachable sum >= target so editor can trim to targetDurationSeconds
  const smallest = choices[choices.length - 1]!;
  const maxSearch = target + largest;
  const dpOver: Array<number[] | null> = Array.from({ length: maxSearch + 1 }, () => null);
  dpOver[0] = [];
  for (let s = 1; s <= maxSearch; s += 1) {
    for (const d of choices) {
      if (s - d >= 0 && dpOver[s - d] !== null) {
        const candidate = [...dpOver[s - d]!, d];
        const current = dpOver[s];
        if (!current || candidate.length < current.length) {
          dpOver[s] = candidate;
        }
      }
    }
  }

  for (let s = target + 1; s <= maxSearch; s += 1) {
    if (dpOver[s]) {
      const sorted = [...dpOver[s]!].sort((a, b) => b - a);
      const trimBy = s - target;
      return {
        durations: sorted,
        totalPlannedSeconds: s,
        exactMatch: false,
        editorialTrimNote: `Trim ${trimBy}s during final assembly to hit exact ${target}s target`,
      };
    }
  }

  const count = Math.max(1, Math.ceil(target / smallest));
  const total = count * smallest;
  return {
    durations: Array.from({ length: count }, () => smallest),
    totalPlannedSeconds: total,
    exactMatch: total === target,
    ...(total !== target
      ? {
          editorialTrimNote: `Trim ${total - target}s during final assembly to hit exact ${target}s target`,
        }
      : {}),
  };
}

/** Assigns narrative roles (`hook`, `setup`, `body`, `reward`) for `count` scenes. */
export function assignSceneRoles(count: number): SceneRole[] {
  if (count <= 1) return ["hook"];
  if (count === 2) return ["hook", "reward"];
  if (count === 3) return ["hook", "body", "reward"];
  const roles: SceneRole[] = ["hook", "setup"];
  for (let i = 2; i < count - 1; i += 1) {
    roles.push("body");
  }
  roles.push("reward");
  return roles;
}

export interface PlanProjectOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  scenesFile?: string;
  force?: boolean;
  confirmPrompt?: boolean;
}

export interface PlanWarning {
  code: string;
  message: string;
  remediation?: string;
  affectedSceneIds?: string[];
}

export interface PlanProjectResult {
  manifest: ProjectManifest;
  capabilities: GatewayCapabilities;
  storyboard: PutStoryboardResponse;
  uploadedReferenceAssetIds: string[];
  storyboardFiles: {
    script: string;
    characters: string;
    storyboard: string;
  };
  warnings?: PlanWarning[];
}

/**
 * Inspects Relay capabilities, uploads reference assets from `refs/`, generates
 * storyboard artifacts under `storyboard/`, records `put_storyboard` intent,
 * and syncs storyboard revision with Relay.
 */
export async function planProject(
  options: PlanProjectOptions,
): Promise<PlanProjectResult> {
  const { workspaceDir, client } = options;
  let manifest = await readManifest(workspaceDir);

  if (!manifest.projectId) {
    throw new Error(
      "Workspace has no remote projectId yet. Run `init` (without --no-remote) or `resume` first.",
    );
  }
  if (manifest.scenes.length > 0 && manifest.storyboardRevision > 0 && !options.force) {
    throw new Error(
      `Storyboard is already synced at revision ${manifest.storyboardRevision}. Pass --force to plan a new revision.`,
    );
  }

  // Always inspect capabilities BEFORE finalizing scene durations
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  if (!capabilities.video.enabled) {
    throw new Error("Relay capabilities indicate video generation is disabled");
  }

  let remoteAssetsCache: GatewayAsset[] | undefined;
  const getRemoteAssetsCache = async (): Promise<GatewayAsset[]> => {
    if (!remoteAssetsCache) {
      remoteAssetsCache = await listAllAssets(client, manifest.projectId!);
    }
    return remoteAssetsCache;
  };
  const uploadedBySha = new Map<string, GatewayAsset>();
  const uploadedReferenceAssetIds = await syncReferenceAssets(
    workspaceDir,
    client,
    manifest,
    capabilities,
    getRemoteAssetsCache,
    uploadedBySha,
  );
  manifest = await readManifest(workspaceDir);

  const isIngredients = manifest.brief.studioType === "ingredients";
  const sceneRefLimit = isIngredients
    ? Math.min(5, Math.max(0, capabilities.video.max_reference_assets))
    : Math.max(0, capabilities.video.max_reference_assets);
  const uniqueUploadedRefs = [...new Set(uploadedReferenceAssetIds)];
  const sceneRefIds = uniqueUploadedRefs.slice(0, sceneRefLimit);

  let scenes: StoryboardScene[];
  let totalDurationSeconds = manifest.brief.targetDurationSeconds;
  let dependencyExplanation: string;
  let category = "animated-short";
  let assets: StoryboardAssetRef[] = buildStoryboardAssetRefs(
    manifest,
    uniqueUploadedRefs.slice(0, capabilities.image.max_reference_assets),
  );
  let localNodeSources = new Map<string, string>();

  if (options.scenesFile) {
    const loaded = await loadCustomScenesFile(
      options.scenesFile,
      capabilities,
      sceneRefIds,
      {
        workspaceDir,
        client,
        projectId: manifest.projectId!,
        getRemoteAssetsCache,
        uploadedBySha,
      },
    );
    scenes = loaded.scenes;
    localNodeSources = loaded.localNodeSources;
    totalDurationSeconds = loaded.totalDurationSeconds;
    category = loaded.category ?? category;
    if (loaded.assets) assets = loaded.assets;
    dependencyExplanation =
      loaded.dependencyExplanation ??
      `Custom storyboard with ${scenes.length} sequential scenes totaling ${totalDurationSeconds}s.`;
  } else {
    const split = planSceneDurations(
      manifest.brief.targetDurationSeconds,
      getSupportedVideoDurations(capabilities),
    );
    const roles = assignSceneRoles(split.durations.length);
    const prevRefsById = new Map(
      manifest.scenes.map((s) => [s.id, s.referenceAssetIds]),
    );
    scenes = buildDefaultScenes(
      manifest,
      split.durations,
      roles,
      sceneRefIds,
      split.editorialTrimNote,
    ).map((s) => {
      const existingRefs = prevRefsById.get(s.id);
      if (existingRefs && existingRefs.length > 0) {
        return { ...s, reference_asset_ids: existingRefs.slice(0, sceneRefLimit) };
      }
      return s;
    });
    totalDurationSeconds = split.totalPlannedSeconds;
    dependencyExplanation = `${scenes.length} sequential scenes (${split.durations.join("s + ")}s = ${totalDurationSeconds}s) maintaining visual continuity across ${manifest.brief.topic}.`;
  }

  // Write local storyboard documentation & machine-readable storyboard.json atomically
  const storyboardFiles = await writeStoryboardArtifacts(workspaceDir, manifest, {
    capabilities,
    totalDurationSeconds,
    dependencyExplanation,
    assets,
    scenes,
  });

  if (options.force && manifest.scenes.length > 0 && !options.confirmPrompt) {
    const prevById = new Map(manifest.scenes.map((s) => [s.id, s.referenceAssetIds]));
    const refsChanged = scenes.some((s) => {
      const prev = prevById.get(s.id) ?? [];
      const next = s.reference_asset_ids ?? [];
      return JSON.stringify(prev) !== JSON.stringify(next);
    });
    if (refsChanged) {
      throw new Error(
        "prompt_confirmation_required: Reference list or order changed; re-confirm video_prompt and pass --confirm-prompt.",
      );
    }
  }

  const putPayload: PutStoryboardRequest = {
    expected_revision: manifest.stateRevision,
    topic: manifest.brief.topic,
    category,
    total_duration_seconds: totalDurationSeconds,
    dependency_explanation: dependencyExplanation,
    assets,
    scenes,
  };

  const { intent } = await recordIntent(workspaceDir, {
    kind: "put_storyboard",
    idempotencyKey: createIdempotencyKey(`sb-rev${manifest.stateRevision}`),
    payload: putPayload,
  });

  let response: PutStoryboardResponse;
  try {
    response = await withTransientRetry(() =>
      client.putStoryboard(manifest.projectId!, putPayload),
    );
    await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
      resolvedId: `${response.project_id}:sb:${response.storyboard_revision}`,
    });
  } catch (err) {
    let surfaceErr: unknown = err;
    if (
      err instanceof GatewayError &&
      err.status === 409 &&
      err.code === "revision_conflict"
    ) {
      surfaceErr = new GatewayError(
        409,
        {
          code: "revision_conflict",
          message: `Storyboard revision conflict (expected_revision=${putPayload.expected_revision}): ${err.message}. Run \`status --sync\` and reconcile remote changes before re-running \`plan --force\`.`,
          retryable: false,
          request_id: err.requestId,
          details: err.details,
        },
        err,
      );
    }
    await updateIntentStatus(
      workspaceDir,
      intent.intentId,
      intentStatusForError(surfaceErr),
      { error: (surfaceErr as Error).message },
    );
    throw surfaceErr;
  }

  const prevScenesBeforePlan = new Map(manifest.scenes.map((s) => [s.id, s]));
  let updatedManifest = await reconcileStoryboard(workspaceDir, response);
  const nodeMaterializations = new Map<string, { path: string; assetId: string }>();
  for (const remoteScene of response.scenes) {
    for (const nodeType of ["start", "end"] as const) {
      const ref = nodeType === "start" ? remoteScene.start_frame : remoteScene.end_frame;
      const assetId = ref?.asset_id?.trim();
      if (!assetId) continue;
      const cachedRemoteAssets = remoteAssetsCache ?? (await getRemoteAssetsCache());
      const { relativePath } = await materializeVerifiedNodeAsset({
        workspaceDir,
        client,
        projectId: response.project_id,
        assetId,
        sceneId: remoteScene.id,
        nodeType,
        jobId: ref?.selected_job_id ?? null,
        sourceFilePath: localNodeSources.get(`${remoteScene.id}:${nodeType}`),
        remoteAsset: cachedRemoteAssets.find((a) => a.id === assetId),
      });
      nodeMaterializations.set(`${remoteScene.id}:${nodeType}`, { path: relativePath, assetId });
    }
  }
  const staleTargets = new Set<string>();
  const now = new Date().toISOString();
  for (const remoteScene of response.scenes) {
    const prevScene = prevScenesBeforePlan.get(remoteScene.id);
    if (!prevScene) continue;
    const checkNodeStale = (
      nodeType: NodeType,
      prevAssetId: string | undefined,
      prevPath: string | undefined,
      nextAssetId: string | null | undefined,
      nextPath: string | null | undefined,
    ) => {
      const mat = nodeMaterializations.get(`${remoteScene.id}:${nodeType}`);
      const resolvedNextAssetId = mat?.assetId ?? nextAssetId ?? undefined;
      const resolvedNextPath = mat?.path ?? nextPath ?? undefined;
      const changed =
        (resolvedNextAssetId && resolvedNextAssetId !== prevAssetId) ||
        (!resolvedNextAssetId && !resolvedNextPath && (Boolean(prevAssetId) || Boolean(prevPath)));
      if (changed) {
        staleTargets.add(`${remoteScene.id}:${nodeType}`);
        if (nodeType === "start") {
          if (manifest.brief.studioType !== "ingredients") staleTargets.add(`${remoteScene.id}:end`);
          staleTargets.add(`${remoteScene.id}:video`);
        } else if (nodeType === "end") {
          staleTargets.add(`${remoteScene.id}:video`);
        }
      }
    };
    checkNodeStale(
      "start",
      prevScene.startAssetId,
      prevScene.startImagePath,
      remoteScene.start_frame?.asset_id,
      remoteScene.start_frame?.file_path,
    );
    checkNodeStale(
      "end",
      prevScene.endAssetId,
      prevScene.endImagePath,
      remoteScene.end_frame?.asset_id,
      remoteScene.end_frame?.file_path,
    );
    checkNodeStale(
      "video",
      prevScene.videoAssetId,
      prevScene.videoPath,
      remoteScene.video?.asset_id,
      remoteScene.video?.file_path,
    );
  }
  if (nodeMaterializations.size > 0 || staleTargets.size > 0) {
    updatedManifest = await updateManifest(workspaceDir, (current) => {
      const nextJobs = { ...current.jobs };
      for (const [id, existingJob] of Object.entries(nextJobs)) {
        if (!staleTargets.has(`${existingJob.sceneId}:${existingJob.nodeType}`) || existingJob.stale) {
          continue;
        }
        nextJobs[id] = {
          ...existingJob,
          stale: true,
          ...(existingJob.status === "queued" || existingJob.status === "running"
            ? { status: "cancelled" as const, completedAt: now, updatedAt: now }
            : {}),
        };
      }
      return {
        ...current,
        jobs: nextJobs,
        scenes: current.scenes.map((curScene) => {
          const startMat = nodeMaterializations.get(`${curScene.id}:start`);
          const endMat = nodeMaterializations.get(`${curScene.id}:end`);
          if (!startMat && !endMat) return curScene;
          return {
            ...curScene,
            ...(startMat ? { startImagePath: startMat.path, startAssetId: startMat.assetId } : {}),
            ...(endMat ? { endImagePath: endMat.path, endAssetId: endMat.assetId } : {}),
          };
        }),
      };
    });
    updatedManifest = await syncSceneStatuses(
      workspaceDir,
      getRequiredNodes(capabilities, undefined, undefined, manifest.brief.studioType),
    );
  }
  const setReference = client.setCharacterReference?.bind(client);
  if (manifest.scenes.length === 0 && capabilities.supports_character_reference && setReference) {
    for (const assetId of uploadedReferenceAssetIds.slice(0, 2)) {
      try {
        const attached = await withTransientRetry(() =>
          setReference(response.project_id, { asset_id: assetId }),
        );
        if (attached.state_revision === updatedManifest.stateRevision + 1) {
          updatedManifest = { ...updatedManifest, stateRevision: attached.state_revision };
          await writeManifest(workspaceDir, updatedManifest);
        }
      } catch (error) {
        // Keep the images already selected on the canvas when its slots are full.
        if (!(error instanceof GatewayError && error.code === "character_reference_limit")) throw error;
        break;
      }
    }
  }
  const externalScenes = scenes
    .filter((s) => s.requires_external_first_last_frame === true)
    .map((s) => s.id);
  const warnings: VideoCapabilityWarning[] = buildVideoCapabilityWarnings(capabilities, {
    studioType: manifest.brief.studioType,
    affectedSceneIds: externalScenes,
  });

  return {
    manifest: updatedManifest,
    capabilities,
    storyboard: { ...response, state_revision: updatedManifest.stateRevision },
    uploadedReferenceAssetIds,
    storyboardFiles,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface ReviseSceneOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  sceneId: string;
  expectedRevision?: number;
  start_prompt?: string;
  end_prompt?: string;
  video_prompt?: string;
  duration_seconds?: number;
  continuity_notes?: string;
  reference_asset_ids?: string[];
  add_reference_asset_ids?: string[];
  remove_reference_asset_ids?: string[];
  clear_references?: boolean;
}

export interface ReviseSceneResult {
  manifest: ProjectManifest;
  scene: StoryboardScene;
  totalDurationSeconds: number;
  changedFields: ReviseChangedField[];
  nodesToRetry: NodeType[];
  storyboardFiles: PlanProjectResult["storyboardFiles"];
}

/**
 * Revises a single scene via `PATCH /projects/:id/scenes/:sceneId` with
 * revision safety, single-scene manifest reconciliation, atomic storyboard
 * updates, and rollback protection on local write failure.
 */
export async function reviseScene(
  options: ReviseSceneOptions,
): Promise<ReviseSceneResult> {
  const { workspaceDir, client, sceneId } = options;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId) {
    throw new Error("Workspace has no Relay project. Open the existing project before revising its scenes.");
  }

  if (options.duration_seconds !== undefined) {
    if (
      typeof options.duration_seconds !== "number" ||
      !Number.isInteger(options.duration_seconds) ||
      options.duration_seconds < 4 ||
      options.duration_seconds > 10
    ) {
      throw new CliError(
        "invalid_arguments",
        `Duration ${options.duration_seconds}s must be an integer between 4 and 10.`,
      );
    }
    const capabilities = await withTransientRetry(() => client.getCapabilities());
    const maxDuration = capabilities.video.max_duration_seconds;
    if (
      typeof maxDuration === "number" &&
      Number.isFinite(maxDuration) &&
      options.duration_seconds > maxDuration
    ) {
      throw new CliError(
        "invalid_arguments",
        `Duration ${options.duration_seconds}s exceeds Relay hard limit max_duration_seconds=${maxDuration}s.`,
      );
    }
    const supported = getSupportedVideoDurations(capabilities);
    if (!supported.includes(options.duration_seconds)) {
      throw new CliError(
        "invalid_arguments",
        `Duration ${options.duration_seconds}s is not supported by Relay capabilities [${supported.join(", ")}].`,
      );
    }
  }

  let expectedRevision: number;
  if (options.expectedRevision !== undefined) {
    expectedRevision = options.expectedRevision;
  } else {
    const snapshot = await withTransientRetry(() => client.getProject(projectId));
    if (hasStoryboardDiverged(manifest.scenes, snapshot.scenes)) {
      throw new GatewayError(409, {
        code: "revision_conflict",
        message: `Local storyboard has diverged from remote project '${projectId}' (remote state_revision=${snapshot.state_revision}). Run 'desk status --sync' before revising.`,
        retryable: false,
        details: {
          local_state_revision: manifest.stateRevision,
          remote_state_revision: snapshot.state_revision,
        },
      });
    }
    expectedRevision = snapshot.state_revision;
  }

  const request: ReviseSceneRequest = {
    expected_revision: expectedRevision,
    ...(options.start_prompt !== undefined ? { start_prompt: options.start_prompt } : {}),
    ...(options.end_prompt !== undefined ? { end_prompt: options.end_prompt } : {}),
    ...(options.video_prompt !== undefined ? { video_prompt: options.video_prompt } : {}),
    ...(options.duration_seconds !== undefined ? { duration_seconds: options.duration_seconds } : {}),
    ...(options.continuity_notes !== undefined ? { continuity_notes: options.continuity_notes } : {}),
    ...(options.reference_asset_ids !== undefined ? { reference_asset_ids: options.reference_asset_ids } : {}),
    ...(options.add_reference_asset_ids !== undefined
      ? { add_reference_asset_ids: options.add_reference_asset_ids }
      : {}),
    ...(options.remove_reference_asset_ids !== undefined
      ? { remove_reference_asset_ids: options.remove_reference_asset_ids }
      : {}),
    ...(options.clear_references !== undefined ? { clear_references: options.clear_references } : {}),
  };

  const response = await client.reviseScene(projectId, sceneId, request);

  const trackedPaths = [
    getManifestPath(workspaceDir),
    resolveWorkspacePath(workspaceDir, "storyboard/storyboard.json"),
    resolveWorkspacePath(workspaceDir, "storyboard/script.md"),
    resolveWorkspacePath(workspaceDir, "storyboard/characters.md"),
  ];
  const snapshots = await snapshotLocalFiles(trackedPaths);

  try {
    const updatedManifest = await reconcileSceneRevision(workspaceDir, response);
    const storyboardFiles = await syncStoryboardArtifactsFromManifest(
      workspaceDir,
      updatedManifest,
      { targetSceneId: response.scene_id },
    );
    return {
      manifest: updatedManifest,
      scene: response.scene,
      totalDurationSeconds: response.total_duration_seconds,
      changedFields: response.changed_fields,
      nodesToRetry: response.nodes_to_retry,
      storyboardFiles,
    };
  } catch (err) {
    await rollbackLocalFiles(snapshots);
    const reason = err instanceof Error ? err.message : String(err);
    throw new CliError(
      "local_sync_required",
      `Gateway updated scene '${sceneId}' (state_revision=${response.state_revision}), but local workspace update failed (${reason}). Local files were rolled back; run 'desk status --sync' to recover.`,
      {
        retryable: true,
        details: {
          project_id: projectId,
          scene_id: sceneId,
          state_revision: response.state_revision,
          cause: reason,
        },
      },
    );
  }
}

export async function reviseScenePrompts(
  workspaceDir: string,
  client: DeskGatewayClient,
  sceneId: string,
  prompts: Partial<Pick<StoryboardScene, "start_prompt" | "end_prompt" | "video_prompt">>,
): Promise<{
  manifest: ProjectManifest;
  scene: StoryboardScene;
  storyboardFiles: PlanProjectResult["storyboardFiles"];
}> {
  const result = await reviseScene({
    workspaceDir,
    client,
    sceneId,
    ...prompts,
  });
  return {
    manifest: result.manifest,
    scene: result.scene,
    storyboardFiles: result.storyboardFiles,
  };
}

async function discoverReferenceFiles(
  workspaceDir: string,
  manifest: ProjectManifest,
): Promise<string[]> {
  const discovered = new Set<string>();
  for (const rel of manifest.brief.referenceFiles) {
    discovered.add(toWorkspaceRelativePath(workspaceDir, rel));
  }

  const refsDir = resolveWorkspacePath(workspaceDir, "refs");
  try {
    const entries = await readdir(refsDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (IMAGE_MIME_BY_EXT[ext]) {
        discovered.add(`refs/${entry.name}`);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return [...discovered];
}

async function syncReferenceAssets(
  workspaceDir: string,
  client: DeskGatewayClient,
  manifest: ProjectManifest,
  _capabilities: GatewayCapabilities,
  getRemoteAssetsCache?: () => Promise<GatewayAsset[]>,
  uploadedBySha?: Map<string, GatewayAsset>,
): Promise<string[]> {
  const projectId = manifest.projectId!;
  const refPaths = await discoverReferenceFiles(workspaceDir, manifest);
  if (refPaths.length === 0) return [];

  const remoteAssets = getRemoteAssetsCache
    ? await getRemoteAssetsCache()
    : await listAllAssets(client, projectId);
  const shaCache = uploadedBySha ?? new Map<string, GatewayAsset>();
  const assetIds: string[] = [];

  for (const relPath of refPaths) {
    const { asset } = await uploadDeduplicatedProjectImage({
      workspaceDir,
      client,
      projectId,
      filePath: relPath,
      kind: "reference",
      verifyMedia: false,
      registerRelPath: relPath,
      sourceLabel: relPath,
      remoteAssetsCache: remoteAssets,
      uploadedBySha: shaCache,
    });
    assetIds.push(asset.id);
  }

  return assetIds;
}

function buildStoryboardAssetRefs(
  manifest: ProjectManifest,
  refAssetIds: string[],
): StoryboardAssetRef[] {
  const styleNote = manifest.brief.style
    ? `, ${manifest.brief.style} visual style`
    : "";
  return [
    {
      id: "lead-subject",
      name: `${manifest.brief.title} Primary Subject`,
      kind: "character",
      prompt: `Primary subject for ${manifest.brief.topic}${styleNote}`,
      uses_character_ref: refAssetIds.length > 0,
      ...(refAssetIds.length > 0 ? { reference_asset_ids: refAssetIds } : {}),
    },
  ];
}

function buildIngredientsEndingState(
  role: SceneRole,
  topic: string,
  bodyBeatOrdinal: number,
  sceneIndex: number,
  totalScenes: number,
): { endingState: string; stateChange: string } {
  const beatTag = `Beat ${sceneIndex + 1}/${totalScenes}`;
  switch (role) {
    case "hook":
      return {
        endingState:
          `End state: the subject pauses in a steady three-quarter profile leaning toward the focal centerpiece for "${topic}", ` +
          "both hands framed near the primary prop while a medium close-up settles under crisp directional key light.",
        stateChange: `${beatTag} (hook): locks gaze on foreground prop and holds opening stance`,
      };
    case "setup":
      return {
        endingState:
          `End state: the subject completes the approach for "${topic}" and stands upright beside the workspace ` +
          "with core props spaced evenly across the midground, framed waist-up under balanced fill lighting.",
        stateChange: `${beatTag} (setup): completes approach and aligns core props in midground`,
      };
    case "body":
      if (bodyBeatOrdinal === 1) {
        return {
          endingState:
            `End state (progression step 1): the subject finishes placing the primary object cleanly onto its foreground mark for "${topic}", ` +
            "shoulders angled inward while the camera completes a slow push-in and warm side lighting highlights the active surface.",
          stateChange: `${beatTag} (body #1): places primary prop onto active foreground mark`,
        };
      }
      if (bodyBeatOrdinal === 2) {
        return {
          endingState:
            `End state (turning beat 2): the subject turns toward the transformed focal element for "${topic}" with lifted chin and extended hand, ` +
            "the hero prop angled diagonally across center frame beneath sharper rim light and soft background depth.",
          stateChange: `${beatTag} (body #2): pivots toward transformed element under rim light`,
        };
      }
      return {
        endingState:
          `End state (climax beat ${bodyBeatOrdinal}): the subject holds peak posture steadying the hero prop at chest height for "${topic}", ` +
          "secondary props resting motionless on the table while high-contrast key lighting frames the decisive beat.",
        stateChange: `${beatTag} (body #${bodyBeatOrdinal}): reaches peak climax posture with hero prop steady`,
      };
    case "reward":
      return {
        endingState:
          `End state: the subject rests in a calm, confident stance beside the finished result of "${topic}" centered cleanly in frame, ` +
          "all props settled in place beneath steady warm golden hero lighting.",
        stateChange: `${beatTag} (reward): settles into calm hero payoff pose with finished result centered`,
      };
  }
}

function buildDefaultScenes(
  manifest: ProjectManifest,
  durations: number[],
  roles: SceneRole[],
  refAssetIds: string[],
  editorialTrimNote?: string,
): StoryboardScene[] {
  const topic = manifest.brief.topic;
  const stylePrefix = manifest.brief.style ? `${manifest.brief.style}, ` : "";
  const total = durations.length;
  const isIngredients = manifest.brief.studioType === "ingredients";

  const beatLabels: Record<SceneRole, string[]> = {
    hook: ["Opening Hook"],
    setup: ["Rising Setup"],
    body: ["Journey Progression", "Turning Point", "Climax Beat"],
    reward: ["Resolution & Payoff"],
  };

  let bodyIndex = 0;
  return durations.map((duration, idx) => {
    const role = roles[idx] ?? "body";
    const sceneId = `scene-${idx + 1}`;
    let name: string;
    let bodyBeatOrdinal = 0;
    if (role === "body") {
      const options = beatLabels.body;
      name = options[bodyIndex % options.length]!;
      if (durations.filter((_, j) => roles[j] === "body").length > 1) {
        name = `${name} ${bodyIndex + 1}`;
      }
      bodyBeatOrdinal = bodyIndex + 1;
      bodyIndex += 1;
    } else {
      name = beatLabels[role][0]!;
    }

    const isLast = idx === total - 1;
    const notes =
      isLast && editorialTrimNote
        ? editorialTrimNote
        : `Scene ${idx + 1} of ${total} (${role}) maintaining lighting and subject continuity.`;

    const ingredientsEnding = isIngredients
      ? buildIngredientsEndingState(role, topic, bodyBeatOrdinal, idx, total)
      : null;

    return {
      id: sceneId,
      name,
      role,
      duration_seconds: duration,
      editorial_trim_notes: notes,
      start_prompt: isIngredients
        ? `${stylePrefix}Single opening frame for ${name} (${role}): ${topic}. Lock character identity, wardrobe, lighting, and starting pose.`
        : `${stylePrefix}Opening frame for ${name} (${role}): ${topic}.`,
      end_prompt: isIngredients
        ? ""
        : `${stylePrefix}Closing frame for ${name} (${role}), advancing: ${topic}.`,
      video_prompt: isIngredients
        ? `${stylePrefix}Single opening frame motion for ${name} (${role}, ${duration}s): ${topic}. ${ingredientsEnding!.endingState}`
        : `${stylePrefix}Smooth cinematic motion for ${name} (${role}, ${duration}s): ${topic}.`,
      scale_anchor_desc: `Keep primary subject proportions consistent with scene 1 across ${manifest.brief.aspectRatio} frame`,
      state_change: ingredientsEnding
        ? ingredientsEnding.stateChange
        : `Beat ${idx + 1}/${total} progresses narrative arc (${role})`,
      ...(refAssetIds.length > 0 ? { reference_asset_ids: refAssetIds } : {}),
    };
  });
}

function normalizeCustomAssetRef(raw: unknown, idx: number): StoryboardAssetRef {
  const a = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kindRaw = a.kind;
  const kind: StoryboardAssetRef["kind"] =
    kindRaw === "product" ||
    kindRaw === "prop" ||
    kindRaw === "setting" ||
    kindRaw === "character" ||
    kindRaw === "other"
      ? kindRaw
      : "other";
  const usesChar =
    typeof a.uses_character_ref === "boolean"
      ? a.uses_character_ref
      : typeof a.usesCharacterRef === "boolean"
        ? a.usesCharacterRef
        : undefined;
  return {
    id: typeof a.id === "string" && a.id.trim() ? a.id.trim() : `asset_${idx}`,
    name:
      typeof a.name === "string" && a.name.trim()
        ? a.name.trim()
        : typeof a.nameVi === "string" && a.nameVi.trim()
          ? a.nameVi.trim()
          : `Tài sản ${idx + 1}`,
    kind,
    prompt: typeof a.prompt === "string" ? a.prompt : "",
    ...(usesChar !== undefined ? { uses_character_ref: usesChar } : {}),
    ...(Array.isArray(a.reference_asset_ids)
      ? { reference_asset_ids: a.reference_asset_ids.filter((x): x is string => typeof x === "string") }
      : {}),
  };
}

function normalizeCustomScene(
  raw: unknown,
  idx: number,
  total: number,
  isIngredientsMode: boolean,
): StoryboardScene {
  const s = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const imageNode =
    (s.image && typeof s.image === "object" ? (s.image as Record<string, unknown>) : null) ??
    (s.startImage && typeof s.startImage === "object"
      ? (s.startImage as Record<string, unknown>)
      : null);
  const endNode =
    s.endImage && typeof s.endImage === "object" ? (s.endImage as Record<string, unknown>) : null;
  const videoNode =
    s.video && typeof s.video === "object" ? (s.video as Record<string, unknown>) : null;

  const rawRole = s.role;
  const role: StoryboardScene["role"] =
    rawRole === "hook" || rawRole === "setup" || rawRole === "body" || rawRole === "reward"
      ? rawRole
      : idx === 0
        ? "hook"
        : idx === total - 1
          ? "reward"
          : "body";

  const durationRaw =
    typeof s.duration_seconds === "number"
      ? s.duration_seconds
      : typeof s.durationSeconds === "number"
        ? s.durationSeconds
        : NaN;

  const startPrompt =
    typeof s.start_prompt === "string"
      ? s.start_prompt
      : typeof imageNode?.prompt === "string"
        ? imageNode.prompt
        : typeof s.startPrompt === "string"
          ? s.startPrompt
          : typeof s.imagePrompt === "string"
            ? s.imagePrompt
            : "";

  const endPrompt =
    typeof s.end_prompt === "string"
      ? s.end_prompt
      : isIngredientsMode
        ? ""
        : typeof endNode?.prompt === "string"
          ? endNode.prompt
          : typeof s.endPrompt === "string"
            ? s.endPrompt
            : "";

  const videoPrompt =
    typeof s.video_prompt === "string"
      ? s.video_prompt
      : typeof videoNode?.prompt === "string"
        ? videoNode.prompt
        : typeof s.videoPrompt === "string"
          ? s.videoPrompt
          : "";

  const scaleAnchorDesc =
    typeof s.scale_anchor_desc === "string"
      ? s.scale_anchor_desc
      : typeof s.scaleAnchorDesc === "string"
        ? s.scaleAnchorDesc
        : undefined;

  const stateChange =
    typeof s.state_change === "string"
      ? s.state_change
      : typeof s.stateChange === "string"
        ? s.stateChange
        : undefined;

  const editorialTrimNotes =
    typeof s.editorial_trim_notes === "string"
      ? s.editorial_trim_notes
      : typeof s.editorialTrimNotes === "string"
        ? s.editorialTrimNotes
        : undefined;

  const base = s as Partial<StoryboardScene>;
  return {
    ...base,
    id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `scene-${idx + 1}`,
    name:
      typeof s.name === "string" && s.name.trim()
        ? s.name.trim()
        : typeof s.nameVi === "string" && s.nameVi.trim()
          ? s.nameVi.trim()
          : `Cảnh ${idx + 1}`,
    role,
    duration_seconds: durationRaw,
    start_prompt: startPrompt,
    end_prompt: endPrompt,
    video_prompt: videoPrompt,
    ...(scaleAnchorDesc !== undefined ? { scale_anchor_desc: scaleAnchorDesc } : {}),
    ...(stateChange !== undefined ? { state_change: stateChange } : {}),
    ...(editorialTrimNotes !== undefined ? { editorial_trim_notes: editorialTrimNotes } : {}),
  };
}

async function loadCustomScenesFile(
  scenesFile: string,
  capabilities: GatewayCapabilities,
  defaultRefIds: string[],
  context: {
    workspaceDir: string;
    client: DeskGatewayClient;
    projectId: string;
    getRemoteAssetsCache: () => Promise<GatewayAsset[]>;
    uploadedBySha: Map<string, GatewayAsset>;
  },
): Promise<{
  scenes: StoryboardScene[];
  localNodeSources: Map<string, string>;
  totalDurationSeconds: number;
  category?: string;
  dependencyExplanation?: string;
  assets?: StoryboardAssetRef[];
}> {
  const resolvedScenesFile = path.resolve(scenesFile);
  const scenesDir = path.dirname(resolvedScenesFile);
  const raw = await readFile(resolvedScenesFile, "utf8");
  const parsed = JSON.parse(raw) as unknown;

  let rawScenes: unknown[];
  let category: string | undefined;
  let dependencyExplanation: string | undefined;
  let assets: StoryboardAssetRef[] | undefined;
  let isIngredientsMode = false;

  if (Array.isArray(parsed)) {
    rawScenes = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (
      obj.format === "cinemaflow-canvas-v2" &&
      obj.nodes &&
      typeof obj.nodes === "object" &&
      !Array.isArray(obj.nodes)
    ) {
      const nodes = obj.nodes as Record<string, unknown>;
      const proj =
        obj.project && typeof obj.project === "object" && !Array.isArray(obj.project)
          ? (obj.project as Record<string, unknown>)
          : {};
      if (!Array.isArray(nodes.scenes)) {
        throw new Error(`Invalid cinemaflow-canvas-v2 file ${scenesFile}: expected 'nodes.scenes' array`);
      }
      isIngredientsMode = obj.mode === "ingredients";
      rawScenes = nodes.scenes;
      if (typeof proj.category === "string") category = proj.category;
      if (Array.isArray(nodes.assets)) {
        assets = nodes.assets.map((a, idx) => normalizeCustomAssetRef(a, idx));
      }
    } else {
      const container =
        obj.put_request && typeof obj.put_request === "object"
          ? (obj.put_request as Record<string, unknown>)
          : obj;
      if (!Array.isArray(container.scenes)) {
        throw new Error(`Invalid scenes file ${scenesFile}: expected 'scenes' array`);
      }
      isIngredientsMode = obj.mode === "ingredients";
      rawScenes = container.scenes;
      if (typeof container.category === "string") category = container.category;
      if (typeof container.dependency_explanation === "string") {
        dependencyExplanation = container.dependency_explanation;
      }
      if (Array.isArray(container.assets)) {
        assets = container.assets.map((a, idx) => normalizeCustomAssetRef(a, idx));
      }
    }
  } else {
    throw new Error(`Invalid JSON structure in scenes file ${scenesFile}`);
  }

  if (rawScenes.length === 0) {
    throw new Error(`Scenes file ${scenesFile} must contain at least one scene`);
  }

  const maxDuration = capabilities.video.max_duration_seconds;
  const supported = new Set(capabilities.video.supported_durations_seconds);
  const localNodeSources = new Map<string, string>();
  const scenes: StoryboardScene[] = [];

  for (const [idx, rawScene] of rawScenes.entries()) {
    const rawObj =
      rawScene && typeof rawScene === "object"
        ? (rawScene as Record<string, unknown>)
        : {};
    const scene = normalizeCustomScene(rawScene, idx, rawScenes.length, isIngredientsMode);
    if (typeof maxDuration === "number" && Number.isFinite(maxDuration) && scene.duration_seconds > maxDuration) {
      throw new Error(
        `Scene '${scene.id || idx + 1}' duration ${scene.duration_seconds}s exceeds Relay hard limit max_duration_seconds=${maxDuration}s`,
      );
    }
    if (!supported.has(scene.duration_seconds)) {
      throw new Error(
        `Scene '${scene.id || idx + 1}' duration ${scene.duration_seconds}s is not supported by Relay capabilities [${[...supported].join(", ")}]`,
      );
    }

    const sceneId = scene.id || `scene-${idx + 1}`;
    const resolveFrameInput = async (nodeType: "start" | "end"): Promise<string | undefined> => {
      const snakeKey = `${nodeType}_asset_id`;
      const camelKey = `${nodeType}AssetId`;
      const fileKey = `${nodeType}_file`;
      const rawId = rawObj[snakeKey] ?? rawObj[camelKey];
      const rawFile = rawObj[fileKey];
      if (rawObj[snakeKey] !== undefined && rawObj[camelKey] !== undefined && rawObj[snakeKey] !== rawObj[camelKey]) {
        throw new CliError("invalid_arguments", `Scene '${sceneId}' has conflicting ${snakeKey} and ${camelKey}.`);
      }
      if (rawId !== undefined && rawFile !== undefined) {
        throw new CliError("invalid_arguments", `Scene '${sceneId}' cannot specify both ${snakeKey} and ${fileKey}.`);
      }
      if (rawFile !== undefined) {
        if (typeof rawFile !== "string" || !rawFile.trim()) {
          throw new CliError("invalid_arguments", `Scene '${sceneId}' ${fileKey} must be a non-empty path.`);
        }
        const resolvedFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(scenesDir, rawFile);
        const remoteAssetsCache = await context.getRemoteAssetsCache();
        const uploaded = await uploadDeduplicatedProjectImage({
          workspaceDir: context.workspaceDir,
          client: context.client,
          projectId: context.projectId,
          filePath: resolvedFile,
          kind: "image",
          sourceLabel: rawFile,
          remoteAssetsCache,
          uploadedBySha: context.uploadedBySha,
        });
        localNodeSources.set(`${sceneId}:${nodeType}`, resolvedFile);
        return uploaded.asset.id;
      }
      return rawId as string | undefined;
    };

    const startAssetId = await resolveFrameInput("start");
    const endAssetId = await resolveFrameInput("end");

    const {
      start_file: _startFile,
      end_file: _endFile,
      startAssetId: _startCamel,
      endAssetId: _endCamel,
      start_asset_id: _startSnake,
      end_asset_id: _endSnake,
      ...restScene
    } = scene as StoryboardScene & Record<string, unknown>;

    scenes.push({
      ...restScene,
      id: sceneId,
      reference_asset_ids: Array.isArray(scene.reference_asset_ids)
        ? scene.reference_asset_ids
        : defaultRefIds,
      ...(startAssetId !== undefined ? { start_asset_id: startAssetId } : {}),
      ...(endAssetId !== undefined ? { end_asset_id: endAssetId } : {}),
    });
  }

  const totalDurationSeconds = scenes.reduce((acc, s) => acc + s.duration_seconds, 0);
  return { scenes, localNodeSources, totalDurationSeconds, category, dependencyExplanation, assets };
}

function renderStoryboardMarkdown(
  manifest: ProjectManifest,
  data: {
    totalDurationSeconds: number;
    assets: StoryboardAssetRef[];
    scenes: StoryboardScene[];
  },
): { scriptMarkdown: string; charactersMarkdown: string } {
  const scriptLines: string[] = [
    `# ${manifest.brief.title}`,
    "",
    `- **Topic:** ${manifest.brief.topic}`,
    `- **Summary:** ${manifest.brief.summary}`,
    `- **Target Duration:** ${manifest.brief.targetDurationSeconds}s (Planned: ${data.totalDurationSeconds}s)`,
    `- **Aspect Ratio:** ${manifest.brief.aspectRatio}`,
    ...(manifest.brief.style ? [`- **Style:** ${manifest.brief.style}`] : []),
    "",
    "## Scene Breakdown",
    "",
  ];

  let cursor = 0;
  for (const scene of data.scenes) {
    const start = cursor;
    const end = cursor + scene.duration_seconds;
    cursor = end;
    scriptLines.push(
      `### ${scene.id}: ${scene.name} (${scene.role}, ${start}s-${end}s / ${scene.duration_seconds}s)`,
      "",
      `- **Start Frame:** ${scene.start_prompt}`,
      `- **Motion / Video:** ${scene.video_prompt}`,
      ...(scene.end_prompt ? [`- **End Frame:** ${scene.end_prompt}`] : []),
      ...(scene.requires_external_first_last_frame || scene.external_service_note
        ? [
            `- **External First/Last Frame Required:** ${scene.external_service_note ?? "Cần dịch vụ ngoài hỗ trợ khóa first/last frame; không gửi ảnh đích cuối vào dịch vụ hiện tại."}`,
          ]
        : []),
      ...(scene.editorial_trim_notes ? [`- **Editorial Notes:** ${scene.editorial_trim_notes}`] : []),
      "",
    );
  }

  const charLines: string[] = [
    `# Visual & Subject Continuity — ${manifest.brief.title}`,
    "",
    "## Defined Assets",
    "",
  ];
  for (const asset of data.assets) {
    charLines.push(
      `### ${asset.name} (\`${asset.id}\`)`,
      `- **Kind:** ${asset.kind}`,
      `- **Prompt:** ${asset.prompt}`,
      `- **Reference Asset IDs:** ${asset.reference_asset_ids?.join(", ") || "none"}`,
      "",
    );
  }
  charLines.push("## Scene Continuity Anchors", "");
  for (const scene of data.scenes) {
    charLines.push(
      `- **${scene.id}:** Scale anchor: ${scene.scale_anchor_desc ?? "consistent proportions"} | State change: ${scene.state_change ?? "continuous progression"}`,
    );
  }
  charLines.push("");

  return {
    scriptMarkdown: `${scriptLines.join("\n")}\n`,
    charactersMarkdown: `${charLines.join("\n")}\n`,
  };
}

async function writeStoryboardArtifacts(
  workspaceDir: string,
  manifest: ProjectManifest,
  data: {
    capabilities: GatewayCapabilities;
    totalDurationSeconds: number;
    dependencyExplanation: string;
    assets: StoryboardAssetRef[];
    scenes: StoryboardScene[];
  },
): Promise<{ script: string; characters: string; storyboard: string }> {
  const scriptRel = "storyboard/script.md";
  const charsRel = "storyboard/characters.md";
  const sbRel = "storyboard/storyboard.json";

  const { scriptMarkdown, charactersMarkdown } = renderStoryboardMarkdown(manifest, data);

  await atomicWriteFile(
    resolveWorkspacePath(workspaceDir, scriptRel),
    scriptMarkdown,
  );
  await atomicWriteFile(
    resolveWorkspacePath(workspaceDir, charsRel),
    charactersMarkdown,
  );
  await atomicWriteJson(resolveWorkspacePath(workspaceDir, sbRel), {
    projectId: manifest.projectId,
    topic: manifest.brief.topic,
    totalDurationSeconds: data.totalDurationSeconds,
    dependencyExplanation: data.dependencyExplanation,
    capabilitiesVideoDurations: data.capabilities.video.supported_durations_seconds,
    assets: data.assets,
    scenes: data.scenes,
    generatedAt: new Date().toISOString(),
  });

  return {
    script: scriptRel,
    characters: charsRel,
    storyboard: sbRel,
  };
}

/** Converts a local `ManifestScene` into a canonical `StoryboardScene`. */
export function manifestSceneToStoryboardScene(scene: ManifestScene): StoryboardScene {
  return {
    id: scene.id,
    name: scene.name,
    role: scene.role,
    duration_seconds: scene.durationSeconds,
    ...(scene.editorialTrimNotes !== undefined ? { editorial_trim_notes: scene.editorialTrimNotes } : {}),
    start_prompt: scene.startPrompt,
    end_prompt: scene.endPrompt,
    video_prompt: scene.videoPrompt,
    ...(scene.scaleAnchorDesc !== undefined ? { scale_anchor_desc: scene.scaleAnchorDesc } : {}),
    ...(scene.stateChange !== undefined ? { state_change: scene.stateChange } : {}),
    ...(scene.requiresExternalFirstLastFrame ? { requires_external_first_last_frame: true } : {}),
    ...(scene.externalServiceNote ? { external_service_note: scene.externalServiceNote } : {}),
    reference_asset_ids: [...scene.referenceAssetIds],
  };
}

/**
 * Updates `storyboard/script.md`, `storyboard/characters.md`, and `storyboard/storyboard.json`
 * from the reconciled `ProjectManifest`, preserving existing `storyboard.json` shape
 * (object, legacy `put_request` wrapper, root array, or camelCase scene keys) and metadata.
 */
export async function syncStoryboardArtifactsFromManifest(
  workspaceDir: string,
  manifest: ProjectManifest,
  options?: { targetSceneId?: string },
): Promise<{ script: string; characters: string; storyboard: string }> {
  const scriptRel = "storyboard/script.md";
  const charsRel = "storyboard/characters.md";
  const sbRel = "storyboard/storyboard.json";
  const sbAbs = resolveWorkspacePath(workspaceDir, sbRel);

  let existingRaw: unknown;
  try {
    const rawText = await readFile(sbAbs, "utf8");
    existingRaw = JSON.parse(rawText);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const scenes = manifest.scenes.map(manifestSceneToStoryboardScene);
  const totalDurationSeconds = scenes.reduce((sum, s) => sum + s.duration_seconds, 0);
  const { json: updatedSbJson, assets } = patchLocalStoryboardJson(
    existingRaw,
    manifest,
    scenes,
    totalDurationSeconds,
    options,
  );
  const { scriptMarkdown, charactersMarkdown } = renderStoryboardMarkdown(manifest, {
    totalDurationSeconds,
    assets,
    scenes,
  });

  await atomicWriteFile(resolveWorkspacePath(workspaceDir, scriptRel), scriptMarkdown);
  await atomicWriteFile(resolveWorkspacePath(workspaceDir, charsRel), charactersMarkdown);
  await atomicWriteJson(sbAbs, updatedSbJson);

  return {
    script: scriptRel,
    characters: charsRel,
    storyboard: sbRel,
  };
}

function patchSceneRecord(
  existing: Record<string, unknown>,
  revised: StoryboardScene,
): Record<string, unknown> {
  const isCamel =
    "startPrompt" in existing ||
    "endPrompt" in existing ||
    "videoPrompt" in existing ||
    "durationSeconds" in existing ||
    "referenceAssetIds" in existing ||
    "editorialTrimNotes" in existing;
  const next: Record<string, unknown> = { ...existing };

  if (isCamel) {
    next.id = revised.id;
    if ("nameVi" in next && !("name" in next)) {
      next.nameVi = revised.name;
    } else {
      next.name = revised.name;
    }
    next.role = revised.role;
    next.durationSeconds = revised.duration_seconds;
    next.startPrompt = revised.start_prompt;
    next.endPrompt = revised.end_prompt;
    next.videoPrompt = revised.video_prompt;
    if (revised.editorial_trim_notes !== undefined) {
      next.editorialTrimNotes = revised.editorial_trim_notes;
    } else {
      delete next.editorialTrimNotes;
    }
    if (revised.scale_anchor_desc !== undefined) {
      next.scaleAnchorDesc = revised.scale_anchor_desc;
    }
    if (revised.state_change !== undefined) {
      next.stateChange = revised.state_change;
    }
    next.referenceAssetIds = [...(revised.reference_asset_ids ?? [])];
  } else {
    next.id = revised.id;
    next.name = revised.name;
    next.role = revised.role;
    next.duration_seconds = revised.duration_seconds;
    next.start_prompt = revised.start_prompt;
    next.end_prompt = revised.end_prompt;
    next.video_prompt = revised.video_prompt;
    if (revised.editorial_trim_notes !== undefined) {
      next.editorial_trim_notes = revised.editorial_trim_notes;
    } else {
      delete next.editorial_trim_notes;
    }
    if (revised.scale_anchor_desc !== undefined) {
      next.scale_anchor_desc = revised.scale_anchor_desc;
    }
    if (revised.state_change !== undefined) {
      next.state_change = revised.state_change;
    }
    next.reference_asset_ids = [...(revised.reference_asset_ids ?? [])];
  }

  return next;
}

function patchSceneList(
  existingScenes: unknown[],
  canonicalScenes: StoryboardScene[],
  targetSceneId?: string,
): unknown[] {
  if (targetSceneId) {
    const revised = canonicalScenes.find((s) => s.id === targetSceneId);
    if (!revised) return existingScenes;
    return existingScenes.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      return rec.id === targetSceneId ? patchSceneRecord(rec, revised) : item;
    });
  }

  const existingById = new Map<string, Record<string, unknown>>();
  for (const item of existingScenes) {
    if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      existingById.set((item as { id: string }).id, item as Record<string, unknown>);
    }
  }
  return canonicalScenes.map((scene) => {
    const prev = existingById.get(scene.id);
    return prev ? patchSceneRecord(prev, scene) : scene;
  });
}

function patchLocalStoryboardJson(
  existingRaw: unknown,
  manifest: ProjectManifest,
  scenes: StoryboardScene[],
  totalDurationSeconds: number,
  options?: { targetSceneId?: string },
): { json: unknown; assets: StoryboardAssetRef[] } {
  const defaultObj = {
    projectId: manifest.projectId,
    topic: manifest.brief.topic,
    totalDurationSeconds,
    dependencyExplanation: "",
    assets: [] as StoryboardAssetRef[],
    scenes,
    generatedAt: new Date().toISOString(),
  };

  if (existingRaw === undefined) {
    return { json: defaultObj, assets: [] };
  }

  if (Array.isArray(existingRaw)) {
    return {
      json: patchSceneList(existingRaw, scenes, options?.targetSceneId),
      assets: [],
    };
  }

  if (existingRaw && typeof existingRaw === "object") {
    const obj = existingRaw as Record<string, unknown>;
    if (
      obj.put_request &&
      typeof obj.put_request === "object" &&
      Array.isArray((obj.put_request as Record<string, unknown>).scenes)
    ) {
      const putReq = obj.put_request as Record<string, unknown>;
      const assets = Array.isArray(putReq.assets)
        ? (putReq.assets as StoryboardAssetRef[])
        : [];
      const nextPutReq: Record<string, unknown> = {
        ...putReq,
        total_duration_seconds: totalDurationSeconds,
        scenes: patchSceneList(putReq.scenes as unknown[], scenes, options?.targetSceneId),
      };
      return {
        json: {
          ...obj,
          put_request: nextPutReq,
        },
        assets,
      };
    }

    if (Array.isArray(obj.scenes)) {
      const assets = Array.isArray(obj.assets)
        ? (obj.assets as StoryboardAssetRef[])
        : [];
      const nextObj: Record<string, unknown> = {
        ...obj,
        scenes: patchSceneList(obj.scenes, scenes, options?.targetSceneId),
      };
      if ("total_duration_seconds" in nextObj && !("totalDurationSeconds" in nextObj)) {
        nextObj.total_duration_seconds = totalDurationSeconds;
      } else {
        nextObj.totalDurationSeconds = totalDurationSeconds;
      }
      if ("generatedAt" in nextObj) {
        nextObj.generatedAt = new Date().toISOString();
      }
      return { json: nextObj, assets };
    }
  }

  return { json: defaultObj, assets: [] };
}

function hasStoryboardDiverged(
  localScenes: ManifestScene[],
  remoteScenes: StoryboardScene[],
): boolean {
  if (localScenes.length !== remoteScenes.length) {
    return true;
  }
  for (let i = 0; i < localScenes.length; i += 1) {
    const local = localScenes[i]!;
    const remote = remoteScenes[i]!;
    if (local.id !== remote.id) return true;
    if ((local.name ?? "").trim() !== (remote.name ?? "").trim()) return true;
    if (local.role !== remote.role) return true;
    if (local.durationSeconds !== remote.duration_seconds) return true;
    if ((local.startPrompt ?? "").trim() !== (remote.start_prompt ?? "").trim()) return true;
    if ((local.endPrompt ?? "").trim() !== (remote.end_prompt ?? "").trim()) return true;
    if ((local.videoPrompt ?? "").trim() !== (remote.video_prompt ?? "").trim()) return true;
    if ((local.editorialTrimNotes ?? "").trim() !== (remote.editorial_trim_notes ?? "").trim()) return true;
    if ((local.scaleAnchorDesc ?? "").trim() !== (remote.scale_anchor_desc ?? "").trim()) return true;
    if ((local.stateChange ?? "").trim() !== (remote.state_change ?? "").trim()) return true;
    const localRefs = local.referenceAssetIds ?? [];
    const remoteRefs = remote.reference_asset_ids ?? [];
    if (
      localRefs.length !== remoteRefs.length ||
      localRefs.some((id, idx) => id !== remoteRefs[idx])
    ) {
      return true;
    }
  }
  return false;
}

interface LocalFileSnapshot {
  path: string;
  existed: boolean;
  content: Buffer | null;
  skipRollback?: boolean;
}

async function snapshotLocalFiles(paths: string[]): Promise<LocalFileSnapshot[]> {
  return Promise.all(
    paths.map(async (filePath) => {
      try {
        const content = await readFile(filePath);
        return { path: filePath, existed: true, content };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return { path: filePath, existed: false, content: null };
        }
        if (code === "EISDIR") {
          return { path: filePath, existed: true, content: null, skipRollback: true };
        }
        throw err;
      }
    }),
  );
}

async function rollbackLocalFiles(snapshots: LocalFileSnapshot[]): Promise<void> {
  for (const snap of snapshots) {
    if (snap.skipRollback) continue;
    if (snap.existed && snap.content !== null) {
      await atomicWriteFile(snap.path, snap.content).catch(() => undefined);
    } else if (!snap.existed) {
      await unlink(snap.path).catch(() => undefined);
    }
  }
}
