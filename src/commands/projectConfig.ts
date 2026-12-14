import { readManifest, updateManifest } from "../manifest.js";
import type {
  ManifestScene,
  NodeType,
  ProjectConfigResponse,
  ProjectManifest,
  QaMode,
  QualityRequirements,
  QualityTier,
} from "../types.js";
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

function buildThresholdWarning(
  tier: QualityTier | undefined,
  req: QualityRequirements,
): string {
  const parts: string[] = [];
  if (!req.image_threshold_reachable) {
    parts.push(
      `image requires >= ${req.image_min_workers} live worker(s) (live=${req.live_image_count}, capable=${req.capable_image_count})`,
    );
  }
  if (!req.video_threshold_reachable) {
    parts.push(
      `video requires >= ${req.video_min_workers} live worker(s) (live=${req.live_video_count}, capable=${req.capable_video_count})`,
    );
  }
  return `Quality tier '${tier ?? "strict"}' threshold is not currently reachable: ${parts.join("; ")}.`;
}

export async function runProjectConfigCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "aspect-ratio": { type: "string" },
    "image-count": { type: "string" },
    "video-count": { type: "string" },
    "video-duration": { type: "string" },
    "quality-tier": { type: "string" },
    "qa-mode": { type: "string" },
    scene: { type: "string" },
    "from-scene": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk project-config --workspace <dir> [--quality-tier <fast|balanced|strict>] [--qa-mode <none|careful|strict>] [--aspect-ratio <16:9|9:16|1:1|4:5|3:4>] [--image-count <n>] [--video-count <n>] [--video-duration <sec>] [--scene <sceneId> | --from-scene <sceneId>]",
    };
  }
  const aspectRatio = asString(parsed.values["aspect-ratio"]);
  const imageCount = asNumber(parsed.values["image-count"], "image-count");
  const videoCount = asNumber(parsed.values["video-count"], "video-count");
  const videoDuration = asNumber(parsed.values["video-duration"], "video-duration");
  const qualityTierRaw = asString(parsed.values["quality-tier"]);
  const qaModeRaw = asString(parsed.values["qa-mode"]);
  const sceneId = asString(parsed.values.scene);
  const fromSceneId = asString(parsed.values["from-scene"]);

  if (sceneId && fromSceneId) {
    throw new CliError("invalid_arguments", "Pass either --scene or --from-scene, not both.");
  }
  if (
    !aspectRatio &&
    imageCount === undefined &&
    videoCount === undefined &&
    videoDuration === undefined &&
    qualityTierRaw === undefined &&
    qaModeRaw === undefined
  ) {
    throw new CliError(
      "invalid_arguments",
      "Pass at least one of --quality-tier, --qa-mode, --aspect-ratio, --image-count, --video-count, or --video-duration.",
    );
  }
  if (
    (sceneId || fromSceneId) &&
    (aspectRatio || videoDuration !== undefined || qualityTierRaw !== undefined || qaModeRaw !== undefined)
  ) {
    throw new CliError("invalid_arguments", "--scene and --from-scene only support --image-count and --video-count.");
  }
  if (qualityTierRaw !== undefined && qualityTierRaw !== "fast" && qualityTierRaw !== "balanced" && qualityTierRaw !== "strict") {
    throw new CliError("invalid_arguments", "--quality-tier must be one of fast, balanced, or strict.");
  }
  if (qaModeRaw !== undefined && qaModeRaw !== "none" && qaModeRaw !== "careful" && qaModeRaw !== "strict") {
    throw new CliError("invalid_arguments", "--qa-mode must be one of none, careful, or strict.");
  }
  if (aspectRatio && !["16:9", "9:16", "1:1", "4:5", "3:4"].includes(aspectRatio)) {
    throw new CliError("invalid_arguments", "--aspect-ratio must be one of 16:9, 9:16, 1:1, 4:5, or 3:4.");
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

  const qualityTier = qualityTierRaw as QualityTier | undefined;
  const qaMode = qaModeRaw as QaMode | undefined;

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

  let gatewayResult: ProjectConfigResponse | undefined;
  if (!sceneId && !fromSceneId) {
    if (manifest.projectId) {
      const client = await runtime.getClient();
      if (client.updateConfig) {
        gatewayResult = await withTransientRetry(() =>
          client.updateConfig!(manifest.projectId!, {
            ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
            ...(imageCount !== undefined ? { image_count: imageCount } : {}),
            ...(videoCount !== undefined ? { video_count: videoCount } : {}),
            ...(videoDuration !== undefined ? { video_duration: videoDuration } : {}),
            ...(qualityTier !== undefined ? { quality_tier: qualityTier } : {}),
            ...(qaMode !== undefined ? { qa_mode: qaMode } : {}),
          }),
        );
      }
    } else if (manifest.orchestrator === "cinema_manager") {
      throw new CliError(
        "cinema_manager_controls_production",
        "Cinema Manager controls production settings for this project.",
      );
    }
  }

  const localPresetDefaults =
    !gatewayResult && !sceneId && !fromSceneId && qualityTier !== undefined
      ? {
          imageCount: qualityTier === "balanced" ? 8 : qualityTier === "fast" ? 4 : 1,
          videoCount: qualityTier === "balanced" ? 4 : 1,
          qaMode: qualityTier === "strict" ? ("strict" as const) : qualityTier === "balanced" ? ("careful" as const) : ("none" as const),
        }
      : undefined;

  const shouldPersistPreset =
    qualityTier !== undefined ||
    qaMode !== undefined ||
    manifest.productionConfig?.qualityTier !== undefined ||
    manifest.productionConfig?.qaMode !== undefined;
  const resolvedAspectRatio = gatewayResult?.aspect_ratio ?? aspectRatio;
  const resolvedImageCount = gatewayResult?.image_count ?? imageCount ?? localPresetDefaults?.imageCount;
  const resolvedVideoCount = gatewayResult?.video_count ?? videoCount ?? localPresetDefaults?.videoCount;
  const resolvedVideoDuration = gatewayResult?.video_duration ?? videoDuration;
  const resolvedQualityTier = shouldPersistPreset ? (gatewayResult?.quality_tier ?? qualityTier) : undefined;
  const resolvedQaMode = shouldPersistPreset ? (gatewayResult?.qa_mode ?? qaMode ?? localPresetDefaults?.qaMode) : undefined;
  const resolvedQualityRequirements = shouldPersistPreset ? gatewayResult?.quality_requirements : undefined;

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
            ...(resolvedAspectRatio ? { aspectRatio: resolvedAspectRatio } : {}),
            ...(resolvedImageCount !== undefined ? { imageCount: resolvedImageCount } : {}),
            ...(resolvedVideoCount !== undefined ? { videoCount: resolvedVideoCount } : {}),
            ...(resolvedVideoDuration !== undefined ? { videoDuration: resolvedVideoDuration } : {}),
            ...(resolvedQualityTier !== undefined ? { qualityTier: resolvedQualityTier } : {}),
            ...(resolvedQaMode !== undefined ? { qaMode: resolvedQaMode } : {}),
            ...(resolvedQualityRequirements !== undefined
              ? { qualityRequirements: resolvedQualityRequirements }
              : {}),
          };

    return {
      ...current,
      ...(resolvedAspectRatio ? { brief: { ...current.brief, aspectRatio: resolvedAspectRatio } } : {}),
      ...(nextProductionConfig ? { productionConfig: nextProductionConfig } : {}),
      ...(gatewayResult?.state_revision !== undefined ? { stateRevision: gatewayResult.state_revision } : {}),
      scenes: nextScenes,
    };
  });

  const effectImageCount = sceneId || fromSceneId ? imageCount : resolvedImageCount;
  const effectVideoCount = sceneId || fromSceneId ? videoCount : resolvedVideoCount;
  const nodeEffects = targetScenes.flatMap((scene) => {
    const effects = [];
    if (effectImageCount !== undefined) {
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "start", effectImageCount));
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "end", effectImageCount));
    }
    if (effectVideoCount !== undefined) {
      effects.push(summarizeNodeConfigEffect(updatedManifest, scene, "video", effectVideoCount));
    }
    return effects;
  });

  const qualityRequirements =
    resolvedQualityRequirements ?? updatedManifest.productionConfig?.qualityRequirements;
  const thresholdReachable = qualityRequirements
    ? Boolean(qualityRequirements.image_threshold_reachable && qualityRequirements.video_threshold_reachable)
    : undefined;
  const thresholdWarning =
    thresholdReachable === false && qualityRequirements
      ? buildThresholdWarning(
          resolvedQualityTier ?? updatedManifest.productionConfig?.qualityTier,
          qualityRequirements,
        )
      : undefined;

  return {
    ok: true,
    project_id: manifest.projectId,
    scope: sceneId ? `scene:${sceneId}` : fromSceneId ? `from-scene:${fromSceneId}` : "project",
    ...(effectImageCount !== undefined ? { image_count: effectImageCount } : {}),
    ...(effectVideoCount !== undefined ? { video_count: effectVideoCount } : {}),
    ...(resolvedQualityTier !== undefined ? { quality_tier: resolvedQualityTier } : {}),
    ...(resolvedQaMode !== undefined ? { qa_mode: resolvedQaMode } : {}),
    ...(qualityRequirements !== undefined ? { quality_requirements: qualityRequirements } : {}),
    ...(thresholdReachable !== undefined ? { thresholdReachable } : {}),
    ...(thresholdWarning !== undefined ? { thresholdWarning } : {}),
    appliedScenes: [...new Set(nodeEffects.filter((e) => e.status !== "already_approved").map((e) => e.sceneId))],
    skippedApprovedScenes: [...new Set(nodeEffects.filter((e) => e.status === "already_approved").map((e) => e.sceneId))],
    nodeEffects,
    ...(gatewayResult ?? {}),
  };
}
