import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Minimal valid 1x1 dark-slate PNG fallback if FFmpeg is disabled/unavailable. */
const FALLBACK_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** Minimal valid MP4 ftyp+moov header fallback when binary fallback mode is explicitly selected. */
const FALLBACK_MP4_BYTES = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0",
  "base64",
);

export interface SynthesizePngOptions {
  width?: number;
  height?: number;
  color?: string;
  useFfmpeg?: boolean;
}

export interface SynthesizeMp4Options {
  durationSeconds: number;
  width?: number;
  height?: number;
  color?: string;
  useFfmpeg?: boolean;
}

/**
 * Generates a valid PNG image buffer via `ffmpeg`, falling back to a minimal
 * valid 1x1 PNG if `useFfmpeg === false` or `ffmpeg` is unavailable.
 */
export async function synthesizeMockPng(
  options: SynthesizePngOptions = {},
): Promise<Buffer> {
  if (options.useFfmpeg === false) {
    return FALLBACK_PNG_BYTES;
  }

  const width = options.width ?? 320;
  const height = options.height ?? 180;
  const color = options.color ?? "#1e293b";

  try {
    const { stdout } = await execFileAsync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color}:s=${width}x${height}:d=0.04`,
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 10 * 1024 * 1024 },
    );
    return stdout.byteLength > 0 ? stdout : FALLBACK_PNG_BYTES;
  } catch {
    return FALLBACK_PNG_BYTES;
  }
}

/**
 * Generates a valid H.264 + AAC MP4 video buffer of `durationSeconds` via `ffmpeg`,
 * or a minimal binary fallback when `useFfmpeg === false`.
 */
export async function synthesizeMockMp4(
  options: SynthesizeMp4Options,
): Promise<Buffer> {
  if (options.useFfmpeg === false) {
    return FALLBACK_MP4_BYTES;
  }

  const duration = Math.max(0.5, options.durationSeconds);
  const width = options.width ?? 320;
  const height = options.height ?? 180;
  const color = options.color ?? "#1e293b";
  const tmpFile = path.join(os.tmpdir(), `desk-mock-${randomUUID()}.mp4`);

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color}:s=${width}x${height}:d=${duration}`,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=stereo",
        "-t",
        String(duration),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        "-movflags",
        "+faststart",
        tmpFile,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return await readFile(tmpFile);
  } catch {
    return FALLBACK_MP4_BYTES;
  } finally {
    await unlink(tmpFile).catch(() => undefined);
  }
}

/** Returns deterministic distinct colors per scene ID so mock clips are visually distinct. */
export function pickMockSceneColor(sceneId: string): string {
  const palette = ["#1e293b", "#0f3460", "#2b2d42", "#1b4332", "#3d2645"];
  let hash = 0;
  for (let i = 0; i < sceneId.length; i++) {
    hash = (hash * 31 + sceneId.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length] ?? "#1e293b";
}
