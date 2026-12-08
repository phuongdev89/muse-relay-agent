import { exportProject, type ExportTransition } from "../workflow/editor.js";
import { asNumber, asString, buildCommandRuntime, parseCommandArgs } from "./context.js";

const VALID_TRANSITIONS = new Set<ExportTransition>([
  "none",
  "fade",
  "dissolve",
  "wipeleft",
]);

function parseSceneMap(
  raw: string | undefined,
  flagName: string,
  requirePositive = false,
): Record<string, number> | undefined {
  if (!raw?.trim()) return undefined;
  const out: Record<string, number> = {};
  for (const part of raw.split(",")) {
    const [k, v] = part.split("=");
    const num = Number(v);
    if (
      !k?.trim() ||
      !v?.trim() ||
      !Number.isFinite(num) ||
      (requirePositive ? num <= 0 : num < 0)
    ) {
      throw new Error(
        `Invalid --${flagName} entry '${part}'. Expected sceneId=${requirePositive ? "positive number" : "non-negative number"}.`,
      );
    }
    out[k.trim()] = num;
  }
  return out;
}

export async function runExportCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    fps: { type: "string" },
    "skip-upload": { type: "boolean" },
    transition: { type: "string" },
    "transition-duration": { type: "string" },
    "trim-start": { type: "string" },
    "scene-trim": { type: "string" },
    "scene-speed": { type: "string" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk export --workspace <dir> [--fps 24] [--skip-upload] [--transition <none|fade|dissolve|wipeleft>] [--transition-duration <sec>] [--trim-start <sec>] [--scene-trim <id=sec,...>] [--scene-speed <id=rate,...>]",
    };
  }

  const transitionRaw = asString(parsed.values.transition) ?? "none";
  if (!VALID_TRANSITIONS.has(transitionRaw as ExportTransition)) {
    throw new Error(
      `Invalid --transition '${transitionRaw}'. Expected one of: none, fade, dissolve, wipeleft.`,
    );
  }

  const skipUpload = Boolean(parsed.values["skip-upload"]);
  const client = skipUpload ? undefined : await runtime.getClient();
  const result = await exportProject({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    fps: asNumber(parsed.values.fps, "fps"),
    skipUpload,
    transition: transitionRaw as ExportTransition,
    transitionDurationSeconds: asNumber(
      parsed.values["transition-duration"],
      "transition-duration",
    ),
    trimStartSeconds: asNumber(parsed.values["trim-start"], "trim-start"),
    sceneTrims: parseSceneMap(asString(parsed.values["scene-trim"]), "scene-trim"),
    scenePlaybackRates: parseSceneMap(asString(parsed.values["scene-speed"]), "scene-speed", true),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    localPath: result.localPath,
    absolutePath: result.absolutePath,
    reviewPath: result.reviewPath,
    qaReportPath: result.qaReportPath,
    timelinePath: result.timelinePath,
    concatPath: result.concatPath,
    subtitlePath: result.subtitlePath,
    assetId: result.assetId,
    webUrl: result.webUrl,
    ffprobe: {
      durationSeconds: result.ffprobe.durationSeconds,
      fps: result.ffprobe.fps,
      videoCodec: result.ffprobe.videoStream?.codec_name ?? null,
      audioCodec: result.ffprobe.audioStream?.codec_name ?? null,
      subtitleCodec: result.ffprobe.subtitleStream?.codec_name ?? null,
      width: result.ffprobe.videoStream?.width ?? null,
      height: result.ffprobe.videoStream?.height ?? null,
    },
    qaReport: result.qaReport,
  };
}
