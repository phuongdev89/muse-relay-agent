import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DeskGatewayClient } from "../client/types.js";
import { CliError } from "../commands/context.js";
import {
  deterministicIdempotencyKey,
  readManifest,
  recordIntent,
  registerVerifiedAsset,
  resolveWorkspacePath,
  updateIntentStatus,
} from "../manifest.js";
import type {
  AssetKind,
  GatewayAsset,
  NodeType,
  ProjectManifest,
} from "../types.js";
import {
  intentStatusForError,
  listAllAssets,
  withTransientRetry,
} from "./payloads.js";

const execFileAsync = promisify(execFile);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export interface FfprobeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  duration?: string;
}

export interface FfprobeFormat {
  filename?: string;
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
}

export interface FfprobeResult {
  format: FfprobeFormat;
  streams: FfprobeStream[];
  durationSeconds: number;
  videoStream: FfprobeStream | null;
  audioStream: FfprobeStream | null;
  subtitleStream: FfprobeStream | null;
  fps: number | null;
}

/** Runs `ffprobe` on a local media file and returns parsed stream/format metadata. */
export async function runFfprobe(filePath: string): Promise<FfprobeResult> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);

  const parsed = JSON.parse(stdout) as {
    format?: FfprobeFormat;
    streams?: FfprobeStream[];
  };
  const streams = parsed.streams ?? [];
  const format = parsed.format ?? {};
  const videoStream = streams.find((s) => s.codec_type === "video") ?? null;
  const audioStream = streams.find((s) => s.codec_type === "audio") ?? null;
  const subtitleStream = streams.find((s) => s.codec_type === "subtitle") ?? null;

  const durationRaw =
    format.duration ?? videoStream?.duration ?? audioStream?.duration ?? "0";
  const durationSeconds = Number(durationRaw);
  const fps = parseFrameRate(
    videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate,
  );

  return {
    format,
    streams,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    videoStream,
    audioStream,
    subtitleStream,
    fps,
  };
}

function parseFrameRate(rate?: string): number | null {
  if (!rate || rate === "0/0") return null;
  const parts = rate.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
    return null;
  }
  const val = Number(rate);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/** Checks magic bytes or `ffprobe` validity for a downloaded asset file. */
export async function verifyMediaFile(
  filePath: string,
  contentType: string,
  expectedSha256?: string,
): Promise<{ sizeBytes: number; sha256: string }> {
  const bytes = await readFile(filePath);
  if (bytes.byteLength === 0) {
    throw new Error(`Downloaded media file is empty: ${filePath}`);
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 && expectedSha256.toLowerCase() !== sha256.toLowerCase()) {
    throw new Error(
      `SHA-256 verification failed for ${filePath}: expected ${expectedSha256}, got ${sha256}`,
    );
  }

  const lowerType = contentType.toLowerCase();
  const ext = path.extname(filePath).toLowerCase();

  if (lowerType.includes("png") || ext === ".png") {
    if (bytes.byteLength < PNG_MAGIC.length || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error(`Invalid PNG header in downloaded asset: ${filePath}`);
    }
  } else if (lowerType.includes("jpeg") || lowerType.includes("jpg") || ext === ".jpg" || ext === ".jpeg") {
    if (bytes.byteLength < JPEG_MAGIC.length || !bytes.subarray(0, 3).equals(JPEG_MAGIC)) {
      throw new Error(`Invalid JPEG header in downloaded asset: ${filePath}`);
    }
  } else if (lowerType.includes("webp") || ext === ".webp") {
    const riff = bytes.subarray(0, 4).toString("ascii");
    const webp = bytes.subarray(8, 12).toString("ascii");
    if (riff !== "RIFF" || webp !== "WEBP") {
      throw new Error(`Invalid WebP header in downloaded asset: ${filePath}`);
    }
  } else if (
    lowerType.startsWith("video/") ||
    ext === ".mp4" ||
    ext === ".mov" ||
    ext === ".webm"
  ) {
    const probe = await runFfprobe(filePath).catch((err) => {
      throw new Error(
        `ffprobe failed to verify video asset ${filePath}: ${(err as Error).message}`,
      );
    });
    if (!probe.videoStream) {
      throw new Error(`Video asset ${filePath} contains no video stream`);
    }
  }

  return { sizeBytes: bytes.byteLength, sha256 };
}

function inferExtension(contentType: string, filename?: string, kind?: AssetKind): string {
  const fromName = filename ? path.extname(filename).toLowerCase() : "";
  if (fromName && /^\.[a-z0-9]+$/.test(fromName)) {
    return fromName;
  }
  const lower = contentType.toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("mp4")) return ".mp4";
  if (lower.includes("quicktime")) return ".mov";
  if (lower.includes("webm")) return ".webm";
  if (lower.includes("mpeg")) return ".mp3";
  if (lower.includes("wav")) return ".wav";
  return kind === "video" || kind === "export" ? ".mp4" : ".png";
}

export interface DownloadVerifyRegisterOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  projectId: string;
  assetId: string;
  sceneId: string | null;
  jobId: string | null;
  nodeType?: NodeType;
  remoteAsset?: GatewayAsset;
  candidate?: boolean;
}

export interface MaterializeNodeAssetOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  projectId: string;
  assetId: string;
  sceneId: string;
  nodeType: NodeType;
  jobId?: string | null;
  sourceFilePath?: string;
  remoteAsset?: GatewayAsset;
}

async function writeVerifiedMediaFile(options: {
  workspaceDir: string;
  relPath: string;
  ext: string;
  data: Buffer;
  contentType: string;
  expectedSha256?: string;
}): Promise<void> {
  const { workspaceDir, relPath, ext, data, contentType, expectedSha256 } = options;
  const finalAbs = resolveWorkspacePath(workspaceDir, relPath);
  const assetsRoot = resolveWorkspacePath(workspaceDir, "assets");
  const tmpAbs = path.join(assetsRoot, `.tmp-${randomUUID()}${ext}`);

  await mkdir(assetsRoot, { recursive: true });
  await mkdir(path.dirname(finalAbs), { recursive: true });

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmpAbs, "w", 0o644);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;

    await verifyMediaFile(tmpAbs, contentType, expectedSha256);
    await rename(tmpAbs, finalAbs);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpAbs).catch(() => undefined);
    throw err;
  }
}

/**
 * Materializes an already-uploaded/approved Gateway asset into the canonical
 * scene node path `assets/<sceneId>/<nodeType>.<ext>` using local bytes when
 * available (e.g., `refs/` or `--file`) or downloading from Gateway otherwise,
 * without overwriting an existing `kind: "reference"` or sibling scene entry.
 */
export async function materializeVerifiedNodeAsset(
  options: MaterializeNodeAssetOptions,
): Promise<{ manifest: ProjectManifest; relativePath: string }> {
  const { workspaceDir, client, projectId, assetId, sceneId, nodeType, jobId, sourceFilePath } = options;
  const existingManifest = await readManifest(workspaceDir);
  const existingAsset = existingManifest.assets[assetId];
  const canonicalPrefix = `assets/${sceneId}/${nodeType}.`;

  if (existingAsset?.verified && existingAsset.relativePath.startsWith(canonicalPrefix)) {
    try {
      const existingAbs = resolveWorkspacePath(workspaceDir, existingAsset.relativePath);
      await verifyMediaFile(existingAbs, existingAsset.contentType, existingAsset.sha256);
      return { manifest: existingManifest, relativePath: existingAsset.relativePath };
    } catch {
      // Missing or corrupted canonical file — re-materialize below.
    }
  }

  let data: Buffer | null = null;
  let contentType = existingAsset?.contentType ?? options.remoteAsset?.content_type ?? "";
  let filename = options.remoteAsset?.filename;
  let kind: AssetKind = existingAsset?.kind ?? options.remoteAsset?.kind ?? (nodeType === "video" ? "video" : "image");
  let expectedSha256 = options.remoteAsset?.sha256 || existingAsset?.sha256 || undefined;

  if (sourceFilePath) {
    try {
      const bytes = await readFile(sourceFilePath);
      const extFromSource = path.extname(sourceFilePath).toLowerCase();
      if (!contentType) {
        contentType =
          extFromSource === ".jpg" || extFromSource === ".jpeg"
            ? "image/jpeg"
            : extFromSource === ".webp"
              ? "image/webp"
              : extFromSource === ".mp4"
                ? "video/mp4"
                : "image/png";
      }
      filename = filename ?? path.basename(sourceFilePath);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (!expectedSha256 || digest === expectedSha256) {
        data = bytes;
        expectedSha256 = expectedSha256 ?? digest;
      }
    } catch {
      data = null;
    }
  }

  if (!data && existingAsset?.verified) {
    try {
      const existingAbs = resolveWorkspacePath(workspaceDir, existingAsset.relativePath);
      const checked = await verifyMediaFile(existingAbs, existingAsset.contentType, existingAsset.sha256);
      data = await readFile(existingAbs);
      expectedSha256 = expectedSha256 ?? checked.sha256;
      filename = filename ?? path.basename(existingAsset.relativePath);
    } catch {
      data = null;
    }
  }

  let assetMeta = options.remoteAsset;
  if (!data) {
    assetMeta = assetMeta ?? (await withTransientRetry(() => client.getAsset(projectId, assetId)));
    const downloaded = await withTransientRetry(() => client.downloadAssetContent(projectId, assetId));
    data = downloaded.data;
    contentType =
      downloaded.contentType && downloaded.contentType !== "application/octet-stream"
        ? downloaded.contentType
        : assetMeta.content_type || downloaded.contentType;
    filename = downloaded.filename ?? assetMeta.filename;
    kind = existingAsset?.kind ?? assetMeta.kind;
    expectedSha256 = downloaded.sha256 || assetMeta.sha256 || expectedSha256;
  } else if (!contentType) {
    assetMeta = assetMeta ?? (await withTransientRetry(() => client.getAsset(projectId, assetId)));
    contentType = assetMeta.content_type;
    filename = filename ?? assetMeta.filename;
    kind = existingAsset?.kind ?? assetMeta.kind;
  }

  const ext = inferExtension(contentType, filename, kind);
  const relPath = `assets/${sceneId}/${nodeType}${ext}`;

  await writeVerifiedMediaFile({
    workspaceDir,
    relPath,
    ext,
    data,
    contentType,
    expectedSha256,
  });

  const shouldPreserveExistingEntry = Boolean(
    existingAsset?.verified &&
      (existingAsset.kind === "reference" ||
        (existingAsset.sceneId && existingAsset.sceneId !== sceneId)),
  );
  if (shouldPreserveExistingEntry) {
    return { manifest: existingManifest, relativePath: relPath };
  }

  const manifest = await registerVerifiedAsset(workspaceDir, {
    assetId,
    projectId,
    sceneId,
    jobId: jobId ?? existingAsset?.jobId ?? null,
    kind,
    nodeType,
    relativePath: relPath,
    contentType,
    expectedSha256,
    downloadedAt: new Date().toISOString(),
  });
  return { manifest, relativePath: relPath };
}

/**
 * Downloads an asset into `assets/.tmp-<uuid>` inside the workspace, verifies
 * non-empty size, SHA-256, and media format, atomically renames to
 * `assets/<sceneId>/<nodeType>.<ext>`, and only then registers it in `project.json`.
 */
export async function downloadVerifyAndRegisterAsset(
  options: DownloadVerifyRegisterOptions,
): Promise<{ manifest: ProjectManifest; relativePath: string }> {
  const { workspaceDir, client, projectId, assetId, sceneId, jobId, nodeType } = options;

  const existingManifest = await readManifest(workspaceDir);
  const existingAsset = existingManifest.assets[assetId];
  if (existingAsset?.verified) {
    try {
      const existingAbs = resolveWorkspacePath(workspaceDir, existingAsset.relativePath);
      await verifyMediaFile(existingAbs, existingAsset.contentType, existingAsset.sha256);
      return { manifest: existingManifest, relativePath: existingAsset.relativePath };
    } catch {
      // Missing or corrupted locally — re-download and verify below.
    }
  }

  const assetMeta =
    options.remoteAsset ??
    (await withTransientRetry(() => client.getAsset(projectId, assetId)));
  const downloaded = await withTransientRetry(() =>
    client.downloadAssetContent(projectId, assetId),
  );

  const contentType =
    downloaded.contentType && downloaded.contentType !== "application/octet-stream"
      ? downloaded.contentType
      : assetMeta.content_type || downloaded.contentType;
  const ext = inferExtension(
    contentType,
    downloaded.filename ?? assetMeta.filename,
    assetMeta.kind,
  );
  const relPath =
    sceneId && nodeType && options.candidate
      ? `assets/${sceneId}/candidates/${nodeType}-${assetId}${ext}`
      : sceneId && nodeType
      ? `assets/${sceneId}/${nodeType}${ext}`
      : sceneId
        ? `assets/${sceneId}/${assetId}${ext}`
        : `assets/${assetId}${ext}`;

  const expectedSha256 = downloaded.sha256 || assetMeta.sha256 || undefined;
  await writeVerifiedMediaFile({
    workspaceDir,
    relPath,
    ext,
    data: downloaded.data,
    contentType,
    expectedSha256,
  });

  const manifest = await registerVerifiedAsset(workspaceDir, {
    assetId,
    projectId,
    sceneId,
    jobId,
    kind: assetMeta.kind,
    nodeType: options.candidate ? undefined : nodeType,
    candidate: options.candidate,
    relativePath: relPath,
    contentType,
    expectedSha256,
    downloadedAt: new Date().toISOString(),
  });

  return { manifest, relativePath: relPath };
}

const IMAGE_UPLOAD_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

export interface UploadDeduplicatedImageOptions {
  workspaceDir: string;
  client: DeskGatewayClient;
  projectId: string;
  filePath: string;
  kind?: "reference" | "image";
  verifyMedia?: boolean;
  registerRelPath?: string;
  sourceLabel?: string;
  remoteAssetsCache?: GatewayAsset[];
  uploadedBySha?: Map<string, GatewayAsset>;
}

/**
 * Verifies a local raster image, deduplicates against local/remote project assets
 * by SHA-256, and uploads it to Gateway when not yet present.
 */
export async function uploadDeduplicatedProjectImage(
  options: UploadDeduplicatedImageOptions,
): Promise<{ asset: GatewayAsset; sha256: string; deduplicated: boolean }> {
  const {
    workspaceDir,
    client,
    projectId,
    filePath,
    kind = "image",
    verifyMedia = true,
    registerRelPath,
    sourceLabel,
    uploadedBySha,
  } = options;
  const absPath = path.isAbsolute(filePath)
    ? filePath
    : resolveWorkspacePath(workspaceDir, filePath);
  const ext = path.extname(absPath).toLowerCase();
  const contentType = IMAGE_UPLOAD_MIME_BY_EXT[ext];
  if (!contentType) {
    throw new CliError(
      "invalid_frame_asset",
      `Unsupported image format '${ext || "(none)"}' for ${filePath}; expected a raster image.`,
    );
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(absPath);
  } catch (err) {
    throw new CliError(
      "file_not_found",
      `Image file could not be read: ${absPath}`,
      undefined,
    );
  }

  if (bytes.byteLength === 0) {
    throw new CliError("invalid_frame_asset", `Image file is empty: ${absPath}`);
  }
  const sha256 = verifyMedia
    ? (await verifyMediaFile(absPath, contentType)).sha256
    : createHash("sha256").update(bytes).digest("hex");
  const filename = path.basename(absPath);

  const cachedBySha = uploadedBySha?.get(sha256);
  if (cachedBySha) {
    if (registerRelPath) {
      await registerVerifiedAsset(workspaceDir, {
        assetId: cachedBySha.id,
        projectId,
        sceneId: null,
        jobId: null,
        kind: "reference",
        relativePath: registerRelPath,
        contentType: cachedBySha.content_type,
        expectedSha256: cachedBySha.sha256,
        uploadedAt: cachedBySha.created_at,
      });
    }
    return { asset: cachedBySha, sha256, deduplicated: true };
  }

  const manifest = await readManifest(workspaceDir);
  const existingLocal = registerRelPath
    ? Object.values(manifest.assets).find(
        (a) =>
          a.projectId === projectId &&
          a.kind === "reference" &&
          a.sha256 === sha256 &&
          a.verified,
      )
    : undefined;
  if (existingLocal) {
    const remoteMatch = options.remoteAssetsCache?.find((a) => a.id === existingLocal.assetId);
    if (remoteMatch) {
      uploadedBySha?.set(sha256, remoteMatch);
      return { asset: remoteMatch, sha256, deduplicated: true };
    }
    const localAsAsset: GatewayAsset = {
      id: existingLocal.assetId,
      project_id: projectId,
      scene_id: existingLocal.sceneId,
      job_id: existingLocal.jobId,
      kind: existingLocal.kind,
      filename,
      content_type: existingLocal.contentType,
      size_bytes: bytes.byteLength,
      sha256,
      is_export: false,
      content_url: "",
      created_at: existingLocal.uploadedAt ?? existingLocal.downloadedAt ?? new Date().toISOString(),
    };
    uploadedBySha?.set(sha256, localAsAsset);
    return { asset: localAsAsset, sha256, deduplicated: true };
  }

  const remoteAssets =
    options.remoteAssetsCache ??
    (await listAllAssets(client, projectId));
  const existingRemote = remoteAssets.find(
    (a) =>
      a.sha256 === sha256 &&
      a.kind !== "export" &&
      a.content_type.startsWith("image/"),
  );
  if (existingRemote) {
    uploadedBySha?.set(sha256, existingRemote);
    if (registerRelPath) {
      await registerVerifiedAsset(workspaceDir, {
        assetId: existingRemote.id,
        projectId,
        sceneId: null,
        jobId: null,
        kind: "reference",
        relativePath: registerRelPath,
        contentType: existingRemote.content_type,
        expectedSha256: existingRemote.sha256,
        uploadedAt: existingRemote.created_at,
      });
    }
    return { asset: existingRemote, sha256, deduplicated: true };
  }

  const uploadPayload = {
    kind,
    filename,
    content_type: contentType,
    sha256,
    content_base64: bytes.toString("base64"),
    metadata: { source_path: sourceLabel ?? registerRelPath ?? filename },
  };
  const scope = kind === "reference" ? `ref-${projectId}` : `img-${projectId}`;
  const idempotencyKey = deterministicIdempotencyKey(scope, {
    filename,
    sha256,
  });

  const { intent } = await recordIntent(workspaceDir, {
    kind: "upload_asset",
    idempotencyKey,
    payload: { filename, sha256, kind },
  });

  try {
    const uploaded = await withTransientRetry(() =>
      client.uploadAsset(projectId, uploadPayload, idempotencyKey),
    );
    await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
      resolvedId: uploaded.id,
    });
    uploadedBySha?.set(sha256, uploaded);
    options.remoteAssetsCache?.push(uploaded);
    if (registerRelPath) {
      await registerVerifiedAsset(workspaceDir, {
        assetId: uploaded.id,
        projectId,
        sceneId: null,
        jobId: null,
        kind,
        relativePath: registerRelPath,
        contentType: uploaded.content_type,
        expectedSha256: uploaded.sha256,
        uploadedAt: uploaded.created_at,
      });
    }
    return { asset: uploaded, sha256, deduplicated: false };
  } catch (err) {
    await updateIntentStatus(
      workspaceDir,
      intent.intentId,
      intentStatusForError(err),
      { error: (err as Error).message },
    );
    throw err;
  }
}
