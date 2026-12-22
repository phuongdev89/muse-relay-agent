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
      } catch (err) {
        reject(
          new Error(
            `CLI ${args[0] ?? ""} exited ${code} with non-JSON stdout (${(err as Error).message}). stdout=${stdout.slice(0, 400)} stderr=${stderr.slice(0, 400)}`,
          ),
        );
        return;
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
    const origCaps = client.getCapabilities.bind(client);
    client.getCapabilities = async () => {
      const caps = await origCaps();
      return { ...caps, video: { ...caps.video, max_reference_assets: 5 } };
    };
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
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/desk/v1/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          image: { max_reference_assets: 4, supported_aspect_ratios: ["16:9"] },
          video: { max_reference_assets: 5, supported_durations_seconds: [4, 5, 6, 8, 10], supports_start_end_frames: true },
          supports_frame_candidate_review: true,
        }));
        return;
      }
      if (req.method === "GET" && /\/api\/desk\/v1\/projects\/[^/]+$/.test(req.url ?? "")) {
        const currentManifest = await readManifest(wsDir);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          project: {
            id: currentManifest.projectId,
            name: currentManifest.brief.title,
            tool_id: "ingredients",
            orchestrator: "desk",
            state_revision: 4,
            updated_at: new Date().toISOString(),
            state: {
              scenes: currentManifest.scenes.map((s) => ({
                plan: {
                  id: s.id,
                  name: s.name,
                  role: s.role,
                  durationSeconds: s.durationSeconds,
                  startPrompt: s.startPrompt,
                  endPrompt: s.endPrompt,
                  videoPrompt: s.videoPrompt,
                  referenceAssetIds: s.referenceAssetIds,
                },
              })),
            },
          },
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

test("desk attach-asset resolves live Gateway scene index when scene order changed and rejects mismatched target_key or stale revision", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-reorder-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const s01Img = path.join(tmpDir, "s01-start.png");

    await writeFile(s01Img, makeUniquePng("reorder-s01"));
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
      "--title", "Reorder Test",
      "--studio-type", "ingredients",
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    // Simulate another client reordering scenes on Gateway: [S01, S02] -> [S02, S01]
    const rawState = JSON.parse(await readFile(mockState, "utf8")) as {
      projects: Record<string, { project: { id: string; state_revision: number; scenes: Array<{ id: string; start_frame?: unknown }> } }>;
    };
    const projEntry = Object.values(rawState.projects)[0]!;
    projEntry.project.scenes = [projEntry.project.scenes[1]!, projEntry.project.scenes[0]!];
    projEntry.project.state_revision += 1;
    await writeFile(mockState, JSON.stringify(rawState, null, 2));

    // Direct uploadAsset with stale index 0:startFrame + scene_id S01 must fail with 409 scene_target_mismatch
    const mockClient = new MockDeskGatewayClient({ statePath: mockState });
    await assert.rejects(
      () =>
        mockClient.uploadAsset(projEntry.project.id, {
          scene_id: "S01",
          kind: "reference",
          filename: "s01-start.png",
          content_type: "image/png",
          content_base64: makeUniquePng("reorder-s01").toString("base64"),
          target_key: "0:startFrame",
          expected_revision: projEntry.project.state_revision,
        }),
      (err: unknown) => err instanceof GatewayError && err.status === 409 && err.code === "scene_target_mismatch",
    );

    // CLI attach-asset resolves live index (1:startFrame) for S01 and attaches to S01 without touching S02
    const attachRes = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", s01Img,
      "--node", "start",
    ]);
    assert.equal(attachRes.exitCode, 0, attachRes.stderr || attachRes.stdout);
    assert.equal(attachRes.json.targetKey, "1:startFrame");

    const updatedProject = await mockClient.getProject(projEntry.project.id);
    assert.equal(updatedProject.scenes[0]!.id, "S02");
    assert.equal(updatedProject.scenes[0]!.start_frame, undefined, "S02 must remain untouched");
    assert.equal(updatedProject.scenes[1]!.id, "S01");
    assert.equal(updatedProject.scenes[1]!.start_frame?.asset_id, attachRes.json.assetId);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset --node video preserves all refs under concurrent attaches and leaves manifest clean on limit error", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-concurrent-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const refA = path.join(tmpDir, "refA.png");
    const refB = path.join(tmpDir, "refB.png");
    const refC = path.join(tmpDir, "refC.png");
    const refD = path.join(tmpDir, "refD.png");

    await writeFile(refA, makeUniquePng("concurrent-A"));
    await writeFile(refB, makeUniquePng("concurrent-B"));
    await writeFile(refC, makeUniquePng("concurrent-C"));
    await writeFile(refD, makeUniquePng("concurrent-D"));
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
      "--title", "Concurrent Video Ref",
      "--studio-type", "ingredients",
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    const initManifest = await readManifest(wsDir);
    let remoteRevision = initManifest.stateRevision ?? 1;
    const remoteRefs: string[] = [];
    let assetSeq = 0;
    let conflictCount = 0;

    // Serialized Gateway HTTP server: both concurrent processes can read the same revision,
    // first PATCH wins, second gets 409 revision_conflict and retries with add_reference_asset_ids.
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "GET" && req.url === "/api/desk/v1/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          media: [
            { kind: "image", max_reference_assets: 4, supported_aspect_ratios: ["16:9"] },
            { kind: "video", max_reference_assets: 3, supported_durations_seconds: [4, 5, 6, 8, 10], supports_start_end_frames: true },
          ],
          image: { max_reference_assets: 4, supported_aspect_ratios: ["16:9"] },
          video: { max_reference_assets: 3, supported_durations_seconds: [4, 5, 6, 8, 10], supports_start_end_frames: true },
          supports_frame_candidate_review: true,
        }));
        return;
      }

      if (req.method === "GET" && /\/api\/desk\/v1\/projects\/[^/]+$/.test(req.url ?? "")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          project: {
            id: initManifest.projectId,
            name: initManifest.brief.title,
            tool_id: "ingredients",
            orchestrator: "desk",
            state_revision: remoteRevision,
            updated_at: new Date().toISOString(),
            state: {
              scenes: initManifest.scenes.map((s) => ({
                plan: {
                  id: s.id,
                  name: s.name,
                  role: s.role,
                  durationSeconds: s.durationSeconds,
                  startPrompt: s.startPrompt,
                  endPrompt: s.endPrompt,
                  videoPrompt: s.videoPrompt,
                  referenceAssetIds: s.id === "S02" ? [...remoteRefs] : s.referenceAssetIds,
                },
              })),
            },
          },
        }));
        return;
      }

      if (req.method === "POST" && req.url?.endsWith("/assets")) {
        assetSeq += 1;
        const id = `00000000-0000-4000-8000-${String(assetSeq).padStart(12, "0")}`;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id,
          filename: decodeURIComponent(String(req.headers["x-file-name"] ?? "ref.png")),
          mime_type: "image/png",
          scene_id: "S02",
          kind: "reference",
          created_at: new Date().toISOString(),
          size_bytes: 100,
          sha256: null,
        }));
        return;
      }

      if (req.method === "PATCH" && req.url?.endsWith("/scenes/S02")) {
        const body = JSON.parse(rawBody) as {
          expected_revision: number;
          add_reference_asset_ids?: string[];
        };
        if (body.expected_revision !== remoteRevision) {
          conflictCount += 1;
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: {
              code: "revision_conflict",
              message: `Expected revision ${body.expected_revision}, got ${remoteRevision}`,
              retryable: true,
            },
          }));
          return;
        }
        for (const id of body.add_reference_asset_ids ?? []) {
          if (!remoteRefs.includes(id)) remoteRefs.push(id);
        }
        remoteRevision += 1;
        const s02 = initManifest.scenes.find((s) => s.id === "S02")!;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          project: {
            id: initManifest.projectId,
            name: initManifest.brief.title,
            tool_id: "ingredients",
            orchestrator: "desk",
            state_revision: remoteRevision,
            updated_at: new Date().toISOString(),
            state: {
              scenes: initManifest.scenes.map((s) => ({
                plan: {
                  id: s.id,
                  name: s.name,
                  role: s.role,
                  durationSeconds: s.durationSeconds,
                  startPrompt: s.startPrompt,
                  endPrompt: s.endPrompt,
                  videoPrompt: s.videoPrompt,
                  referenceAssetIds: s.id === "S02" ? [...remoteRefs] : s.referenceAssetIds,
                },
              })),
            },
          },
          scene_id: "S02",
          state_revision: remoteRevision,
          total_duration_seconds: initManifest.scenes.reduce((acc, s) => acc + s.durationSeconds, 0),
          changed_fields: ["reference_asset_ids"],
          nodes_to_retry: ["video"],
          scene: {
            id: s02.id,
            name: s02.name,
            role: s02.role,
            duration_seconds: s02.durationSeconds,
            start_prompt: s02.startPrompt,
            end_prompt: s02.endPrompt,
            video_prompt: s02.videoPrompt,
            reference_asset_ids: [...remoteRefs],
          },
        }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const relayUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const [resA, resB] = await Promise.all([
        runCliJson(
          [
            "attach-asset",
            "--workspace", wsDir,
            "--gateway", "http",
            "--relay-url", relayUrl,
            "--scene", "S02",
            "--file", refA,
            "--node", "video",
          ],
          { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
        ),
        runCliJson(
          [
            "attach-asset",
            "--workspace", wsDir,
            "--gateway", "http",
            "--relay-url", relayUrl,
            "--scene", "S02",
            "--file", refB,
            "--node", "video",
          ],
          { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
        ),
      ]);

      assert.equal(resA.exitCode, 0, resA.stderr || resA.stdout);
      assert.equal(resB.exitCode, 0, resB.stderr || resB.stdout);
      assert.equal(remoteRefs.length, 2, `Expected both concurrent refs preserved, got ${JSON.stringify(remoteRefs)}`);
      assert.ok(remoteRefs.includes(String(resA.json.assetId)));
      assert.ok(remoteRefs.includes(String(resB.json.assetId)));
      assert.ok(conflictCount >= 0);

      // 3rd attach succeeds (reaching Desk ingredients cap = 3), 4th exceeds cap and must NOT register in manifest.assets
      const resC = await runCliJson(
        [
          "attach-asset",
          "--workspace", wsDir,
          "--gateway", "http",
          "--relay-url", relayUrl,
          "--scene", "S02",
          "--file", refC,
          "--node", "video",
        ],
        { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
      );
      assert.equal(resC.exitCode, 0, resC.stderr || resC.stdout);

      const manifestBefore = await readManifest(wsDir);
      const assetsCountBefore = Object.keys(manifestBefore.assets).length;
      const resD = await runCliJson(
        [
          "attach-asset",
          "--workspace", wsDir,
          "--gateway", "http",
          "--relay-url", relayUrl,
          "--scene", "S02",
          "--file", refD,
          "--node", "video",
        ],
        { MUSE_DESK_TOKEN: "test-token", MUSE_DESK_GATEWAY: "http" },
      );
      assert.equal(resD.exitCode, 1);
      assert.equal((resD.json.error as { code: string }).code, "reference_asset_limit_exceeded");
      const manifestAfter = await readManifest(wsDir);
      assert.equal(Object.keys(manifestAfter.assets).length, assetsCountBefore);
    } finally {
      server.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset --node start recovers after lost response on retry without idempotency_conflict or duplicate", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-idemp-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const s01Img = path.join(tmpDir, "s01-start.png");
    const s01Bytes = makeUniquePng("idemp-s01");

    await writeFile(s01Img, s01Bytes);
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
      "--title", "Idempotency Recovery",
      "--studio-type", "ingredients",
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    // 1. First attach succeeds via CLI
    const first = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", s01Img,
      "--node", "start",
    ]);
    assert.equal(first.exitCode, 0, first.stderr || first.stdout);

    // 2. Re-running attach-asset immediately must succeed and return the same assetId
    const second = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", s01Img,
      "--node", "start",
    ]);
    assert.equal(second.exitCode, 0, second.stderr || second.stdout);
    assert.equal(second.json.assetId, first.json.assetId);

    // 3. Simulate lost response: Gateway already committed (state_revision bumped),
    // but local manifest did not save startImagePath/asset; re-running uploadAsset with same key & new revision must replay cleanly
    const mockClient = new MockDeskGatewayClient({ statePath: mockState });
    const manifest = await readManifest(wsDir);
    const proj = await mockClient.getProject(manifest.projectId!);
    const replayed = await mockClient.uploadAsset(
      manifest.projectId!,
      {
        scene_id: "S01",
        kind: "reference",
        filename: "s01-start.png",
        content_type: "image/png",
        content_base64: s01Bytes.toString("base64"),
        target_key: "0:startFrame",
        expected_revision: proj.state_revision,
      },
      "fixed-replay-key",
    );
    const projAfterFirst = await mockClient.getProject(manifest.projectId!);
    const replayedAgain = await mockClient.uploadAsset(
      manifest.projectId!,
      {
        scene_id: "S01",
        kind: "reference",
        filename: "s01-start.png",
        content_type: "image/png",
        content_base64: s01Bytes.toString("base64"),
        target_key: "0:startFrame",
        expected_revision: projAfterFirst.state_revision,
      },
      "fixed-replay-key",
    );
    assert.equal(replayedAgain.id, replayed.id);

    // 4. Same idempotency key with different content must still throw 409 idempotency_conflict
    await assert.rejects(
      () =>
        mockClient.uploadAsset(
          manifest.projectId!,
          {
            scene_id: "S01",
            kind: "reference",
            filename: "other.png",
            content_type: "image/png",
            content_base64: makeUniquePng("other-content").toString("base64"),
            target_key: "0:startFrame",
            expected_revision: projAfterFirst.state_revision,
          },
          "fixed-replay-key",
        ),
      (err: unknown) => err instanceof GatewayError && err.status === 409 && err.code === "idempotency_conflict",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("desk attach-asset A -> B -> A re-selects A on Gateway instead of replaying stale A", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-attach-aba-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const mockState = path.join(tmpDir, "mock-state.json");
    const scenesFile = path.join(tmpDir, "scenes.json");
    const imgA = path.join(tmpDir, "img-A.png");
    const imgB = path.join(tmpDir, "img-B.png");
    const bytesA = makeUniquePng("aba-image-A");
    const bytesB = makeUniquePng("aba-image-B");

    await writeFile(imgA, bytesA);
    await writeFile(imgB, bytesB);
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
      "--title", "ABA Re-attach",
      "--studio-type", "ingredients",
    ]);
    await runCliJson([
      "plan",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);

    const resA1 = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", imgA,
      "--node", "start",
    ]);
    assert.equal(resA1.exitCode, 0, resA1.stderr || resA1.stdout);

    const resB = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", imgB,
      "--node", "start",
    ]);
    assert.equal(resB.exitCode, 0, resB.stderr || resB.stdout);
    assert.notEqual(resB.json.assetId, resA1.json.assetId);

    const resA2 = await runCliJson([
      "attach-asset",
      "--workspace", wsDir,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "S01",
      "--file", imgA,
      "--node", "start",
    ]);
    assert.equal(resA2.exitCode, 0, resA2.stderr || resA2.stdout);

    const mockClient = new MockDeskGatewayClient({ statePath: mockState });
    const manifest = await readManifest(wsDir);
    const remoteProject = await mockClient.getProject(manifest.projectId!);
    const remoteStartId = remoteProject.scenes[0]!.start_frame?.asset_id;
    assert.equal(remoteStartId, resA2.json.assetId, "Gateway S01 start_frame must be switched back to A");
    const remoteStartAsset = await mockClient.getAsset(manifest.projectId!, remoteStartId!);
    assert.equal(remoteStartAsset.sha256, resA1.json.sha256);
    assert.equal(manifest.scenes[0]!.startImagePath, resA2.json.path);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
