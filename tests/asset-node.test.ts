import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import { readManifest } from "../src/manifest.js";

const CLI_DIST = path.resolve(import.meta.dirname, "../dist/cli.js");

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoFF72w+AAAAAElFTkSuQmCC",
  "base64",
);

async function runCliJson(args: string[]): Promise<{
  code: number;
  json: Record<string, unknown>;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MUSE_DESK_GATEWAY: "mock" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, json: JSON.parse(stdout) as Record<string, unknown>, stdout, stderr });
    });
  });
}

test("desk asset-node CLI: create (--file, --asset, --prompt), retry idempotency, swap, scenes, limits, and delete", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "desk-asset-node-cli-"));
  const workspace = path.join(tmp, "ws");
  const mockState = path.join(tmp, "mock.json");
  const img1Path = path.join(tmp, "lamp.png");
  const img2Path = path.join(tmp, "lamp_v2.png");
  writeFileSync(img1Path, VALID_PNG);
  writeFileSync(img2Path, VALID_PNG_2);

  try {
    const init = await runCliJson([
      "init", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--title", "Asset Node CLI Test", "--studio-type", "ingredients", "--brief", "Test brief",
    ]);
    assert.equal(init.code, 0, init.stderr || init.stdout);

    const adapter = new MockDeskGatewayClient({ statePath: mockState, useFfmpeg: false });
    const manifest0 = await readManifest(workspace);
    const projectId = manifest0.projectId!;
    await adapter.putStoryboard(projectId, {
      expected_revision: 0,
      scenes: [
        { id: "S01", start_prompt: "Start 1", video_prompt: "Video 1", duration_seconds: 4 },
        { id: "S02", start_prompt: "Start 2", video_prompt: "Video 2", duration_seconds: 4 },
      ],
    });
    const synced = await runCliJson(["status", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState, "--sync"]);
    assert.equal(synced.code, 0, synced.stderr || synced.stdout);

    // 1. Create from local file + attach to S01,S02
    const c1 = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--kind", "prop", "--name", "Wall Lamp", "--file", img1Path, "--scenes", "S01,S02",
    ]);
    assert.equal(c1.code, 0, c1.stderr || c1.stdout);
    const node1 = c1.json.asset_node as { id: string; node_key: string; asset_id: string; scene_ids: string[] };
    assert.equal(node1.node_key, "asset_0");
    assert.deepEqual(node1.scene_ids, ["S01", "S02"]);

    // Retry same command -> same node ID, no duplicate upload
    const c1Retry = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--kind", "prop", "--name", "Wall Lamp", "--file", img1Path, "--scenes", "S01,S02",
    ]);
    assert.equal(c1Retry.code, 0, c1Retry.stderr || c1Retry.stdout);
    assert.equal((c1Retry.json.asset_node as { id: string }).id, node1.id);

    // 2. Create from existing asset_id
    const c2 = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--kind", "product", "--name", "Lamp Clone", "--asset", node1.asset_id, "--scenes", "S01",
    ]);
    assert.equal(c2.code, 0, c2.stderr || c2.stdout);
    assert.equal((c2.json.asset_node as { node_key: string }).node_key, "asset_1");

    // 3. Create prompt-only (background)
    const c3 = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--kind", "background", "--name", "Workshop", "--prompt", "Warm rustic electrical shop",
    ]);
    assert.equal(c3.code, 0, c3.stderr || c3.stdout);
    assert.equal((c3.json.asset_node as { asset_id: string | null }).asset_id, null);

    // 4. Swap image A -> B on node1 WITHOUT --scenes: while c2 still shares A, S01 & S02 keep A
    const swapped = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--node", node1.id, "--file", img2Path,
    ]);
    assert.equal(swapped.code, 0, swapped.stderr || swapped.stdout);
    const swappedNode = swapped.json.asset_node as { asset_id: string };
    assert.notEqual(swappedNode.asset_id, node1.asset_id);

    const gwSharedKeep = await adapter.getProject(projectId);
    const manifestSharedKeep = await readManifest(workspace);
    assert.equal(manifestSharedKeep.stateRevision, gwSharedKeep.state_revision);
    assert.deepEqual(
      manifestSharedKeep.scenes.find((s) => s.id === "S02")?.referenceAssetIds,
      [node1.asset_id],
    );
    assert.deepEqual(
      gwSharedKeep.scenes.find((s) => s.id === "S02")?.reference_asset_ids,
      [node1.asset_id],
    );

    // 4b. Now swap c2 (the last node holding A) from A -> B WITHOUT --scenes: both Gateway and manifest update A -> B
    const c2Swap = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--node", (c2.json.asset_node as { id: string }).id, "--file", img2Path,
    ]);
    assert.equal(c2Swap.code, 0, c2Swap.stderr || c2Swap.stdout);
    const gwAfterSwap = await adapter.getProject(projectId);
    const manifestAfterSwap = await readManifest(workspace);
    assert.equal(manifestAfterSwap.stateRevision, gwAfterSwap.state_revision);
    assert.deepEqual(
      manifestAfterSwap.scenes.find((s) => s.id === "S01")?.referenceAssetIds,
      [swappedNode.asset_id],
    );
    assert.deepEqual(
      gwAfterSwap.scenes.find((s) => s.id === "S01")?.reference_asset_ids,
      [swappedNode.asset_id],
    );
    assert.deepEqual(
      manifestAfterSwap.scenes.find((s) => s.id === "S02")?.referenceAssetIds,
      [swappedNode.asset_id],
    );
    assert.deepEqual(
      gwAfterSwap.scenes.find((s) => s.id === "S02")?.reference_asset_ids,
      [swappedNode.asset_id],
    );

    // 5. Reject unknown scene
    const badScene = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--node", node1.id, "--scenes", "S99",
    ]);
    assert.equal(badScene.code, 1);
    assert.equal((badScene.json.error as { code: string }).code, "scene_not_found");

    // 6. List nodes
    const listed = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState, "--list",
    ]);
    assert.equal(listed.code, 0, listed.stderr || listed.stdout);
    assert.equal((listed.json.asset_nodes as unknown[]).length, 3);

    // 7. Delete node1
    const deleted = await runCliJson([
      "asset-node", "--workspace", workspace, "--gateway", "mock", "--mock-state", mockState,
      "--delete", "--node", node1.id,
    ]);
    assert.equal(deleted.code, 0, deleted.stderr || deleted.stdout);
    assert.equal((deleted.json.asset_nodes as unknown[]).length, 2);

    const manifestAfter = await readManifest(workspace);
    assert.equal(Object.keys(manifestAfter.assetNodes ?? {}).length, 2);
    assert.ok(Object.keys(manifestAfter.idempotencyKeys).some((k) => k.startsWith("asset-node:")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
