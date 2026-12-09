import { planProject, reviseScenePrompts } from "../workflow/planner.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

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


export async function runReviseCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    scene: { type: "string" },
    "start-prompt": { type: "string" },
    "end-prompt": { type: "string" },
    "video-prompt": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk revise --workspace <dir> --scene <sceneId> [--start-prompt <text>] [--end-prompt <text>] [--video-prompt <text>]",
    };
  }

  const sceneId = asString(parsed.values.scene);
  const startPrompt = asString(parsed.values["start-prompt"]);
  const endPrompt = asString(parsed.values["end-prompt"]);
  const videoPrompt = asString(parsed.values["video-prompt"]);
  if (!sceneId || !(startPrompt || endPrompt || videoPrompt)) {
    throw new CliError("invalid_arguments", "Pass an existing --scene and at least one prompt to update.");
  }

  const result = await reviseScenePrompts(
    runtime.flags.workspaceDir, await runtime.getClient(), sceneId,
    {
      ...(startPrompt ? { start_prompt: startPrompt } : {}),
      ...(endPrompt ? { end_prompt: endPrompt } : {}),
      ...(videoPrompt ? { video_prompt: videoPrompt } : {}),
    },
  );
  return {
    projectId: result.manifest.projectId,
    scene: result.scene,
    storyboardRevision: result.manifest.storyboardRevision,
    stateRevision: result.manifest.stateRevision,
    storyboardFiles: result.storyboardFiles,
  };
}
