import { planProject } from "../workflow/planner.js";
import { asString, buildCommandRuntime, parseCommandArgs } from "./context.js";

export async function runPlanCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "scenes-file": { type: "string" },
    force: { type: "boolean" },
    "confirm-prompt": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk plan --workspace <dir> [--scenes-file <json>] [--force] [--confirm-prompt]",
    };
  }

  const client = await runtime.getClient();
  const result = await planProject({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    scenesFile: asString(parsed.values["scenes-file"]),
    force: Boolean(parsed.values.force),
    confirmPrompt: Boolean(parsed.values["confirm-prompt"]),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    storyboardRevision: result.storyboard.storyboard_revision,
    stateRevision: result.storyboard.state_revision,
    totalDurationSeconds: result.storyboard.total_duration_seconds,
    supportedVideoDurations: result.capabilities.video.supported_durations_seconds,
    uploadedReferenceAssetIds: result.uploadedReferenceAssetIds,
    storyboardFiles: result.storyboardFiles,
    scenes: result.manifest.scenes.map((s) => ({
      id: s.id,
      name: s.name,
      role: s.role,
      durationSeconds: s.durationSeconds,
      status: s.status,
      referenceAssetIds: s.referenceAssetIds,
    })),
  };
}
