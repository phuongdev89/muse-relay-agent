import { exportProject } from "../workflow/editor.js";
import { asNumber, buildCommandRuntime, parseCommandArgs } from "./context.js";

export async function runExportCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    fps: { type: "string" },
    "skip-upload": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk export --workspace <dir> [--fps 24] [--skip-upload]",
    };
  }

  const skipUpload = Boolean(parsed.values["skip-upload"]);
  const client = skipUpload ? undefined : await runtime.getClient();
  const result = await exportProject({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    fps: asNumber(parsed.values.fps, "fps"),
    skipUpload,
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
