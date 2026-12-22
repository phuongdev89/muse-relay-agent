import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  deterministicIdempotencyKey,
  readManifest,
  writeManifest,
} from "../manifest.js";
import type {
  CreateAssetNodeRequest,
  DeskAssetNode,
  DeskAssetNodeKind,
  UpdateAssetNodeRequest,
} from "../types.js";
import { verifyMediaFile } from "../workflow/mediaVerify.js";
import { withTransientRetry } from "../workflow/payloads.js";
import {
  asString,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";

const IMAGE_TYPE_BY_EXTENSION = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

const VALID_KINDS = new Set<DeskAssetNodeKind>([
  "prop",
  "product",
  "background",
  "character",
  "setting",
  "other",
]);

function parseScenesList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) {
    throw new CliError("invalid_arguments", "--scenes must contain at least one scene ID.");
  }
  return [...new Set(items)];
}

function syncAssetNodesToManifest(
  manifest: Awaited<ReturnType<typeof readManifest>>,
  nodes: DeskAssetNode[],
  stateRevision: number,
  attachedScenes?: { assetId: string | null; sceneIds: string[] },
  deletedAssetId?: string | null,
  swappedAsset?: { prevAssetId: string | null; nextAssetId: string | null },
) {
  const assetNodes: Record<string, DeskAssetNode> = {};
  for (const n of nodes) {
    assetNodes[n.id] = n;
  }
  manifest.assetNodes = assetNodes;
  manifest.stateRevision = stateRevision;

  if (
    swappedAsset?.prevAssetId &&
    swappedAsset.nextAssetId &&
    swappedAsset.prevAssetId !== swappedAsset.nextAssetId &&
    !nodes.some((n) => n.asset_id === swappedAsset.prevAssetId)
  ) {
    const { prevAssetId, nextAssetId } = swappedAsset;
    for (const scene of manifest.scenes) {
      if (!scene.referenceAssetIds.includes(prevAssetId)) continue;
      const mapped = scene.referenceAssetIds.map((id) => (id === prevAssetId ? nextAssetId : id));
      scene.referenceAssetIds = [...new Set(mapped)];
    }
  }

  if (attachedScenes?.assetId && attachedScenes.sceneIds.length > 0) {
    const id = attachedScenes.assetId;
    for (const sid of attachedScenes.sceneIds) {
      const scene = manifest.scenes.find((s) => s.id === sid);
      if (scene && !scene.referenceAssetIds.includes(id)) {
        scene.referenceAssetIds = [...scene.referenceAssetIds, id];
      }
    }
  }
  if (deletedAssetId && !nodes.some((n) => n.asset_id === deletedAssetId)) {
    for (const scene of manifest.scenes) {
      scene.referenceAssetIds = scene.referenceAssetIds.filter((id) => id !== deletedAssetId);
    }
  }
}

export async function runAssetNodeCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    list: { type: "boolean" },
    file: { type: "string" },
    asset: { type: "string" },
    prompt: { type: "string" },
    kind: { type: "string" },
    name: { type: "string" },
    scenes: { type: "string" },
    node: { type: "string" },
    delete: { type: "boolean" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk asset-node --workspace <dir> (--list | (--file <path> | --asset <assetId> | --prompt <text>) [--kind <prop|product|background|character>] [--name <text>] [--scenes <id1,id2,...>] | --node <nodeId> [--file <path> | --asset <assetId> | --prompt <text> | --kind <...> | --name <...> | --scenes <id1,id2,...>] | --delete --node <nodeId>)",
    };
  }

  const list = parsed.values.list === true;
  const file = asString(parsed.values.file);
  const assetId = asString(parsed.values.asset);
  const prompt = asString(parsed.values.prompt);
  const rawKind = asString(parsed.values.kind);
  const name = asString(parsed.values.name);
  const sceneIds = parseScenesList(asString(parsed.values.scenes));
  const nodeId = asString(parsed.values.node);
  const del = parsed.values.delete === true;

  if (file && assetId) {
    throw new CliError("invalid_arguments", "Pass either --file or --asset, not both.");
  }
  let kind: DeskAssetNodeKind | undefined;
  if (rawKind !== undefined) {
    const normalized = rawKind.trim().toLowerCase() as DeskAssetNodeKind;
    if (!VALID_KINDS.has(normalized)) {
      throw new CliError("invalid_arguments", "Invalid --kind. Use prop, product, background, or character.");
    }
    kind = normalized;
  }

  if (del && !nodeId) {
    throw new CliError("invalid_arguments", "--delete requires --node <nodeId>.");
  }
  if (!list && !del && !nodeId && !file && !assetId && !prompt) {
    throw new CliError("invalid_arguments", "Pass --list, --file, --asset, --prompt, or --node <nodeId>.");
  }

  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId) {
    throw new CliError("project_required", "The workspace must be linked to a Relay project.");
  }

  const client = await runtime.getClient();
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  if (!capabilities.supports_asset_nodes || !client.listAssetNodes || !client.createAssetNode || !client.updateAssetNode || !client.deleteAssetNode) {
    throw new CliError("asset_nodes_unsupported", "This Gateway does not support Asset Nodes. Update Relay before running this command.");
  }

  if (list) {
    const res = await withTransientRetry(() => client.listAssetNodes!(projectId));
    syncAssetNodesToManifest(manifest, res.asset_nodes, res.state_revision);
    await writeManifest(workspaceDir, manifest);
    return { ok: true, ...res };
  }

  if (del && nodeId) {
    const existingNode = Object.values(manifest.assetNodes ?? {}).find(
      (n) => n.id.toLowerCase() === nodeId.toLowerCase() || n.node_key.toLowerCase() === nodeId.toLowerCase(),
    );
    const res = await withTransientRetry(() => client.deleteAssetNode!(projectId, nodeId));
    syncAssetNodesToManifest(manifest, res.asset_nodes, res.state_revision, undefined, existingNode?.asset_id ?? null);
    await writeManifest(workspaceDir, manifest);
    return { ...res };
  }

  let resolvedAssetId = assetId;
  if (file) {
    const filename = path.basename(file);
    const contentType = IMAGE_TYPE_BY_EXTENSION.get(path.extname(filename).toLowerCase());
    if (!contentType) {
      throw new CliError("invalid_image_type", "Choose a PNG, JPEG, or WebP image.");
    }
    const { sha256 } = await verifyMediaFile(file, contentType);
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new CliError("reference_changed", "The image changed while it was being read. Run the command again.");
    }
    const existing = (await withTransientRetry(() => client.listAssets(projectId, { kind: "reference" })))
      .items.find((a) => a.sha256 === sha256);
    resolvedAssetId = existing?.id ?? (await withTransientRetry(() =>
      client.uploadAsset(
        projectId,
        {
          filename,
          kind: "reference",
          content_type: contentType,
          sha256,
          content_base64: bytes.toString("base64"),
        },
        deterministicIdempotencyKey(`asset-upload-${projectId}`, { filename, sha256 }),
      ),
    )).id;
  }

  if (nodeId) {
    const reqBody: UpdateAssetNodeRequest = {
      ...(kind !== undefined ? { kind } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(resolvedAssetId !== undefined ? { asset_id: resolvedAssetId } : {}),
      ...(sceneIds !== undefined ? { scene_ids: sceneIds } : {}),
    };
    const res = await withTransientRetry(() => client.updateAssetNode!(projectId, nodeId, reqBody));
    const currentNodes = Object.values(manifest.assetNodes ?? {});
    const idx = currentNodes.findIndex((n) => n.id === res.asset_node.id || n.node_key === res.asset_node.node_key);
    const prevAssetId = idx >= 0 ? (currentNodes[idx]?.asset_id ?? null) : null;
    if (idx >= 0) currentNodes[idx] = res.asset_node;
    else currentNodes.push(res.asset_node);
    syncAssetNodesToManifest(
      manifest,
      currentNodes,
      res.state_revision,
      {
        assetId: res.asset_node.asset_id,
        sceneIds: res.attached_scene_ids ?? sceneIds ?? [],
      },
      undefined,
      { prevAssetId, nextAssetId: res.asset_node.asset_id },
    );
    await writeManifest(workspaceDir, manifest);
    return { ok: true, ...res };
  }

  const reqBody: CreateAssetNodeRequest = {
    ...(kind !== undefined ? { kind } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(resolvedAssetId !== undefined ? { asset_id: resolvedAssetId } : {}),
    ...(sceneIds !== undefined ? { scene_ids: sceneIds } : {}),
  };
  const idemKey = deterministicIdempotencyKey(`asset-node-${projectId}`, reqBody);
  const res = await withTransientRetry(() => client.createAssetNode!(projectId, reqBody, idemKey));
  const currentNodes = Object.values(manifest.assetNodes ?? {}).filter((n) => n.id !== res.asset_node.id);
  currentNodes.push(res.asset_node);
  const now = new Date().toISOString();
  manifest.idempotencyKeys[`asset-node:${idemKey}`] = {
    key: idemKey,
    kind: "upload_asset",
    payloadHash: idemKey,
    intentId: res.asset_node.id,
    resolvedId: res.asset_node.id,
    status: "committed",
    createdAt: now,
    updatedAt: now,
  };
  syncAssetNodesToManifest(manifest, currentNodes, res.state_revision, {
    assetId: res.asset_node.asset_id,
    sceneIds: res.attached_scene_ids ?? sceneIds ?? [],
  });
  await writeManifest(workspaceDir, manifest);
  return { ok: true, ...res };
}
