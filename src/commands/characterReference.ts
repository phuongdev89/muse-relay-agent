import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { GatewayError } from "../client/types.js";
import { atomicWriteFile } from "../fsAtomic.js";
import {
  deterministicIdempotencyKey,
  readManifest,
  registerVerifiedAsset,
  resolveWorkspacePath,
  writeManifest,
} from "../manifest.js";
import { verifyMediaFile } from "../workflow/mediaVerify.js";
import { withTransientRetry } from "../workflow/payloads.js";
import {
  asNumber,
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
const IMAGE_EXTENSION_BY_TYPE = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
]);

export async function runCharacterReferenceCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    file: { type: "string" },
    asset: { type: "string" },
    prompt: { type: "string" },
    "agent-id": { type: "string" },
    "timeout-ms": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk character-reference --workspace <dir> (--file <path> | --asset <assetId> | --prompt <text> [--agent-id <id>] [--timeout-ms <ms>])",
    };
  }
  const file = asString(parsed.values.file);
  const assetId = asString(parsed.values.asset);
  const prompt = asString(parsed.values.prompt);
  const agentId = asString(parsed.values["agent-id"]);
  const timeoutMs = asNumber(parsed.values["timeout-ms"], "timeout-ms");
  if ([file, assetId, prompt].filter(Boolean).length !== 1 || (!prompt && (agentId || timeoutMs !== undefined))) {
    throw new CliError("invalid_arguments", "Pass exactly one of --file, --asset, or --prompt. Options --agent-id and --timeout-ms apply to --prompt.");
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) {
    throw new CliError("invalid_arguments", "--timeout-ms must be a positive integer up to 3600000.");
  }

  const workspaceDir = runtime.flags.workspaceDir;
  const manifest = await readManifest(workspaceDir);
  const projectId = manifest.projectId;
  if (!projectId) {
    throw new CliError("project_required", "The workspace must be linked to a Relay project.");
  }
  const client = await runtime.getClient();
  const setReference = client.setCharacterReference?.bind(client);
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  if (!setReference || !capabilities.supports_character_reference) {
    throw new CliError("character_reference_unsupported", "This Gateway does not support the canvas character reference node. Update Relay before running this command.");
  }

  let uploadedId = assetId;
  if (file) {
    const filename = path.basename(file);
    const contentType = IMAGE_TYPE_BY_EXTENSION.get(path.extname(filename).toLowerCase());
    if (!contentType) {
      throw new CliError("invalid_image_type", "Choose a PNG, JPEG, or WebP image.");
    }
    const { sha256 } = await verifyMediaFile(file, contentType);
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new CliError("reference_changed", "The image changed while it was being read. Run the command again when the file is ready.");
    }
    const existing = (await withTransientRetry(() => client.listAssets(projectId, { kind: "reference" })))
      .items.find((asset) => asset.sha256 === sha256);
    uploadedId = existing?.id ?? (await withTransientRetry(() =>
      client.uploadAsset(projectId, {
        filename, kind: "reference", content_type: contentType,
        sha256, content_base64: bytes.toString("base64"),
      }, deterministicIdempotencyKey(`character-${projectId}`, { filename, sha256 })),
    )).id;
  }

  const result = uploadedId
    ? await withTransientRetry(() => setReference(projectId, { asset_id: uploadedId! }))
    : await setReference(projectId, {
      prompt: prompt!,
      ...(agentId ? { agent_id: agentId } : {}),
    }, timeoutMs ?? 600_000).catch((error: unknown) => {
      if (error instanceof GatewayError && [0, 504, 524].includes(error.status)) {
        throw new CliError(
          "character_reference_outcome_unknown",
          "Connection lost while generating the reference. Inspect the existing canvas before requesting generation again.",
        );
      }
      throw error;
    });

  const asset = await withTransientRetry(() => client.getAsset(projectId, result.asset_id));
  const imageExtension = IMAGE_EXTENSION_BY_TYPE.get(asset.content_type);
  if (!imageExtension) {
    throw new CliError("invalid_image_type", "The attached asset must be PNG, JPEG, or WebP.");
  }
  const downloaded = await withTransientRetry(() => client.downloadAssetContent(projectId, asset.id));
  const sha256 = createHash("sha256").update(downloaded.data).digest("hex");
  if (asset.sha256 && asset.sha256.toLowerCase() !== sha256) {
    throw new CliError("reference_checksum_mismatch", "The attached image could not be verified.");
  }
  const existingPath = manifest.assets[asset.id]?.relativePath;
  const relativePath = existingPath?.startsWith("refs/") ? existingPath : `refs/character-${sha256.slice(0, 16)}${imageExtension}`;
  const localPath = resolveWorkspacePath(workspaceDir, relativePath);
  await atomicWriteFile(localPath, downloaded.data);
  try {
    await verifyMediaFile(localPath, asset.content_type, sha256);
  } catch (error) {
    await unlink(localPath).catch(() => undefined);
    throw error;
  }
  const updated = await registerVerifiedAsset(workspaceDir, {
    assetId: asset.id,
    projectId,
    sceneId: null,
    jobId: null,
    kind: "reference",
    relativePath,
    contentType: asset.content_type,
    expectedSha256: sha256,
    uploadedAt: asset.created_at,
  });
  if (result.state_revision === updated.stateRevision + 1) {
    await writeManifest(workspaceDir, { ...updated, stateRevision: result.state_revision });
  }
  return { projectId, assetId: asset.id, relativePath, stateRevision: result.state_revision };
}
