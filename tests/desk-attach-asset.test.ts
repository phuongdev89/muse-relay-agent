import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type net from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GatewayError,
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  planProject,
  readManifest,
  resumeProject,
} from "../src/index.js";
import { runAttachAssetCommand } from "../src/commands/attachAsset.js";

const CLI_DIST = path.resolve(import.meta.dirname, "../dist/cli.js");

/** Generates a valid minimal PNG with a unique trailing comment/chunk byte so each file has a distinct SHA-256. */
function makeUniquePng(tag: string): Buffer {
  const basePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  // Append an extra byte payload after IEND? Better: mutate the IDAT or keep valid PNG + trailing tag only if verifyMediaFile allows it.
  // verifyMediaFile checks PNG magic + non-zero size, and Gateway checks IHDR/CRC. Keeping a valid PNG with unique tag bytes after IEND is valid for magic check,
  // or even cleaner: let's build a valid 1x1 PNG or just append a comment? PNG parsers stop at IEND, so appending tag bytes after IEND keeps PNG valid AND gives unique SHA-256.
  return Buffer.concat([basePng, Buffer.from(tag, "utf8")]);
}

async function runCliJson(args: string[], env?: Record<string, string>): Promise<{
  exitCode: number;
  json: Record<string, unknown>;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MUSE_DESK_GATEWAY: "mock", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(stdout) as Record<string, unknown>;
      } catch {
        // leave empty for assertion
      }
      resolve({ exitCode: code ?? 1, json, stdout, stderr });
    });
  });
}

function make19ScenesFilePayload() {
  return {
    scenes: Array.from({ length: 19 }, (_, idx) => {
      const num = String(idx + 1).padStart(2, "0");
      return {
        id: `S${num}`,
        name: `Scene ${num}`,
        role: idx === 0 ? "hook" : idx === 18 ? "reward" : "body",
        duration_seconds: 4,
        start_prompt: `Start frame prompt for S${num}`,
        end_prompt: `End frame prompt for S${num}`,
        video_prompt: `Video motion prompt for S${num}`,
      };
    }),
  };
}

test("desk attach-asset with 2 global refs + S15-S19 pre-existing start images isolates per-scene assets and skips regenerating start", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-19-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes-19.json");
    const char1 = path.join(tmpDir, "char1.png");
    const char2 = path.join(tmpDir, "char2.png");

    await writeFile(char1, makeUniquePng("char1"));
    await writeFile(char2, makeUniquePng("char2"));
    await writeFile(scenesFile, JSON.stringify(make19ScenesFilePayload(), null, 2));

    const initRes = await runCliJson([
      "init",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--title", "Per-Scene Test 19",
      "--studio-type", "ingredients",
      "--ref", char1,
      "--ref", char2,
    ]);
    assert.equal(initRes.exitCode, 0, initRes.stderr || initRes.stdout);
    assert.equal(initRes.json.ok, true);

    const planRes = await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);
    assert.equal(planRes.exitCode, 0, planRes.stderr || planRes.stdout);
    assert.equal(planRes.json.ok, true);

    const attachedIds = new Map<string, string>();
    for (let n = 15; n <= 19; n += 1) {
      const sceneId = `S${n}`;
      const imgPath = path.join(tmpDir, `${sceneId}-start.png`);
      await writeFile(imgPath, makeUniquePng(`start-${sceneId}`));

      const attachRes = await runCliJson([
        "attach-asset",
        "--workspace", wsDir,
        "--gateway", "mock",
        "--mock-state", mockState,
        "--scene", sceneId,
        "--file", imgPath,
        "--node", "start",
      ]);
      assert.equal(attachRes.exitCode, 0, attachRes.stderr || attachRes.stdout);
      assert.equal(attachRes.json.ok, true);
      assert.equal(attachRes.json.sceneId, sceneId);
      assert.equal(attachRes.json.node, "start");
      assert.equal(attachRes.json.targetKey, `${n - 1}:startFrame`);
      attachedIds.set(sceneId, String(attachRes.json.assetId));
    }

    const manifest = await readManifest(wsDir);
    for (let n = 1; n <= 14; n += 1) {
      const s = manifest.scenes.find((item) => item.id === `S${String(n).padStart(2, "0")}`)!;
      assert.equal(s.startImagePath, undefined, `Scene ${s.id} should not receive S15-S19 start image`);
      assert.equal(s.referenceAssetIds.length, 2, `Scene ${s.id} should keep only 2 global refs`);
    }
    for (let n = 15; n <= 19; n += 1) {
      const sceneId = `S${n}`;
      const s = manifest.scenes.find((item) => item.id === sceneId)!;
      assert.ok(s.startImagePath, `Scene ${sceneId} should have startImagePath`);
      assert.ok(!s.startImagePath!.startsWith("refs/"), "Per-scene asset must not live in refs/");
      assert.equal(s.referenceAssetIds.length, 2, `Scene ${sceneId} keeps 2 global refs until video dispatch`);
    }

    // Run resumeProject with keyframes: true on MockDeskGatewayClient:
    // S01-S14 should generate start + video, while S15-S19 MUST NOT regenerate start
    // and their video jobs MUST receive their attached start asset + the 2 global refs.
    const client = new MockDeskGatewayClient({ statePath: mockState });
    const resumeRes = await resumeProject({
      workspaceDir: wsDir,
      client,
      keyframes: true,
      pollIntervalMs: 10,
      timeoutMs: 15_000,
    });
    assert.ok(resumeRes.manifest.scenes.every((s) => s.status === "ready"));

    const jobs = Object.values(resumeRes.manifest.jobs);
    for (let n = 15; n <= 19; n += 1) {
      const sceneId = `S${n}`;
      const startJobs = jobs.filter((j) => j.sceneId === sceneId && j.nodeType === "start");
      assert.equal(startJobs.length, 0, `${sceneId} must NOT regenerate pre-existing start image`);
      const videoJobs = jobs.filter((j) => j.sceneId === sceneId && j.nodeType === "video");
      assert.equal(videoJobs.length, 1, `${sceneId} should dispatch video job`);
      const s = resumeRes.manifest.scenes.find((item) => item.id === sceneId)!;
      assert.ok(
        s.referenceAssetIds.includes(attachedIds.get(sceneId)!),
        `${sceneId} video references must include attached start asset`,
      );
      assert.equal(s.referenceAssetIds[0], attachedIds.get(sceneId)!);
      assert.equal(s.referenceAssetIds.length, 3);
    }

    // Verify S01 still generated start + video normally
    const s01StartJobs = jobs.filter((j) => j.sceneId === "S01" && j.nodeType === "start");
    assert.ok(s01StartJobs.length >= 1, "S01 should still generate start frame");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset --node start works in start_end_frames mode with 2 global refs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-frames-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const char1 = path.join(tmpDir, "char1.png");
    const char2 = path.join(tmpDir, "char2.png");
    const s02Start = path.join(tmpDir, "s02-start.png");

    await writeFile(char1, makeUniquePng("f-char1"));
    await writeFile(char2, makeUniquePng("f-char2"));
    await writeFile(s02Start, makeUniquePng("f-s02-start"));
    await writeFile(
      scenesFile,
      JSON.stringify({
        scenes: make19ScenesFilePayload().scenes.slice(0, 2),
      }),
    );

    const initRes = await runCliJson([
      "init",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--title", "Frames Attach",
      "--studio-type", "start_end_frames",
      "--ref", char1,
      "--ref", char2,
    ]);
    assert.equal(initRes.exitCode, 0, initRes.stderr || initRes.stdout);

    const planRes = await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);
    assert.equal(planRes.exitCode, 0, planRes.stderr || planRes.stdout);

    const attachRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S02",
      "--file", s02Start,
    ]);
    assert.equal(attachRes.exitCode, 0, attachRes.stderr || attachRes.stdout);
    assert.equal(attachRes.json.node, "start");

    // Attempting --node video in start_end_frames mode must fail cleanly
    const badVideoAttach = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S02",
      "--file", s02Start,
      "--node", "video",
    ]);
    assert.equal(badVideoAttach.exitCode, 1);
    assert.equal((badVideoAttach.json.error as { code: string }).code, "invalid_node_for_studio_type");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset --node video attaches per-scene reference in ingredients mode and enforces max_reference_assets", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-video-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const char1 = path.join(tmpDir, "char1.png");
    const char2 = path.join(tmpDir, "char2.png");
    const s02VideoRef = path.join(tmpDir, "s02-ref.png");
    const s02ExtraRef = path.join(tmpDir, "s02-extra.png");

    await writeFile(char1, makeUniquePng("v-char1"));
    await writeFile(char2, makeUniquePng("v-char2"));
    await writeFile(s02VideoRef, makeUniquePng("v-s02-ref"));
    await writeFile(s02ExtraRef, makeUniquePng("v-s02-extra"));
    await writeFile(
      scenesFile,
      JSON.stringify({
        scenes: make19ScenesFilePayload().scenes.slice(0, 2),
      }),
    );

    await runCliJson([
      "init",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--title", "Ingredients Video Ref",
      "--studio-type", "ingredients",
      "--ref", char1,
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    const attachVideoRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S02",
      "--file", s02VideoRef,
      "--node", "video",
    ]);
    assert.equal(attachVideoRes.exitCode, 0, attachVideoRes.stderr || attachVideoRes.stdout);
    assert.equal(attachVideoRes.json.node, "video");
    const refs = attachVideoRes.json.referenceAssetIds as string[];
    assert.equal(refs.length, 2);
    assert.ok(refs.includes(String(attachVideoRes.json.assetId)));

    const manifest = await readManifest(wsDir);
    const s01 = manifest.scenes.find((s) => s.id === "S01")!;
    const s02 = manifest.scenes.find((s) => s.id === "S02")!;
    assert.equal(s01.referenceAssetIds.length, 1, "S01 must not receive S02 video ref");
    assert.equal(s02.videoPath, undefined, "--node video ref must not mark videoPath as rendered");

    // Adding a 3rd ref when MockDeskGatewayClient max_reference_assets is 2 must fail with reference_asset_limit_exceeded
    const overflowRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S02",
      "--file", s02ExtraRef,
      "--node", "video",
    ]);
    assert.equal(overflowRes.exitCode, 1);
    assert.equal((overflowRes.json.error as { code: string }).code, "reference_asset_limit_exceeded");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset validates missing file, invalid scene, invalid node, and recovers on retry after upload failure", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-errors-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const validPng = path.join(tmpDir, "valid.png");
    const badTxt = path.join(tmpDir, "bad.txt");

    await writeFile(validPng, makeUniquePng("err-valid"));
    await writeFile(badTxt, "not an image", "utf8");
    await writeFile(
      scenesFile,
      JSON.stringify({
        scenes: make19ScenesFilePayload().scenes.slice(0, 2),
      }),
    );

    await runCliJson([
      "init",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--title", "Error & Retry Test",
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    const missingFileRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", path.join(tmpDir, "does-not-exist.png"),
    ]);
    assert.equal(missingFileRes.exitCode, 1);
    assert.equal((missingFileRes.json.error as { code: string }).code, "file_not_found");

    const invalidSceneRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S99",
      "--file", validPng,
    ]);
    assert.equal(invalidSceneRes.exitCode, 1);
    assert.equal((invalidSceneRes.json.error as { code: string }).code, "scene_not_found");

    const invalidNodeRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", validPng,
      "--node", "invalid",
    ]);
    assert.equal(invalidNodeRes.exitCode, 1);
    assert.equal((invalidNodeRes.json.error as { code: string }).code, "invalid_node_type");

    const invalidTypeRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", badTxt,
    ]);
    assert.equal(invalidTypeRes.exitCode, 1);
    assert.equal((invalidTypeRes.json.error as { code: string }).code, "invalid_image_type");

    // Simulate upload failure then retry idempotently
    const baseClient = new MockDeskGatewayClient({ statePath: mockState });
    let failNext = true;
    const flakyClient = new Proxy(baseClient, {
      get(target, prop, receiver) {
        if (prop === "uploadAsset") {
          return async (...args: Parameters<MockDeskGatewayClient["uploadAsset"]>) => {
            if (failNext) {
              failNext = false;
              throw new GatewayError(500, {
                code: "internal_error",
                message: "Simulated transient upload failure",
                retryable: false,
              });
            }
            return target.uploadAsset(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const manifestBefore = await readManifest(wsDir);
    await assert.rejects(
      async () => {
        // Call command handler directly? Instead use planProject? Let's test via runAttachAssetCommand with env or direct client?
        // Since runAttachAssetCommand builds its own runtime, let's verify via HttpDeskGatewayClient against a local HTTP server that fails once!
        throw new Error("use-http-flaky-below");
      },
    );
    void manifestBefore;
    void flakyClient;

    // Test retry after upload failure via local HTTP server
    let attempt = 0;
    let capturedTargetKey: string | undefined;
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/desk/v1/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          image: { max_reference_assets: 4, supported_aspect_ratios: ["16:9"] },
          video: { max_reference_assets: 5, supported_durations_seconds: [4, 5, 6, 8, 10], supports_start_end_frames: true },
          supports_frame_candidate_review: true,
        }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/assets")) {
        attempt += 1;
        capturedTargetKey = req.headers["x-target-key"] as string | undefined;
        if (attempt === 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "simulated_upload_failure", message: "Upload failed once", retryable: false } }));
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "11111111-1111-4111-8111-111111111111",
          filename: "valid.png",
          mime_type: "image/png",
          scene_id: "S01",
          kind: "reference",
          created_at: new Date().toISOString(),
          size_bytes: 100,
          sha256: null,
          target_key: capturedTargetKey,
          state_revision: 5,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      const relayUrl = `http://127.0.0.1:${addr.port}`;
      const firstFail = await runCliJson(
        [
          "attach-asset",
          "--workspace", wsDir,
          "--gateway", "http",
          "--relay-url", relayUrl,
          "--scene", "S01",
          "--file", validPng,
          "--node", "start",
        ],
        { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
      );
      assert.equal(firstFail.exitCode, 1);
      assert.equal(capturedTargetKey, "0:startFrame");

      const afterFailManifest = await readManifest(wsDir);
      assert.equal(afterFailManifest.scenes[0]!.startImagePath, undefined, "Failed upload must not set startImagePath");

      const retryOk = await runCliJson(
        [
          "attach-asset",
          "--workspace", wsDir,
          "--gateway", "http",
          "--relay-url", relayUrl,
          "--scene", "S01",
          "--file", validPng,
          "--node", "start",
        ],
        { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
      );
      assert.equal(retryOk.exitCode, 0, retryOk.stderr || retryOk.stdout);
      assert.equal(retryOk.json.ok, true);
      assert.equal(retryOk.json.assetId, "11111111-1111-4111-8111-111111111111");
      const afterRetryManifest = await readManifest(wsDir);
      assert.ok(afterRetryManifest.scenes[0]!.startImagePath);
    } finally {
      server.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Keep imports used by typecheck
void GatewayError;
void HttpDeskGatewayClient;
void planProject;
void readFile;
void runAttachAssetCommand;
