import { readManifest, updateManifest } from "../manifest.js";
import type { ManifestScene, NodeType, ProjectManifest } from "../types.js";
import { getCurrentRoundJobsForNode, isNodeLocallyVerified } from "../workflow/orchestrator.js";
import { withTransientRetry } from "../workflow/payloads.js";
import {
  asNumber,
  asString,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";

function summarizeNodeConfigEffect(
  manifest: ProjectManifest,
  scene: ManifestScene,
  nodeType: NodeType,
  targetCount: number,
) {
  if (isNodeLocallyVerified(manifest, scene, nodeType)) {
    return { sceneId: scene.id, nodeType, status: "already_approved" as const, targetCount };
  }
  const roundJobs = getCurrentRoundJobsForNode(manifest, scene.id, nodeType);
  if (roundJobs.length === 0) {
    return { sceneId: scene.id, nodeType, status: "will_apply" as const, targetCount, sentCount: 0 };
  }
  const sentCount = roundJobs.reduce((sum, j) => sum + (j.workerCount ?? 1), 0);
  if (sentCount < targetCount) {
    return {
      sceneId: scene.id,
      nodeType,
      status: "will_top_up" as const,
      targetCount,
      sentCount,
      missingCount: targetCount - sentCount,
    };
  }
  return {
    sceneId: scene.id,
    nodeType,
    status: "already_dispatched" as const,
    targetCount,
    sentCount,
    stoppedAdditionalDispatch: true,
  };
}

export async function runProjectConfigCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "aspect-ratio": { type: "string" },
    "image-count": { type: "string" },
    "video-count": { type: "string" },
    "video-duration": { type: "string" },
    scene: { type: "string" },
    "from-scene": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk project-config --workspace <dir> [--aspect-ratio <16:9|9:16|1:1>] [--image-count <n>] [--video-count <n>] [--video-duration <sec>] [--scene <sceneId> | --from-scene <sceneId>]",
    };
  }
  const aspectRatio = asString(parsed.values["aspect-ratio"]);
  const imageCount = asNumber(parsed.values["image-count"], "image-count");
  const videoCount = asNumber(parsed.values["video-count"], "video-count");
  const videoDuration = asNumber(parsed.values["video-duration"], "video-duration");
  const sceneId = asString(parsed.values.scene);
  const fromSceneId = asString(parsed.values["from-scene"]);

  if (sceneId && fromSceneId) {
    throw new CliError("invalid_arguments", "Pass either --scene or --from-scene, not both.");
  }
  if (!aspectRatio && imageCount === undefined && videoCount === undefined && videoDuration === undefined) {
    throw new CliError("invalid_arguments", "Pass at least one of --aspect-ratio, --image-count, --video-count, or --video-duration.");
  }
  if ((sceneId || fromSceneId) && (aspectRatio || videoDuration !== undefined)) {
    throw new CliError("invalid_arguments", "--scene and --from-scene only support --image-count and --video-count.");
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

  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);

  let targetScenes: ManifestScene[];
  if (sceneId) {
    const match = manifest.scenes.find((s) => s.id === sceneId);
    if (!match) {
      throw new CliError("scene_not_found", `Scene '${sceneId}' not found in workspace.`);
    }
    targetScenes = [match];
  } else if (fromSceneId) {
    const startIdx = manifest.scenes.findIndex((s) => s.id === fromSceneId);
    if (startIdx < 0) {
      throw new CliError("scene_not_found", `Scene '${fromSceneId}' not found in workspace.`);
    }
    targetScenes = manifest.scenes.slice(startIdx);
  } else {
    targetScenes = manifest.scenes;
  }

  const targetIds = new Set(targetScenes.map((s) => s.id));
  const updatedManifest = await updateManifest(workspaceDir, (current) => {
    const nextScenes = current.scenes.map((scene) => {
      if (!targetIds.has(scene.id)) return scene;
      if (sceneId || fromSceneId) {
        return {
          ...scene,
          ...(imageCount !== undefined ? { imageCount } : {}),
          ...(videoCount !== undefined ? { videoCount } : {}),
        };
      }
      return scene;
    });

    const nextProductionConfig =
      sceneId || fromSceneId
        ? current.productionConfig
        : {
            ...current.productionConfig,
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(imageCount !== undefined ? { imageCount } : {}),
            ...(videoCount !== undefined ? { videoCount } : {}),
            ...(videoDuration !== undefined ? { videoDuration } : {}),
          };

    return {
      ...current,
      ...(aspectRatio ? { brief: { ...current.brief, aspectRatio } } : {}),
      ...(nextProductionConfig ? { productionConfig: nextProductionConfig } : {}),
      scenes: nextScenes,
    };
  });

  let gatewayResult: Record<string, unknown> = {};
  if (!sceneId && !fromSceneId && manifest.projectId) {
    const client = await runtime.getClient();
    if (client.updateConfig) {
      gatewayResult = await withTransientRetry(() =>
        client.updateConfig!(manifest.projectId!, {
          ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
          ...(imageCount !== undefined ? { image_count: imageCount } : {}),
          ...(videoCount !== undefined ? { video_count: videoCount } : {}),
          ...(videoDuration !== undefined ? { video_duration: videoDuration } : {}),
        }),
      );
    }
  }

  const nodeEffects = targetScenes.flatMap((scene) => {
    const effects = [];
    if (imageCount !== undefined) {
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "start", imageCount));
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "end", imageCount));
    }
    if (videoCount !== undefined) {
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "video", videoCount));
    }
    return effects;
  });

  return {
    ok: true,
    project_id: manifest.projectId,
    scope: sceneId ? `scene:${sceneId}` : fromSceneId ? `from-scene:${fromSceneId}` : "project",
    ...(imageCount !== undefined ? { image_count: imageCount } : {}),
    ...(videoCount !== undefined ? { video_count: videoCount } : {}),
    appliedScenes: [...new Set(nodeEffects.filter((e) => e.status !== "already_approved").map((e) => e.sceneId))],
    skippedApprovedScenes: [...new Set(nodeEffects.filter((e) => e.status === "already_approved").map((e) => e.sceneId))],
    nodeEffects,
    ...gatewayResult,
  };
}
