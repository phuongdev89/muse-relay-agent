import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { GatewayError } from "../client/types.js";
import { atomicWriteFile } from "../fsAtomic.js";
import {
  deterministicIdempotencyKey,
  readManifest,
  recordIntent,
  registerVerifiedAsset,
  resolveWorkspacePath,
  updateIntentStatus,
  updateManifest,
} from "../manifest.js";
import type { NodeType } from "../types.js";
import { verifyMediaFile } from "../workflow/mediaVerify.js";
import { getRequiredNodes, syncSceneStatuses } from "../workflow/orchestrator.js";
import { intentStatusForError, withTransientRetry } from "../workflow/payloads.js";
import { reviseScene } from "../workflow/planner.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

const IMAGE_TYPE_BY_EXTENSION = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

/**
 * Uploads a local image file and attaches it directly to a specific scene node
 * (`start`, `end`, or `video` reference) without leaking it to other scenes.
 */
export async function runAttachAssetCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    scene: { type: "string" },
    file: { type: "string" },
    node: { type: "string" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk attach-asset --workspace <dir> --scene <Sxx> --file <path> [--node start|video|end]",
    };
  }

  const sceneId = asString(parsed.values.scene);
  if (!sceneId) {
    throw new CliError("invalid_arguments", "Flag --scene <Sxx> is required.");
  }

  const fileInput = asString(parsed.values.file);
  if (!fileInput) {
    throw new CliError("invalid_arguments", "Flag --file <path> is required.");
  }

  const rawNode = asString(parsed.values.node) ?? "start";
  if (rawNode !== "start" && rawNode !== "end" && rawNode !== "video") {
    throw new CliError(
      "invalid_node_type",
      `Unsupported --node '${rawNode}'. Expected 'start', 'end', or 'video'.`,
    );
  }
  const node: NodeType = rawNode;

  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId) {
    throw new CliError("project_required", "The workspace must be linked to a Relay project.");
  }

  const sceneIndex = manifest.scenes.findIndex((s) => s.id === sceneId);
  if (sceneIndex < 0) {
    throw new CliError(
      "scene_not_found",
      `Scene '${sceneId}' was not found in workspace manifest. Run 'desk plan' first.`,
    );
  }
  const scene = manifest.scenes[sceneIndex]!;

  const absInputFile = path.resolve(fileInput);
  let fileStat;
  try {
    fileStat = await stat(absInputFile);
  } catch {
    throw new CliError("file_not_found", `Asset file not found: ${absInputFile}`);
  }
  if (!fileStat.isFile()) {
    throw new CliError("file_not_found", `Asset path is not a regular file: ${absInputFile}`);
  }

  const filename = path.basename(absInputFile);
  const ext = path.extname(filename).toLowerCase();
  const contentType = IMAGE_TYPE_BY_EXTENSION.get(ext);
  if (!contentType) {
    throw new CliError(
      "invalid_image_type",
      `Unsupported image extension '${ext || "(none)"}'. Choose a PNG, JPEG, or WebP image.`,
    );
  }

  const { sha256 } = await verifyMediaFile(absInputFile, contentType);
  const bytes = await readFile(absInputFile);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new CliError(
      "asset_changed",
      "The image changed while it was being read. Run the command again when the file is ready.",
    );
  }

  const client = await runtime.getClient();
  const capabilities = await withTransientRetry(() => client.getCapabilities());

  let effectiveVideoMaxRefs: number | undefined;
  if (node === "video") {
    if (manifest.brief.studioType === "start_end_frames") {
      throw new CliError(
        "invalid_node_for_studio_type",
        "Cannot attach a reference image to --node video in start_end_frames mode (video uses start and end keyframes only). Use --node start or --node end.",
      );
    }
    const ingredientsCap = manifest.orchestrator === "desk" ? 3 : 5;
    effectiveVideoMaxRefs = Math.min(capabilities.video.max_reference_assets, ingredientsCap);
    const alreadyInSceneRefs = Object.values(manifest.assets).some(
      (a) =>
        a.verified &&
        a.sha256.toLowerCase() === sha256.toLowerCase() &&
        scene.referenceAssetIds.includes(a.assetId),
    );
    if (!alreadyInSceneRefs && scene.referenceAssetIds.length >= effectiveVideoMaxRefs) {
      throw new CliError(
        "reference_asset_limit_exceeded",
        `Scene '${scene.id}' already has ${scene.referenceAssetIds.length} reference asset(s), reaching max_reference_assets (${effectiveVideoMaxRefs}) for ingredients video.`,
        {
          details: {
            scene_id: scene.id,
            max_reference_assets: effectiveVideoMaxRefs,
            received_count: scene.referenceAssetIds.length + 1,
          },
        },
      );
    }
  }

  // Store scene-specific assets outside refs/ so `desk plan` never broadcasts them project-wide.
  const relPath = path.posix.join("assets", "scenes", scene.id, `${node}-${sha256.slice(0, 12)}${ext}`);
  const localAbsPath = resolveWorkspacePath(workspaceDir, relPath);
  await atomicWriteFile(localAbsPath, bytes);
  await verifyMediaFile(localAbsPath, contentType, sha256);

  let targetKey: string | undefined;
  let expectedRevision: number | undefined;
  let prevFrameTarget: string | null = null;
  let recoveredAsset: Awaited<ReturnType<typeof client.getAsset>> | undefined;
  if (node === "start" || node === "end") {
    const remoteProject = await withTransientRetry(() => client.getProject(projectId));
    const remoteSceneIndex = remoteProject.scenes.findIndex((s) => s.id === sceneId);
    if (remoteSceneIndex < 0) {
      throw new CliError(
        "scene_not_found",
        `Scene '${sceneId}' was not found on Gateway project '${projectId}'. Run 'desk status --sync' first.`,
      );
    }
    const remoteScene = remoteProject.scenes[remoteSceneIndex]!;
    const remoteFrame = node === "start" ? remoteScene.start_frame : remoteScene.end_frame;
    const remoteFrameAssetId =
      remoteFrame?.asset_id ??
      (remoteFrame?.file_path?.startsWith("gw://")
        ? remoteFrame.file_path.slice("gw://".length).split("/")[0]
        : undefined);
    prevFrameTarget = remoteFrameAssetId ?? remoteFrame?.file_path ?? null;
    if (remoteFrameAssetId) {
      try {
        const candidateAsset = await withTransientRetry(() =>
          client.getAsset(projectId, remoteFrameAssetId),
        );
        if (candidateAsset.sha256 && candidateAsset.sha256.toLowerCase() === sha256.toLowerCase()) {
          recoveredAsset = {
            ...candidateAsset,
            state_revision: remoteProject.state_revision,
          };
        }
      } catch {
        // Fall through to idempotent uploadAsset
      }
    }
    targetKey = `${remoteSceneIndex}:${node === "start" ? "startFrame" : "endFrame"}`;
    expectedRevision = remoteProject.state_revision;
  }

  const idempotencyKey = deterministicIdempotencyKey(`attach-${projectId}-${scene.id}-${node}`, {
    filename,
    sha256,
    ...(targetKey ? { targetKey } : {}),
    ...(node === "start" || node === "end" ? { prevFrameTarget } : {}),
  });

  let uploaded;
  if (recoveredAsset) {
    uploaded = recoveredAsset;
  } else {
    const { intent } = await recordIntent(workspaceDir, {
      kind: "upload_asset",
      idempotencyKey,
      payload: {
        sceneId: scene.id,
        node,
        filename,
        sha256,
        ...(targetKey ? { targetKey } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    });

    try {
      uploaded = await withTransientRetry(() =>
        client.uploadAsset(
          projectId,
          {
            scene_id: scene.id,
            kind: "reference",
            filename,
            content_type: contentType,
            sha256,
            content_base64: bytes.toString("base64"),
            ...(targetKey ? { target_key: targetKey } : {}),
            ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
            metadata: { source_path: relPath, target_node: node },
          },
          idempotencyKey,
        ),
      );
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

  if (node === "video") {
    const MAX_REVISE_CONFLICT_RETRIES = 3;
    let revised;
    for (let attempt = 1; attempt <= MAX_REVISE_CONFLICT_RETRIES; attempt += 1) {
      const remoteProject = await withTransientRetry(() => client.getProject(projectId));
      const remoteScene = remoteProject.scenes.find((s) => s.id === scene.id);
      if (!remoteScene) {
        throw new CliError(
          "scene_not_found",
          `Scene '${scene.id}' was not found on Gateway project '${projectId}'. Run 'desk status --sync' first.`,
        );
      }
      const remoteRefs = remoteScene.reference_asset_ids ?? [];
      const alreadyAttached = remoteRefs.includes(uploaded.id);
      const projectedCount = alreadyAttached ? remoteRefs.length : remoteRefs.length + 1;
      if (effectiveVideoMaxRefs !== undefined && projectedCount > effectiveVideoMaxRefs) {
        throw new CliError(
          "reference_asset_limit_exceeded",
          `Scene '${scene.id}' reference count (${projectedCount}) exceeds max_reference_assets (${effectiveVideoMaxRefs}) for ingredients video.`,
          {
            details: {
              scene_id: scene.id,
              max_reference_assets: effectiveVideoMaxRefs,
              received_count: projectedCount,
            },
          },
        );
      }

      try {
        revised = await reviseScene({
          workspaceDir,
          client,
          sceneId: scene.id,
          ...(alreadyAttached ? {} : { add_reference_asset_ids: [uploaded.id] }),
          expectedRevision: remoteProject.state_revision,
        });
        break;
      } catch (err) {
        const isConflict =
          err instanceof GatewayError &&
          err.status === 409 &&
          err.code === "revision_conflict";
        if (!isConflict || attempt === MAX_REVISE_CONFLICT_RETRIES) {
          throw err;
        }
      }
    }

    if (!revised) {
      throw new CliError("revision_conflict", `Failed to attach video reference to '${scene.id}' after conflict retries.`);
    }

    await registerVerifiedAsset(workspaceDir, {
      assetId: uploaded.id,
      projectId,
      sceneId: scene.id,
      jobId: null,
      kind: "reference",
      relativePath: relPath,
      contentType: uploaded.content_type || contentType,
      expectedSha256: uploaded.sha256 || sha256,
      uploadedAt: uploaded.created_at,
    });

    return {
      workspaceDir,
      projectId,
      sceneId: scene.id,
      node,
      assetId: uploaded.id,
      path: relPath,
      sha256,
      referenceAssetIds: revised.scene.reference_asset_ids ?? [],
      stateRevision: revised.manifest.stateRevision,
    };
  }

  await registerVerifiedAsset(workspaceDir, {
    assetId: uploaded.id,
    projectId,
    sceneId: scene.id,
    jobId: null,
    kind: "reference",
    nodeType: node,
    relativePath: relPath,
    contentType: uploaded.content_type || contentType,
    expectedSha256: uploaded.sha256 || sha256,
    uploadedAt: uploaded.created_at,
  });

  await updateManifest(workspaceDir, (current) => ({
    ...current,
    scenes: current.scenes.map((s) => {
      if (s.id !== scene.id) return s;
      if (node === "start") {
        return {
          ...s,
          startSelectedJobId: undefined,
          startSelectedRoundJobIds: undefined,
        };
      }
      return {
        ...s,
        endSelectedJobId: undefined,
        endSelectedRoundJobIds: undefined,
      };
    }),
  }));

  const requiredNodes = getRequiredNodes(
    capabilities,
    undefined,
    undefined,
    manifest.brief.studioType,
  );
  await syncSceneStatuses(workspaceDir, requiredNodes);

  return {
    workspaceDir,
    projectId,
    sceneId: scene.id,
    node,
    assetId: uploaded.id,
    path: relPath,
    sha256,
    targetKey,
    ...(uploaded.state_revision !== undefined ? { stateRevision: uploaded.state_revision } : {}),
  };
}
