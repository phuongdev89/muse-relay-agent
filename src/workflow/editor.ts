import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DeskGatewayClient } from "../client/types.js";
import { atomicWriteFile, atomicWriteJson } from "../fsAtomic.js";
import {
  createIdempotencyKey,
  readManifest,
  recordIntent,
  registerExport,
  resolveWorkspacePath,
  updateIntentStatus,
} from "../manifest.js";
import type { ProjectManifest } from "../types.js";
import { type FfprobeResult, runFfprobe } from "./mediaVerify.js";
import { intentStatusForError, withTransientRetry } from "./payloads.js";

const execFileAsync = promisify(execFile);

const AUDIO_EXTS = new Set([".wav", ".mp3", ".aac", ".m4a", ".ogg", ".flac"]);

export type ExportTransition = "none" | "fade" | "dissolve" | "wipeleft";

export interface ExportProjectOptions {
  workspaceDir: string;
  client?: DeskGatewayClient;
  fps?: number;
  skipUpload?: boolean;
  transition?: ExportTransition;
  transitionDurationSeconds?: number;
  trimStartSeconds?: number;
  sceneTrims?: Record<string, number>;
  scenePlaybackRates?: Record<string, number>;
}

export interface QaReport {
  passed: boolean;
  generatedAt: string;
  targetDurationSeconds: number;
  actualDurationSeconds: number;
  durationDeltaSeconds: number;
  frameToleranceSeconds: number;
  fps: number;
  resolution: { width: number; height: number };
  sceneOrderCheck: {
    passed: boolean;
    expectedCount: number;
    actualCount: number;
    scenes: Array<{
      id: string;
      index: number;
      role: string;
      durationSeconds: number;
      videoPath: string;
    }>;
  };
  characterContinuityCheck: {
    passed: boolean;
    hasCharacterSheet: boolean;
    referenceAssetCount: number;
    scenesWithContinuityNotes: number;
    summary: string;
  };
  audioSubtitleCheck: {
    passed: boolean;
    audioFiles: string[];
    subtitleFile: string;
    hasAudioStream: boolean;
    hasSubtitleStream: boolean;
  };
  ffprobe: {
    videoCodec: string | null;
    audioCodec: string | null;
    subtitleCodec: string | null;
    width: number;
    height: number;
    durationSeconds: number;
    fps: number | null;
  };
}

export interface ExportProjectResult {
  localPath: string;
  absolutePath: string;
  reviewPath: string;
  qaReportPath: string;
  timelinePath: string;
  concatPath: string;
  subtitlePath: string;
  assetId: string | null;
  webUrl: string | null;
  ffprobe: FfprobeResult;
  qaReport: QaReport;
  manifest: ProjectManifest;
}

/** Maps a brief aspect ratio string to even pixel dimensions suitable for H.264. */
export function resolveTargetResolution(aspectRatio: string): {
  width: number;
  height: number;
} {
  switch (aspectRatio.trim()) {
    case "9:16":
      return { width: 720, height: 1280 };
    case "1:1":
      return { width: 720, height: 720 };
    case "4:5":
      return { width: 720, height: 900 };
    case "3:4":
      return { width: 720, height: 960 };
    case "16:9":
    default:
      return { width: 1280, height: 720 };
  }
}

/**
 * Assembles scene clips in exact order using FFmpeg, synthesizes fallback
 * audio/subtitles in `audio/` if missing, verifies output with `ffprobe`
 * (video stream + target duration within ±1 frame), writes `exports/qa-report.json`,
 * uploads `exports/final.mp4`, and registers the export in `project.json`.
 */
export async function exportProject(
  options: ExportProjectOptions,
): Promise<ExportProjectResult> {
  const { workspaceDir } = options;
  const fps = Math.max(1, Math.round(options.fps ?? 24));
  const transition: ExportTransition = options.transition ?? "none";
  const transitionDurationSeconds =
    transition === "none" ? 0 : Math.max(0, options.transitionDurationSeconds ?? 0.4);
  const defaultTrimStartSeconds = Math.max(0, options.trimStartSeconds ?? 0);
  let manifest = await readManifest(workspaceDir);

  if (manifest.scenes.length === 0) {
    throw new Error("Cannot export: workspace has no planned scenes.");
  }

  const orderedScenes = [...manifest.scenes].sort((a, b) => a.index - b.index);
  for (const scene of orderedScenes) {
    if (!scene.videoPath) {
      throw new Error(
        `Cannot export: scene '${scene.id}' has no verified videoPath. Run \`resume\` first.`,
      );
    }
    const absClip = resolveWorkspacePath(workspaceDir, scene.videoPath);
    const clipProbe = await runFfprobe(absClip);
    if (!clipProbe.videoStream) {
      throw new Error(
        `Scene '${scene.id}' video clip '${scene.videoPath}' has no valid video stream.`,
      );
    }
  }

  const targetDuration = manifest.brief.targetDurationSeconds;
  const { width, height } = resolveTargetResolution(manifest.brief.aspectRatio);

  const timelineRel = "edit/timeline.json";
  const concatRel = "edit/concat.txt";
  const reviewRel = "edit/review.mp4";
  const finalRel = "exports/final.mp4";
  const qaReportRel = "exports/qa-report.json";

  // 1. Ensure `audio/` tracks and `.srt` subtitles exist
  const { audioFilesRel, subtitleRel } = await ensureAudioAndSubtitles(
    workspaceDir,
    manifest,
    orderedScenes,
    targetDuration,
  );

  // 2. Normalize each scene clip to consistent resolution/fps/yuv420p and build concat.txt
  const editDir = resolveWorkspacePath(workspaceDir, "edit");
  await mkdir(editDir, { recursive: true });

  const timelineEntries: Array<{
    sceneId: string;
    index: number;
    name: string;
    role: string;
    startSeconds: number;
    endSeconds: number;
    durationSeconds: number;
    sourceVideoPath: string;
    normalizedPath: string;
  }> = [];

  const concatLines: string[] = [];
  const normalizedAbsPaths: string[] = [];
  const useTransition =
    transition !== "none" &&
    transitionDurationSeconds > 0 &&
    orderedScenes.length > 1;
  let cursor = 0;
  for (let i = 0; i < orderedScenes.length; i += 1) {
    const scene = orderedScenes[i]!;
    const srcAbs = resolveWorkspacePath(workspaceDir, scene.videoPath!);
    const normRel = `edit/norm-${scene.id}.mp4`;
    const normAbs = resolveWorkspacePath(workspaceDir, normRel);
    const hasNextTransition = useTransition && i < orderedScenes.length - 1;
    const clipDurationSeconds =
      scene.durationSeconds + (hasNextTransition ? transitionDurationSeconds : 0);

    const trimStartSeconds =
      options.sceneTrims?.[scene.id] ??
      (scene as unknown as { trim_start_seconds?: number }).trim_start_seconds ??
      defaultTrimStartSeconds;
    const playbackRate =
      options.scenePlaybackRates?.[scene.id] ??
      (scene as unknown as { playback_rate?: number }).playback_rate ??
      1;

    await normalizeSceneClip({
      inputPath: srcAbs,
      outputPath: normAbs,
      width,
      height,
      fps,
      durationSeconds: clipDurationSeconds,
      padDurationSeconds: hasNextTransition ? transitionDurationSeconds : 0,
      trimStartSeconds,
      playbackRate,
    });
    normalizedAbsPaths.push(normAbs);

    const startSeconds = cursor;
    const endSeconds = cursor + scene.durationSeconds;
    cursor = endSeconds;

    timelineEntries.push({
      sceneId: scene.id,
      index: scene.index,
      name: scene.name,
      role: scene.role,
      startSeconds,
      endSeconds,
      durationSeconds: scene.durationSeconds,
      sourceVideoPath: scene.videoPath!,
      normalizedPath: normRel,
    });

    const escaped = normAbs.replace(/'/g, "'\\''");
    concatLines.push(`file '${escaped}'`);
  }

  await atomicWriteJson(resolveWorkspacePath(workspaceDir, timelineRel), {
    title: manifest.brief.title,
    topic: manifest.brief.topic,
    targetDurationSeconds: targetDuration,
    fps,
    resolution: { width, height },
    audioFiles: audioFilesRel,
    subtitleFile: subtitleRel,
    scenes: timelineEntries,
    generatedAt: new Date().toISOString(),
  });
  await atomicWriteFile(
    resolveWorkspacePath(workspaceDir, concatRel),
    `${concatLines.join("\n")}\n`,
  );

  // 3. Assemble video + mixed audio + subtitles into edit/review.mp4, then exports/final.mp4
  const reviewAbs = resolveWorkspacePath(workspaceDir, reviewRel);
  const exportsDir = resolveWorkspacePath(workspaceDir, "exports");
  await mkdir(exportsDir, { recursive: true });
  const finalAbs = resolveWorkspacePath(workspaceDir, finalRel);
  const tmpFinalAbs = path.join(exportsDir, `.tmp-final-${randomUUID()}.mp4`);

  const audioAbsPaths = audioFilesRel.map((r) =>
    resolveWorkspacePath(workspaceDir, r),
  );
  const subtitleAbs = resolveWorkspacePath(workspaceDir, subtitleRel);

  await assembleTimeline({
    concatPath: resolveWorkspacePath(workspaceDir, concatRel),
    normalizedPaths: normalizedAbsPaths,
    sceneDurations: orderedScenes.map((s) => s.durationSeconds),
    transition,
    transitionDurationSeconds,
    audioPaths: audioAbsPaths,
    subtitlePath: subtitleAbs,
    outputPath: reviewAbs,
    targetDurationSeconds: targetDuration,
    fps,
  });

  let ffprobe: Awaited<ReturnType<typeof runFfprobe>>;
  const frameTolerance = 1 / fps;
  let durationDelta = 0;

  try {
    await copyFile(reviewAbs, tmpFinalAbs);

    // Strictly verify staged export via ffprobe BEFORE promoting to exports/final.mp4
    ffprobe = await runFfprobe(tmpFinalAbs);
    durationDelta = Math.abs(ffprobe.durationSeconds - targetDuration);

    if (!ffprobe.videoStream) {
      throw new Error(
        `Export verification failed: ${finalRel} contains no video stream.`,
      );
    }
    const videoStreamDuration = Number(ffprobe.videoStream.duration);
    const videoDelta = Number.isFinite(videoStreamDuration)
      ? Math.abs(videoStreamDuration - targetDuration)
      : 0;
    if (durationDelta > frameTolerance || videoDelta > frameTolerance) {
      throw new Error(
        `Export verification failed: expected ${targetDuration}s ±${frameTolerance.toFixed(4)}s (1 frame @ ${fps}fps), got container=${ffprobe.durationSeconds.toFixed(4)}s video=${Number.isFinite(videoStreamDuration) ? videoStreamDuration.toFixed(4) : "n/a"}s.`,
      );
    }

    await rename(tmpFinalAbs, finalAbs);
  } catch (err) {
    await unlink(tmpFinalAbs).catch(() => undefined);
    throw err;
  }

  // 5. Build and write exports/qa-report.json
  const hasCharacterSheet = await fileExists(
    resolveWorkspacePath(workspaceDir, "storyboard/characters.md"),
  );
  const referenceAssetCount = Object.values(manifest.assets).filter(
    (a) => a.kind === "reference" && a.verified,
  ).length;
  const scenesWithContinuityNotes = orderedScenes.filter(
    (s) => Boolean(s.scaleAnchorDesc || s.stateChange),
  ).length;

  const sceneOrderPassed =
    orderedScenes.length === manifest.scenes.length &&
    orderedScenes.every((s, idx) => s.index === idx && Boolean(s.videoPath));

  const qaPassed =
    Boolean(ffprobe.videoStream) &&
    durationDelta <= frameTolerance &&
    sceneOrderPassed &&
    Boolean(ffprobe.audioStream);

  const qaReport: QaReport = {
    passed: qaPassed,
    generatedAt: new Date().toISOString(),
    targetDurationSeconds: targetDuration,
    actualDurationSeconds: ffprobe.durationSeconds,
    durationDeltaSeconds: Number(durationDelta.toFixed(6)),
    frameToleranceSeconds: Number(frameTolerance.toFixed(6)),
    fps,
    resolution: {
      width: ffprobe.videoStream.width ?? width,
      height: ffprobe.videoStream.height ?? height,
    },
    sceneOrderCheck: {
      passed: sceneOrderPassed,
      expectedCount: manifest.scenes.length,
      actualCount: orderedScenes.length,
      scenes: orderedScenes.map((s) => ({
        id: s.id,
        index: s.index,
        role: s.role,
        durationSeconds: s.durationSeconds,
        videoPath: s.videoPath!,
      })),
    },
    characterContinuityCheck: {
      passed: hasCharacterSheet || scenesWithContinuityNotes > 0 || referenceAssetCount > 0,
      hasCharacterSheet,
      referenceAssetCount,
      scenesWithContinuityNotes,
      summary: `${orderedScenes.length} scenes ordered sequentially; ${referenceAssetCount} reference asset(s); ${scenesWithContinuityNotes}/${orderedScenes.length} scenes carry continuity anchors.`,
    },
    audioSubtitleCheck: {
      passed: Boolean(ffprobe.audioStream) && Boolean(ffprobe.subtitleStream),
      audioFiles: audioFilesRel,
      subtitleFile: subtitleRel,
      hasAudioStream: Boolean(ffprobe.audioStream),
      hasSubtitleStream: Boolean(ffprobe.subtitleStream),
    },
    ffprobe: {
      videoCodec: ffprobe.videoStream.codec_name ?? null,
      audioCodec: ffprobe.audioStream?.codec_name ?? null,
      subtitleCodec: ffprobe.subtitleStream?.codec_name ?? null,
      width: ffprobe.videoStream.width ?? width,
      height: ffprobe.videoStream.height ?? height,
      durationSeconds: ffprobe.durationSeconds,
      fps: ffprobe.fps,
    },
  };

  await atomicWriteJson(resolveWorkspacePath(workspaceDir, qaReportRel), qaReport);

  // 6. Upload final export and register in project.json
  let uploadedAssetId: string | null = null;
  if (!options.skipUpload && options.client && manifest.projectId) {
    const finalBytes = await readFile(finalAbs);
    const sha256 = createHash("sha256").update(finalBytes).digest("hex");
    const uploadKey = createIdempotencyKey(`export-${manifest.projectId}`);
    const uploadPayload = {
      kind: "export" as const,
      is_export: true,
      filename: "final.mp4",
      content_type: "video/mp4",
      sha256,
      content_base64: finalBytes.toString("base64"),
      metadata: {
        duration_seconds: ffprobe.durationSeconds,
        fps,
        width: qaReport.ffprobe.width,
        height: qaReport.ffprobe.height,
        qa_passed: qaReport.passed,
      },
    };

    const { intent } = await recordIntent(workspaceDir, {
      kind: "upload_asset",
      idempotencyKey: uploadKey,
      payload: { filename: "final.mp4", sha256, kind: "export", is_export: true },
    });

    try {
      const uploaded = await withTransientRetry(() =>
        options.client!.uploadAsset(manifest.projectId!, uploadPayload, uploadKey),
      );
      uploadedAssetId = uploaded.id;
      await updateIntentStatus(workspaceDir, intent.intentId, "committed", {
        resolvedId: uploaded.id,
      });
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

  manifest = await registerExport(workspaceDir, {
    exportId: `exp_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    assetId: uploadedAssetId,
    relativePath: finalRel,
    durationSeconds: ffprobe.durationSeconds,
    videoCodec: ffprobe.videoStream.codec_name ?? "h264",
    audioCodec: ffprobe.audioStream?.codec_name ?? null,
    width: ffprobe.videoStream.width ?? width,
    height: ffprobe.videoStream.height ?? height,
    createdAt: new Date().toISOString(),
  });

  return {
    localPath: finalRel,
    absolutePath: finalAbs,
    reviewPath: reviewRel,
    qaReportPath: qaReportRel,
    timelinePath: timelineRel,
    concatPath: concatRel,
    subtitlePath: subtitleRel,
    assetId: uploadedAssetId,
    webUrl: manifest.webUrl,
    ffprobe,
    qaReport,
    manifest,
  };
}

async function ensureAudioAndSubtitles(
  workspaceDir: string,
  manifest: ProjectManifest,
  scenes: ProjectManifest["scenes"],
  targetDurationSeconds: number,
): Promise<{ audioFilesRel: string[]; subtitleRel: string }> {
  const audioDir = resolveWorkspacePath(workspaceDir, "audio");
  await mkdir(audioDir, { recursive: true });
  const entries = await readdir(audioDir, { withFileTypes: true });

  const existingAudio: string[] = [];
  let existingSrt: string | null = null;

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (AUDIO_EXTS.has(ext)) {
      existingAudio.push(`audio/${entry.name}`);
    } else if (ext === ".srt" && !existingSrt) {
      existingSrt = `audio/${entry.name}`;
    }
  }

  let subtitleRel = existingSrt ?? "audio/subtitles.srt";
  if (!existingSrt) {
    const srtContent = buildSrtSubtitles(manifest, scenes, targetDurationSeconds);
    await atomicWriteFile(
      resolveWorkspacePath(workspaceDir, subtitleRel),
      srtContent,
    );
  }

  if (existingAudio.length === 0) {
    const ambientRel = "audio/ambient.wav";
    const ambientAbs = resolveWorkspacePath(workspaceDir, ambientRel);
    const fadeOutStart = Math.max(0, targetDurationSeconds - 1);
    await execFileAsync("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=220:sample_rate=44100:duration=${targetDurationSeconds}`,
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=stereo",
      "-filter_complex",
      `[0:a]volume=0.025,afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=0.5[pad];[1:a][pad]amix=inputs=2:duration=shortest[out]`,
      "-map",
      "[out]",
      "-t",
      String(targetDurationSeconds),
      "-c:a",
      "pcm_s16le",
      ambientAbs,
    ]);
    existingAudio.push(ambientRel);
  }

  return { audioFilesRel: existingAudio, subtitleRel };
}

function buildSrtSubtitles(
  manifest: ProjectManifest,
  scenes: ProjectManifest["scenes"],
  targetDurationSeconds: number,
): string {
  const blocks: string[] = [];
  let cursor = 0;

  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i]!;
    const start = Math.min(cursor, targetDurationSeconds);
    const end = Math.min(cursor + scene.durationSeconds, targetDurationSeconds);
    cursor += scene.durationSeconds;
    if (end <= start) continue;

    const line = `${scene.name}: ${manifest.brief.topic}`;
    blocks.push(
      `${i + 1}`,
      `${formatSrtTime(start)} --> ${formatSrtTime(end)}`,
      line,
      "",
    );
  }

  return blocks.join("\n");
}

function formatSrtTime(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${String(hrs).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

async function normalizeSceneClip(params: {
  inputPath: string;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  padDurationSeconds?: number;
  trimStartSeconds?: number;
  playbackRate?: number;
}): Promise<void> {
  const {
    inputPath,
    outputPath,
    width,
    height,
    fps,
    durationSeconds,
    padDurationSeconds = 0,
    trimStartSeconds = 0,
    playbackRate = 1,
  } = params;
  if (!Number.isFinite(playbackRate) || playbackRate <= 0) {
    throw new Error(`Invalid playbackRate '${playbackRate}'. Expected a positive finite number.`);
  }
  const probe = await runFfprobe(inputPath);
  const hasAudio = Boolean(probe.audioStream);
  const ptsPrefix =
    playbackRate !== 1 ? `setpts=PTS/${playbackRate},` : "";
  const tpadSuffix =
    padDurationSeconds > 0
      ? `,tpad=stop_mode=clone:stop_duration=${padDurationSeconds}`
      : "";
  const vf = `${ptsPrefix}scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}${tpadSuffix},format=yuv420p`;

  const audioFilters: string[] = [];
  if (hasAudio && playbackRate !== 1) {
    // Chain atempo filters to support any positive rate (each atempo must be in [0.5, 2.0])
    let remaining = playbackRate;
    while (remaining > 2.0) {
      audioFilters.push("atempo=2.0");
      remaining /= 2.0;
    }
    while (remaining < 0.5) {
      audioFilters.push("atempo=0.5");
      remaining /= 0.5;
    }
    audioFilters.push(`atempo=${remaining}`);
  }
  if (hasAudio && padDurationSeconds > 0) {
    audioFilters.push("apad", `atrim=0:${durationSeconds}`);
  }

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  if (trimStartSeconds > 0) {
    args.push("-ss", String(trimStartSeconds));
  }
  args.push("-i", inputPath);
  if (!hasAudio) {
    args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
  }
  args.push(
    "-t",
    String(durationSeconds),
    "-vf",
    vf,
    ...(audioFilters.length > 0 ? ["-af", audioFilters.join(",")] : []),
    "-map",
    "0:v:0",
    "-map",
    hasAudio ? "0:a:0" : "1:a:0",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    "-c:a",
    "aac",
    "-ar",
    "44100",
    "-ac",
    "2",
    outputPath,
  );

  await execFileAsync("ffmpeg", args);
}

async function assembleTimeline(params: {
  concatPath: string;
  normalizedPaths: string[];
  sceneDurations: number[];
  transition: ExportTransition;
  transitionDurationSeconds: number;
  audioPaths: string[];
  subtitlePath: string;
  outputPath: string;
  targetDurationSeconds: number;
  fps: number;
}): Promise<void> {
  const {
    concatPath,
    normalizedPaths,
    sceneDurations,
    transition,
    transitionDurationSeconds,
    audioPaths,
    subtitlePath,
    outputPath,
    targetDurationSeconds,
    fps,
  } = params;

  const useXfade =
    transition !== "none" &&
    transitionDurationSeconds > 0 &&
    normalizedPaths.length > 1;

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];

  if (useXfade) {
    for (const clipPath of normalizedPaths) {
      args.push("-i", clipPath);
    }
  } else {
    args.push("-f", "concat", "-safe", "0", "-i", concatPath);
  }

  const audioStartIndex = useXfade ? normalizedPaths.length : 1;
  for (const audioPath of audioPaths) {
    args.push("-i", audioPath);
  }
  const subtitleInputIndex = audioStartIndex + audioPaths.length;
  args.push("-i", subtitlePath);

  const filterParts: string[] = [];
  let videoMap = "0:v:0";

  if (useXfade) {
    let prevV = "0:v";
    let prevA = "0:a";
    let offset = sceneDurations[0] ?? 0;
    for (let i = 1; i < normalizedPaths.length; i += 1) {
      const outV = i === normalizedPaths.length - 1 ? "vout" : `vx${i}`;
      const outA = i === normalizedPaths.length - 1 ? "aclips" : `ax${i}`;
      filterParts.push(
        `[${prevV}][${i}:v]xfade=transition=${transition}:duration=${transitionDurationSeconds}:offset=${offset}[${outV}]`,
      );
      filterParts.push(
        `[${prevA}][${i}:a]acrossfade=d=${transitionDurationSeconds}[${outA}]`,
      );
      prevV = outV;
      prevA = outA;
      offset += sceneDurations[i] ?? 0;
    }
    videoMap = "[vout]";
  }

  if (useXfade) {
    const extAudioInputs = audioPaths
      .map((_, idx) => `[${audioStartIndex + idx}:a]`)
      .join("");
    filterParts.push(
      `[aclips]${extAudioInputs}amix=inputs=${1 + audioPaths.length}:duration=longest:normalize=0,apad,atrim=0:${targetDurationSeconds}[aout]`,
    );
  } else if (audioPaths.length === 1) {
    filterParts.push(
      `[${audioStartIndex}:a]apad,atrim=0:${targetDurationSeconds}[aout]`,
    );
  } else {
    const inputs = audioPaths
      .map((_, idx) => `[${audioStartIndex + idx}:a]`)
      .join("");
    filterParts.push(
      `${inputs}amix=inputs=${audioPaths.length}:duration=longest:normalize=0,apad,atrim=0:${targetDurationSeconds}[aout]`,
    );
  }

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    videoMap,
    "-map",
    "[aout]",
  );

  args.push(
    "-map",
    `${subtitleInputIndex}:s:0`,
    "-t",
    String(targetDurationSeconds),
    "-r",
    String(fps),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-c:s",
    "mov_text",
    "-movflags",
    "+faststart",
    outputPath,
  );

  await execFileAsync("ffmpeg", args);
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const s = await stat(targetPath);
    return s.isFile();
  } catch {
    return false;
  }
}
