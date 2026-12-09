import { readManifest } from "../manifest.js";
import { withTransientRetry } from "../workflow/payloads.js";
import {
  asNumber,
  asString,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";

export async function runProjectConfigCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "aspect-ratio": { type: "string" },
    "image-count": { type: "string" },
    "video-count": { type: "string" },
    "video-duration": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk project-config --workspace <dir> [--aspect-ratio <16:9|9:16|1:1>] [--image-count <n>] [--video-count <n>] [--video-duration <sec>]",
    };
  }
  const aspectRatio = asString(parsed.values["aspect-ratio"]);
  const imageCount = asNumber(parsed.values["image-count"], "image-count");
  const videoCount = asNumber(parsed.values["video-count"], "video-count");
  const videoDuration = asNumber(parsed.values["video-duration"], "video-duration");
  if (!aspectRatio && imageCount === undefined && videoCount === undefined && videoDuration === undefined) {
    throw new CliError("invalid_arguments", "Pass at least one of --aspect-ratio, --image-count, --video-count, or --video-duration.");
  }
  if (aspectRatio && !["16:9", "9:16", "1:1"].includes(aspectRatio)) {
    throw new CliError("invalid_arguments", "--aspect-ratio must be one of 16:9, 9:16, or 1:1.");
  }
  if (imageCount !== undefined && (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > 10)) {
    throw new CliError("invalid_arguments", "--image-count must be an integer between 1 and 10.");
  }
  if (videoCount !== undefined && (!Number.isInteger(videoCount) || videoCount < 1 || videoCount > 10)) {
    throw new CliError("invalid_arguments", "--video-count must be an integer between 1 and 10.");
  }
  if (videoDuration !== undefined && (!Number.isInteger(videoDuration) || videoDuration < 1 || videoDuration > 60)) {
    throw new CliError("invalid_arguments", "--video-duration must be an integer between 1 and 60.");
  }

  const manifest = await readManifest(runtime.flags.workspaceDir);
  if (!manifest.projectId) {
    throw new CliError("project_required", "The workspace must be linked to a Relay project.");
  }
  const client = await runtime.getClient();
  const result = await withTransientRetry(() =>
    client.updateConfig!(manifest.projectId!, {
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      ...(imageCount !== undefined ? { image_count: imageCount } : {}),
      ...(videoCount !== undefined ? { video_count: videoCount } : {}),
      ...(videoDuration !== undefined ? { video_duration: videoDuration } : {}),
    }),
  );
  return {
    ok: true,
    project_id: manifest.projectId,
    ...result,
  };
}
