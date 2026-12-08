import { exportProject, type ExportTransition } from "../workflow/editor.js";
import { asNumber, asString, buildCommandRuntime, parseCommandArgs } from "./context.js";

const VALID_TRANSITIONS = new Set<ExportTransition>([
  "none",
  "fade",
  "dissolve",
  "wipeleft",
]);

export async function runExportCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    fps: { type: "string" },
    "skip-upload": { type: "boolean" },
    transition: { type: "string" },
    "transition-duration": { type: "string" },
    "trim-start": { type: "string" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk export --workspace <dir> [--fps 24] [--skip-upload] [--transition <none|fade|dissolve|wipeleft>] [--transition-duration <sec>] [--trim-start <sec>]",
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
