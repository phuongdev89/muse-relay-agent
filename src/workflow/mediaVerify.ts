import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DeskGatewayClient } from "../client/types.js";
import {
  readManifest,
  registerVerifiedAsset,
  resolveWorkspacePath,
} from "../manifest.js";
import type {
  AssetKind,
  GatewayAsset,
  NodeType,
  ProjectManifest,
} from "../types.js";
import { withTransientRetry } from "./payloads.js";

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

  const finalAbs = resolveWorkspacePath(workspaceDir, relPath);
  const assetsRoot = resolveWorkspacePath(workspaceDir, "assets");
  const tmpAbs = path.join(assetsRoot, `.tmp-${randomUUID()}${ext}`);

  await mkdir(assetsRoot, { recursive: true });
  await mkdir(path.dirname(finalAbs), { recursive: true });

  const expectedSha256 = downloaded.sha256 || assetMeta.sha256 || undefined;

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmpAbs, "w", 0o644);
    await handle.writeFile(downloaded.data);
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
