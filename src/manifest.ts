import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "./fsAtomic.js";
import {
  type GatewayJob,
  type GatewayProject,
  type IdempotencyRecord,
  type ManifestAsset,
  type ManifestExport,
  type ManifestJob,
  type ManifestScene,
  type NodeType,
  normalizeAssignedAgent,
  type OrchestratorMode,
  type PendingIntent,
  type PendingIntentKind,
  type ProjectBrief,
  type ProjectManifest,
  type PutStoryboardResponse,
  type ReviseSceneResponse,
  SCHEMA_VERSION,
} from "./types.js";

export const WORKSPACE_SUBDIRS = [
  "refs",
  "storyboard",
  "assets",
  "audio",
  "edit",
  "exports",
] as const;

export const MANIFEST_FILENAME = "project.json";

/** Returns the path to `project.json` inside `workspaceDir`. */
export function getManifestPath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), MANIFEST_FILENAME);
}

/**
 * Validates and resolves a workspace-relative path, rejecting absolute paths,
 * NUL bytes, and `..` traversal outside `workspaceDir`.
 */
export function resolveWorkspacePath(
  workspaceDir: string,
  relativePath: string,
): string {
  if (!relativePath || relativePath.includes("\0")) {
    throw new Error("Workspace path must be a non-empty relative path");
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    throw new Error(`Absolute paths are forbidden in manifest: ${relativePath}`);
  }
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, relativePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${relativePath}`);
  }
  return resolved;
}

/**
 * Normalizes a local path (relative or inside `workspaceDir`) into a POSIX
 * workspace-relative path, rejecting any path outside `workspaceDir`.
 */
export function toWorkspaceRelativePath(
  workspaceDir: string,
  candidatePath: string,
): string {
  const root = path.resolve(workspaceDir);
  const resolved = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(root, candidatePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${candidatePath}`);
  }
  return rel.split(path.sep).join("/");
}

/** Ensures all required Desk workspace subdirectories exist. */
export async function ensureWorkspaceDirs(workspaceDir: string): Promise<void> {
  const root = path.resolve(workspaceDir);
  await mkdir(root, { recursive: true });
  await Promise.all(
    WORKSPACE_SUBDIRS.map((sub) => mkdir(path.join(root, sub), { recursive: true })),
  );
}

/**
 * Initializes workspace subdirectories and writes an initial `project.json`
 * atomically. Throws if `project.json` already exists unless `overwrite` is true.
 */
export async function initWorkspace(
  workspaceDir: string,
  brief: ProjectBrief,
  options?: { orchestrator?: OrchestratorMode; overwrite?: boolean; project?: GatewayProject },
): Promise<ProjectManifest> {
  await ensureWorkspaceDirs(workspaceDir);
  const manifestPath = getManifestPath(workspaceDir);

  if (!options?.overwrite) {
    try {
      await stat(manifestPath);
      throw new Error(`Workspace already initialized at ${manifestPath}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  const normalizedRefs = brief.referenceFiles.map((refPath) =>
    toWorkspaceRelativePath(workspaceDir, refPath),
  );
  const now = new Date().toISOString();

  const manifest: ProjectManifest = {
    schemaVersion: SCHEMA_VERSION,
    brief: {
      ...brief,
      referenceFiles: normalizedRefs,
      createdAt: brief.createdAt || now,
    },
    projectId: null,
    webUrl: null,
    orchestrator: options?.orchestrator ?? "desk",
    stateRevision: 0,
    storyboardRevision: 0,
    groupId: null,
    scenes: [],
    pendingIntents: [],
    idempotencyKeys: {},
    jobs: {},
    assets: {},
    exports: [],
    createdAt: now,
    updatedAt: now,
  };

  const initialized = options?.project ? mergeProjectSnapshot(manifest, options.project) : manifest;
  await writeManifest(workspaceDir, initialized);
  return initialized;
}

/** Validates relative path invariants across a `ProjectManifest`. */
function assertManifestPathsValid(workspaceDir: string, manifest: ProjectManifest): void {
  for (const refFile of manifest.brief.referenceFiles) {
    resolveWorkspacePath(workspaceDir, refFile);
  }
  for (const scene of manifest.scenes) {
    if (scene.startImagePath) resolveWorkspacePath(workspaceDir, scene.startImagePath);
    if (scene.endImagePath) resolveWorkspacePath(workspaceDir, scene.endImagePath);
    if (scene.videoPath) resolveWorkspacePath(workspaceDir, scene.videoPath);
  }
  for (const asset of Object.values(manifest.assets)) {
    resolveWorkspacePath(workspaceDir, asset.relativePath);
  }
  for (const exp of manifest.exports) {
    resolveWorkspacePath(workspaceDir, exp.relativePath);
  }
}

/** Reads and validates `project.json` from `workspaceDir`. */
export async function readManifest(workspaceDir: string): Promise<ProjectManifest> {
  const manifestPath = getManifestPath(workspaceDir);
  const raw = await readFile(manifestPath, "utf8");
  const parsed = JSON.parse(raw) as ProjectManifest;

  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Unsupported manifest schemaVersion in ${manifestPath}: expected ${SCHEMA_VERSION}`,
    );
  }

  assertManifestPathsValid(workspaceDir, parsed);
  return parsed;
}

/** Writes `project.json` atomically after validating all workspace-relative paths. */
export async function writeManifest(
  workspaceDir: string,
  manifest: ProjectManifest,
): Promise<void> {
  assertManifestPathsValid(workspaceDir, manifest);
  const next: ProjectManifest = {
    ...manifest,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(getManifestPath(workspaceDir), next);
}

const manifestMutexes = new Map<string, Promise<void>>();

async function withManifestLock<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(workspaceDir);
  const prev = manifestMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  manifestMutexes.set(key, prev.then(() => gate, () => gate));
  await prev;

  const lockPath = path.join(key, ".project.json.lock");
  const deadline = Date.now() + 5000;
  let lockAcquired = false;
  try {
    while (!lockAcquired) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.close();
        lockAcquired = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          const st = await stat(lockPath);
          if (Date.now() - st.mtimeMs > 10_000) {
            await unlink(lockPath).catch(() => undefined);
            continue;
          }
        } catch {
          // Lock removed concurrently
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for manifest lock in ${workspaceDir}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    return await fn();
  } finally {
    if (lockAcquired) {
      await unlink(lockPath).catch(() => undefined);
    }
    release();
    if (manifestMutexes.get(key) === gate) {
      manifestMutexes.delete(key);
    }
  }
}

/**
 * Atomically reads the latest `project.json` under an exclusive lock, applies
 * `updater`, and writes the result back only when `updater` returns a new object.
 */
export async function updateManifest(
  workspaceDir: string,
  updater: (current: ProjectManifest) => ProjectManifest | null | Promise<ProjectManifest | null>,
): Promise<ProjectManifest> {
  return withManifestLock(workspaceDir, async () => {
    const current = await readManifest(workspaceDir);
    const next = await updater(current);
    if (!next) return current;
    await writeManifest(workspaceDir, next);
    return next;
  });
}

/** Generates a unique idempotency key with optional readable prefix. */
export function createIdempotencyKey(prefix = "desk"): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "desk";
  return `${safePrefix}-${randomUUID()}`;
}

/** Canonicalizes a JSON value with sorted keys for stable payload fingerprinting. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Computes a SHA-256 hex fingerprint of any JSON-serializable payload. */
export function computePayloadFingerprint(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** Derives a deterministic idempotency key from scope and payload fingerprint. */
export function deterministicIdempotencyKey(scope: string, payload: unknown): string {
  const hash = computePayloadFingerprint(payload).slice(0, 24);
  const safeScope = scope.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32);
  return `${safeScope}-${hash}`;
}

export interface RecordIntentInput {
  kind: PendingIntentKind;
  payload: unknown;
  idempotencyKey?: string;
  sceneId?: string;
  nodeType?: NodeType;
  reviewCandidates?: boolean;
  skipCharacterReferences?: boolean;
}

/**
 * Records a pending intent and its `Idempotency-Key` atomically into
 * `project.json` BEFORE sending the mutating request to Relay.
 */
export async function recordIntent(
  workspaceDir: string,
  input: RecordIntentInput,
): Promise<{ manifest: ProjectManifest; intent: PendingIntent }> {
  let resultIntent!: PendingIntent;
  const manifest = await updateManifest(workspaceDir, (current) => {
    const now = new Date().toISOString();
    const payloadHash = computePayloadFingerprint(input.payload);
    const idempotencyKey =
      input.idempotencyKey ?? createIdempotencyKey(input.kind.replace(/_/g, "-"));

    const existingRecord = current.idempotencyKeys[idempotencyKey];
    if (existingRecord) {
      if (existingRecord.payloadHash !== payloadHash) {
        throw new Error(
          `Idempotency key '${idempotencyKey}' already recorded for a different payload`,
        );
      }
      const existingIntent = current.pendingIntents.find(
        (i) => i.intentId === existingRecord.intentId,
      );
      if (existingIntent) {
        resultIntent = existingIntent;
        return null;
      }
    }

    const intent: PendingIntent = {
      intentId: `intent_${randomUUID()}`,
      kind: input.kind,
      idempotencyKey,
      payloadHash,
      ...(input.sceneId ? { sceneId: input.sceneId } : {}),
      ...(input.nodeType ? { nodeType: input.nodeType } : {}),
      ...(input.skipCharacterReferences ? { skipCharacterReferences: true } : {}),
      ...(input.reviewCandidates ? { reviewCandidates: true } : {}),
      ...(input.payload && typeof input.payload === "object" && (input.payload as { top_up?: unknown }).top_up === true
        ? { topUp: true }
        : {}),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    const record: IdempotencyRecord = {
      key: idempotencyKey,
      kind: input.kind,
      payloadHash,
      intentId: intent.intentId,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    resultIntent = intent;
    return {
      ...current,
      pendingIntents: [...current.pendingIntents, intent],
      idempotencyKeys: {
        ...current.idempotencyKeys,
        [idempotencyKey]: record,
      },
    };
  });

  return { manifest, intent: resultIntent };
}

/** Updates a recorded intent and its idempotency entry after Relay responds. */
export async function updateIntentStatus(
  workspaceDir: string,
  intentId: string,
  status: PendingIntent["status"],
  extra?: { resolvedId?: string; error?: string },
): Promise<ProjectManifest> {
  return updateManifest(workspaceDir, (manifest) => {
    const now = new Date().toISOString();
    let matchedKey: string | null = null;
    const pendingIntents = manifest.pendingIntents.map((intent) => {
      if (intent.intentId !== intentId) return intent;
      matchedKey = intent.idempotencyKey;
      return {
        ...intent,
        status,
        ...(extra?.resolvedId ? { resolvedId: extra.resolvedId } : {}),
        ...(extra?.error !== undefined ? { error: extra.error } : {}),
        updatedAt: now,
      };
    });

    const idempotencyKeys = { ...manifest.idempotencyKeys };
    const existingKeyRecord = matchedKey ? idempotencyKeys[matchedKey] : undefined;
    if (matchedKey && existingKeyRecord) {
      idempotencyKeys[matchedKey] = {
        ...existingKeyRecord,
        status,
        ...(extra?.resolvedId ? { resolvedId: extra.resolvedId } : {}),
        updatedAt: now,
      };
    }

    return {
      ...manifest,
      pendingIntents,
      idempotencyKeys,
    };
  });
}

/** Reconciles a Gateway project snapshot into `project.json`. */
export async function reconcileProjectSnapshot(
  workspaceDir: string,
  project: GatewayProject,
): Promise<ProjectManifest> {
  return updateManifest(workspaceDir, (current) => mergeProjectSnapshot(current, project));
}

function mergeProjectSnapshot(manifest: ProjectManifest, project: GatewayProject): ProjectManifest {
  const existingById = new Map(manifest.scenes.map((s) => [s.id, s]));

  const mergedScenes: ManifestScene[] =
    project.scenes.length > 0
      ? project.scenes.map((scene, idx) => {
          const prev = existingById.get(scene.id);
          return {
            id: scene.id,
            index: idx,
            name: scene.name,
            role: scene.role,
            durationSeconds: scene.duration_seconds,
            startPrompt: scene.start_prompt,
            endPrompt: scene.end_prompt,
            videoPrompt: scene.video_prompt,
            editorialTrimNotes: scene.editorial_trim_notes,
            scaleAnchorDesc: scene.scale_anchor_desc,
            stateChange: scene.state_change,
            referenceAssetIds: scene.reference_asset_ids ?? prev?.referenceAssetIds ?? [],
            startImagePath: prev?.startImagePath,
            ...(prev?.startAssetId ? { startAssetId: prev.startAssetId } : {}),
            ...(prev?.startSelectedJobId ? { startSelectedJobId: prev.startSelectedJobId } : {}),
            ...(prev?.startSelectedRoundJobIds ? { startSelectedRoundJobIds: prev.startSelectedRoundJobIds } : {}),
            endImagePath: prev?.endImagePath,
            ...(prev?.endAssetId ? { endAssetId: prev.endAssetId } : {}),
            ...(prev?.endSelectedJobId ? { endSelectedJobId: prev.endSelectedJobId } : {}),
            ...(prev?.endSelectedRoundJobIds ? { endSelectedRoundJobIds: prev.endSelectedRoundJobIds } : {}),
            videoPath: prev?.videoPath,
            ...(prev?.videoAssetId ? { videoAssetId: prev.videoAssetId } : {}),
            ...(prev?.videoSelectedJobId ? { videoSelectedJobId: prev.videoSelectedJobId } : {}),
            ...(prev?.videoSelectedRoundJobIds ? { videoSelectedRoundJobIds: prev.videoSelectedRoundJobIds } : {}),
            ...(prev?.imageCount !== undefined ? { imageCount: prev.imageCount } : {}),
            ...(prev?.videoCount !== undefined ? { videoCount: prev.videoCount } : {}),
            status: prev?.status ?? "planned",
          };
        })
      : manifest.scenes;

  const remoteCfg = project.production_config;
  const resolvedAspectRatio = remoteCfg?.aspect_ratio ?? (project.aspect_ratio || undefined);
  const mergedProductionConfig =
    remoteCfg &&
    (resolvedAspectRatio !== undefined ||
      remoteCfg.image_count !== undefined ||
      remoteCfg.video_count !== undefined ||
      remoteCfg.video_duration !== undefined ||
      remoteCfg.quality_tier !== undefined ||
      remoteCfg.qa_mode !== undefined ||
      remoteCfg.quality_requirements !== undefined)
      ? {
          ...manifest.productionConfig,
          ...(resolvedAspectRatio !== undefined ? { aspectRatio: resolvedAspectRatio } : {}),
          ...(remoteCfg.image_count !== undefined ? { imageCount: remoteCfg.image_count } : {}),
          ...(remoteCfg.video_count !== undefined ? { videoCount: remoteCfg.video_count } : {}),
          ...(remoteCfg.video_duration !== undefined ? { videoDuration: remoteCfg.video_duration } : {}),
          ...(remoteCfg.quality_tier !== undefined ? { qualityTier: remoteCfg.quality_tier } : {}),
          ...(remoteCfg.qa_mode !== undefined ? { qaMode: remoteCfg.qa_mode } : {}),
          ...(remoteCfg.quality_requirements !== undefined
            ? { qualityRequirements: remoteCfg.quality_requirements }
            : {}),
        }
      : manifest.productionConfig;

  const nextBrief =
    project.studio_type || remoteCfg?.aspect_ratio
      ? {
          ...manifest.brief,
          ...(project.studio_type ? { studioType: project.studio_type } : {}),
          ...(remoteCfg?.aspect_ratio ? { aspectRatio: remoteCfg.aspect_ratio } : {}),
        }
      : manifest.brief;

  return {
    ...manifest,
    brief: nextBrief,
    ...(mergedProductionConfig ? { productionConfig: mergedProductionConfig } : {}),
    projectId: project.id,
    webUrl: project.web_url,
    orchestrator: project.orchestrator,
    ...(project.manager ? { manager: project.manager } : {}),
    stateRevision: project.state_revision,
    storyboardRevision: project.storyboard_revision,
    groupId: project.group_id ?? manifest.groupId,
    scenes: mergedScenes,
  };
}

/** Reconciles a `PutStoryboardResponse` into `project.json`. */
export async function reconcileStoryboard(
  workspaceDir: string,
  storyboard: PutStoryboardResponse,
): Promise<ProjectManifest> {
  const manifest = await readManifest(workspaceDir);
  const existingById = new Map(manifest.scenes.map((s) => [s.id, s]));

  const scenes: ManifestScene[] = storyboard.scenes.map((scene, idx) => {
    const prev = existingById.get(scene.id);
    const startCleared =
      scene.start_frame !== undefined &&
      !scene.start_frame?.asset_id &&
      !scene.start_frame?.file_path;
    const endCleared =
      scene.end_frame !== undefined &&
      !scene.end_frame?.asset_id &&
      !scene.end_frame?.file_path;
    const videoCleared =
      scene.video !== undefined &&
      !scene.video?.asset_id &&
      !scene.video?.file_path;
    const startAssetId =
      scene.start_frame !== undefined
        ? (scene.start_frame?.asset_id ?? undefined)
        : prev?.startAssetId;
    const endAssetId =
      scene.end_frame !== undefined
        ? (scene.end_frame?.asset_id ?? undefined)
        : prev?.endAssetId;
    const videoAssetId =
      scene.video !== undefined
        ? (scene.video?.asset_id ?? undefined)
        : prev?.videoAssetId;
    const startSelectedJobId = startCleared
      ? undefined
      : scene.start_frame?.selected_job_id ??
        (startAssetId && startAssetId === prev?.startAssetId ? prev?.startSelectedJobId : undefined);
    const startSelectedRoundJobIds = startCleared
      ? undefined
      : scene.start_frame?.selected_round_job_ids ??
        (startAssetId && startAssetId === prev?.startAssetId ? prev?.startSelectedRoundJobIds : undefined);
    const endSelectedJobId = endCleared
      ? undefined
      : scene.end_frame?.selected_job_id ??
        (endAssetId && endAssetId === prev?.endAssetId ? prev?.endSelectedJobId : undefined);
    const endSelectedRoundJobIds = endCleared
      ? undefined
      : scene.end_frame?.selected_round_job_ids ??
        (endAssetId && endAssetId === prev?.endAssetId ? prev?.endSelectedRoundJobIds : undefined);
    const videoSelectedJobId = videoCleared
      ? undefined
      : scene.video?.selected_job_id ??
        (videoAssetId && videoAssetId === prev?.videoAssetId ? prev?.videoSelectedJobId : undefined);
    const videoSelectedRoundJobIds = videoCleared
      ? undefined
      : scene.video?.selected_round_job_ids ??
        (videoAssetId && videoAssetId === prev?.videoAssetId ? prev?.videoSelectedRoundJobIds : undefined);
    return {
      id: scene.id,
      index: idx,
      name: scene.name,
      role: scene.role,
      durationSeconds: scene.duration_seconds,
      startPrompt: scene.start_prompt,
      endPrompt: scene.end_prompt,
      videoPrompt: scene.video_prompt,
      editorialTrimNotes: scene.editorial_trim_notes,
      scaleAnchorDesc: scene.scale_anchor_desc,
      stateChange: scene.state_change,
      ...(scene.requires_external_first_last_frame ? { requiresExternalFirstLastFrame: true } : {}),
      ...(scene.external_service_note ? { externalServiceNote: scene.external_service_note } : {}),
      referenceAssetIds: scene.reference_asset_ids ?? prev?.referenceAssetIds ?? [],
      startImagePath: startCleared ? undefined : prev?.startImagePath,
      ...(startAssetId ? { startAssetId } : {}),
      ...(startSelectedJobId ? { startSelectedJobId } : {}),
      ...(startSelectedRoundJobIds ? { startSelectedRoundJobIds } : {}),
      endImagePath: endCleared ? undefined : prev?.endImagePath,
      ...(endAssetId ? { endAssetId } : {}),
      ...(endSelectedJobId ? { endSelectedJobId } : {}),
      ...(endSelectedRoundJobIds ? { endSelectedRoundJobIds } : {}),
      videoPath: videoCleared ? undefined : prev?.videoPath,
      ...(videoAssetId ? { videoAssetId } : {}),
      ...(videoSelectedJobId ? { videoSelectedJobId } : {}),
      ...(videoSelectedRoundJobIds ? { videoSelectedRoundJobIds } : {}),
      ...(prev?.imageCount !== undefined ? { imageCount: prev.imageCount } : {}),
      ...(prev?.videoCount !== undefined ? { videoCount: prev.videoCount } : {}),
      status: prev?.status ?? "planned",
    };
  });

  const updated: ProjectManifest = {
    ...manifest,
    stateRevision: storyboard.state_revision,
    storyboardRevision: storyboard.storyboard_revision,
    scenes,
  };

  await writeManifest(workspaceDir, updated);
  return updated;
}

/**
 * Reconciles a single revised scene (`PATCH /projects/:id/scenes/:sceneId`)
 * into `project.json` without touching other scenes, order, jobs, pendingIntents,
 * or existing media paths and candidate selections.
 */
export async function reconcileSceneRevision(
  workspaceDir: string,
  revision: Pick<
    ReviseSceneResponse,
    "scene_id" | "scene" | "state_revision" | "storyboard_revision"
  >,
): Promise<ProjectManifest> {
  return updateManifest(workspaceDir, (current) => {
    const targetIndex = current.scenes.findIndex((s) => s.id === revision.scene_id);
    if (targetIndex < 0) {
      throw new Error(
        `Scene '${revision.scene_id}' was not found in local manifest; run 'desk status --sync' to reconcile.`,
      );
    }

    const scenes = current.scenes.map((prev, idx) => {
      if (idx !== targetIndex) return prev;
      return {
        ...prev,
        durationSeconds: revision.scene.duration_seconds,
        startPrompt: revision.scene.start_prompt,
        endPrompt: revision.scene.end_prompt,
        videoPrompt: revision.scene.video_prompt,
        editorialTrimNotes: revision.scene.editorial_trim_notes,
        scaleAnchorDesc: revision.scene.scale_anchor_desc,
        stateChange: revision.scene.state_change,
        ...(revision.scene.requires_external_first_last_frame
          ? { requiresExternalFirstLastFrame: true }
          : { requiresExternalFirstLastFrame: undefined }),
        ...(revision.scene.external_service_note
          ? { externalServiceNote: revision.scene.external_service_note }
          : { externalServiceNote: undefined }),
        referenceAssetIds: revision.scene.reference_asset_ids ?? [],
      };
    });

    return {
      ...current,
      stateRevision: revision.state_revision,
      storyboardRevision: revision.storyboard_revision,
      scenes,
    };
  });
}

/** Reconciles a Gateway job record and its matching pending intent into `project.json`. */
export async function reconcileJob(
  workspaceDir: string,
  job: GatewayJob,
): Promise<ProjectManifest> {
  return updateManifest(workspaceDir, (manifest) => {
    const now = new Date().toISOString();
    const existingJob = manifest.jobs[job.id];
    const resolvedIdempotencyKey =
      job.idempotency_key ||
      existingJob?.idempotencyKey ||
      manifest.pendingIntents.find((i) => i.resolvedId === job.id)?.idempotencyKey ||
      "";

    const matchingIntent = resolvedIdempotencyKey
      ? manifest.pendingIntents.find((i) => i.idempotencyKey === resolvedIdempotencyKey || i.resolvedId === job.id)
      : manifest.pendingIntents.find((i) => i.resolvedId === job.id);

    const qualityTier = job.quality_tier ?? existingJob?.qualityTier;
    const qaMode = job.qa_mode ?? existingJob?.qaMode;
    const distinctWorkerCount = job.distinct_worker_count ?? existingJob?.distinctWorkerCount;
    const requiredMinWorkers = job.required_min_workers ?? existingJob?.requiredMinWorkers;
    const qualityThresholdMet = job.quality_threshold_met ?? existingJob?.qualityThresholdMet;
    const qualityWarning =
      job.quality_warning !== undefined
        ? job.quality_warning
        : job.quality_threshold_met === true
          ? undefined
          : existingJob?.qualityWarning;

    const mappedJob: ManifestJob = {
      jobId: job.id,
      projectId: job.project_id,
      sceneId: job.scene_id,
      jobType: job.job_type,
      nodeType: job.node_type,
      idempotencyKey: resolvedIdempotencyKey,
      status: job.status,
      ...(job.phase ? { phase: job.phase } : {}),
      cancelRequested: job.cancel_requested,
      assetIds: [...job.asset_ids],
      ...(job.review_candidates || existingJob?.reviewCandidates
        ? { reviewCandidates: true }
        : {}),
      ...(job.top_up || existingJob?.topUp || matchingIntent?.topUp
        ? { topUp: true }
        : {}),
      ...(existingJob?.stale ? { stale: true } : {}),
      ...(job.worker_count !== undefined || existingJob?.workerCount !== undefined
        ? { workerCount: job.worker_count ?? existingJob?.workerCount }
        : {}),
      ...(existingJob?.earlyReviewSeenCount !== undefined
        ? { earlyReviewSeenCount: existingJob.earlyReviewSeenCount }
        : {}),
      ...(qualityTier !== undefined ? { qualityTier } : {}),
      ...(qaMode !== undefined ? { qaMode } : {}),
      ...(distinctWorkerCount !== undefined ? { distinctWorkerCount } : {}),
      ...(requiredMinWorkers !== undefined ? { requiredMinWorkers } : {}),
      ...(qualityThresholdMet !== undefined ? { qualityThresholdMet } : {}),
      ...(qualityWarning !== undefined ? { qualityWarning } : {}),
      errorCode: job.error_code,
      errorMessage: job.error_message,
      retryable: job.retryable,
      assignedAgent: normalizeAssignedAgent(job.assigned_agent),
      ...(job.subTasks !== undefined
        ? { subTasks: job.subTasks.map((t) => ({ ...t })) }
        : {}),
      ...(job.agentDistribution !== undefined
        ? { agentDistribution: { ...job.agentDistribution } }
        : {}),
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      startedAt: job.started_at ?? null,
      completedAt: job.completed_at ?? null,
    };

    const pendingIntents = manifest.pendingIntents.map((intent) => {
      if (!resolvedIdempotencyKey || intent.idempotencyKey !== resolvedIdempotencyKey) {
        return intent;
      }
      return {
        ...intent,
        status: "committed" as const,
        resolvedId: job.id,
        updatedAt: now,
      };
    });

    const idempotencyKeys = { ...manifest.idempotencyKeys };
    const existingJobKeyRecord = resolvedIdempotencyKey
      ? idempotencyKeys[resolvedIdempotencyKey]
      : undefined;
    if (resolvedIdempotencyKey && existingJobKeyRecord) {
      idempotencyKeys[resolvedIdempotencyKey] = {
        ...existingJobKeyRecord,
        status: "committed",
        resolvedId: job.id,
        updatedAt: now,
      };
    }

    const scenes = manifest.scenes.map((scene) => {
      if (scene.id !== job.scene_id || existingJob?.stale) return scene;
      if (scene.videoPath && job.node_type !== "video") return scene;
      if (job.status === "queued" || job.status === "running") {
        return { ...scene, status: "generating" as const };
      }
      if (job.status === "failed") {
        return { ...scene, status: "failed" as const };
      }
      if (job.status === "cancelled") {
        return { ...scene, status: "cancelled" as const };
      }
      return scene;
    });

    return {
      ...manifest,
      jobs: {
        ...manifest.jobs,
        [job.id]: mappedJob,
      },
      pendingIntents,
      idempotencyKeys,
      scenes,
    };
  });
}

export interface RegisterVerifiedAssetInput {
  assetId: string;
  projectId: string;
  sceneId: string | null;
  jobId: string | null;
  kind: ManifestAsset["kind"];
  nodeType?: NodeType;
  candidate?: boolean;
  relativePath: string;
  contentType: string;
  expectedSha256?: string;
  downloadedAt?: string | null;
  uploadedAt?: string | null;
}

/**
 * Verifies a local file exists inside `workspaceDir`, computes its SHA-256
 * checksum (checking against `expectedSha256` when supplied), and registers the
 * asset + scene file reference in `project.json`.
 */
export async function registerVerifiedAsset(
  workspaceDir: string,
  input: RegisterVerifiedAssetInput,
): Promise<ProjectManifest> {
  const relPath = toWorkspaceRelativePath(workspaceDir, input.relativePath);
  const absPath = resolveWorkspacePath(workspaceDir, relPath);
  const bytes = await readFile(absPath);
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");

  if (
    input.expectedSha256 &&
    input.expectedSha256.toLowerCase() !== actualSha256.toLowerCase()
  ) {
    throw new Error(
      `SHA-256 mismatch for ${relPath}: expected ${input.expectedSha256}, got ${actualSha256}`,
    );
  }

  return updateManifest(workspaceDir, (manifest) => {
    const entry: ManifestAsset = {
      assetId: input.assetId,
      projectId: input.projectId,
      sceneId: input.sceneId,
      jobId: input.jobId,
      kind: input.kind,
      relativePath: relPath,
      contentType: input.contentType,
      sizeBytes: bytes.byteLength,
      sha256: actualSha256,
      verified: true,
      downloadedAt: input.downloadedAt ?? new Date().toISOString(),
      uploadedAt: input.uploadedAt ?? null,
    };

    const scenes = manifest.scenes.map((scene) => {
      if (input.candidate || !input.sceneId || scene.id !== input.sceneId) return scene;
      const next = { ...scene };
      if (input.nodeType === "start") next.startImagePath = relPath;
      else if (input.nodeType === "end") next.endImagePath = relPath;
      else if (input.nodeType === "video" || input.kind === "video") {
        next.videoPath = relPath;
        next.status = "ready";
      }
      return next;
    });

    return {
      ...manifest,
      assets: {
        ...manifest.assets,
        [input.assetId]: entry,
      },
      scenes,
    };
  });
}

/** Registers a verified final export artifact in `project.json`. */
export async function registerExport(
  workspaceDir: string,
  exportEntry: Omit<ManifestExport, "relativePath" | "sha256" | "verified"> & {
    relativePath: string;
    expectedSha256?: string;
  },
): Promise<ProjectManifest> {
  const relPath = toWorkspaceRelativePath(workspaceDir, exportEntry.relativePath);
  const absPath = resolveWorkspacePath(workspaceDir, relPath);
  const bytes = await readFile(absPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  if (
    exportEntry.expectedSha256 &&
    exportEntry.expectedSha256.toLowerCase() !== sha256.toLowerCase()
  ) {
    throw new Error(
      `SHA-256 mismatch for export ${relPath}: expected ${exportEntry.expectedSha256}, got ${sha256}`,
    );
  }

  const manifest = await readManifest(workspaceDir);
  const record: ManifestExport = {
    exportId: exportEntry.exportId,
    assetId: exportEntry.assetId,
    relativePath: relPath,
    durationSeconds: exportEntry.durationSeconds,
    videoCodec: exportEntry.videoCodec,
    audioCodec: exportEntry.audioCodec,
    width: exportEntry.width,
    height: exportEntry.height,
    sha256,
    verified: true,
    createdAt: exportEntry.createdAt,
  };

  const updated: ProjectManifest = {
    ...manifest,
    exports: [...manifest.exports.filter((e) => e.exportId !== record.exportId), record],
  };

  await writeManifest(workspaceDir, updated);
  return updated;
}
