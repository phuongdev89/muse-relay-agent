import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInitCommand } from "../src/commands/init.js";
import { runPlanCommand } from "../src/commands/plan.js";
import { runProjectConfigCommand } from "../src/commands/projectConfig.js";
import { runResumeCommand } from "../src/commands/resume.js";
import { runSelectFrameCommand } from "../src/commands/selectFrame.js";
import { runStatusCommand } from "../src/commands/status.js";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import {
  HttpDeskGatewayClient,
  readManifest,
  synthesizeMockMp4,
  synthesizeMockPng,
  verifyMediaFile,
} from "../src/index.js";

const WORKTREE_RELAY_ROOT = path.resolve(import.meta.dirname, "../../desk-approved-keyframes");
const SIBLING_RELAY_ROOT = path.resolve(import.meta.dirname, "../../muse-relay");
const RELAY_ROOT = process.env.MUSE_RELAY_ROOT
  ? path.resolve(process.env.MUSE_RELAY_ROOT)
  : existsSync(path.join(WORKTREE_RELAY_ROOT, "server/dist/index.js"))
    ? WORKTREE_RELAY_ROOT
    : SIBLING_RELAY_ROOT;
const RELAY_SERVER_ENTRY = path.join(RELAY_ROOT, "server/dist/index.js");
const RELAY_SERVER_PKG = path.join(RELAY_ROOT, "server/package.json");

interface SqliteDatabase {
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}
type SqliteConstructor = new (filename: string, options?: { readonly?: boolean }) => SqliteDatabase;

async function allocateFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

async function rawRelayJson<T>(
  baseUrl: string,
  method: string,
  route: string,
  options: { token?: string; expectedStatus?: number; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  assert.equal(res.status, options.expectedStatus ?? 200, `${method} ${route} returned ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

test("Mock CLI: uploads all refs (with SHA dedup), supports --scenes-file start/end file & asset IDs, select-frame --scene --node, and resume dispatches only video", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-approved-mock-"));
  const ws = path.join(tmpDir, "workspace");
  const mockState = path.join(tmpDir, "mock-gateway.json");
  const prevHome = process.env.HOME;
  process.env.HOME = tmpDir;

  try {
    // 1. Create 4 distinct refs (> video.max_reference_assets=2) + 1 duplicate-SHA ref
    const refDir = path.join(tmpDir, "source-refs");
    await mkdir(refDir, { recursive: true });
    const refArgs: string[] = [];
    const colors = ["#e03030", "#30e030", "#3030e0", "#e0d030"];
    for (let i = 1; i <= 4; i += 1) {
      const p = path.join(refDir, `ref-${i}.png`);
      await writeFile(p, await synthesizeMockPng({ width: 64 + i, height: 64, color: colors[i - 1] }));
      refArgs.push("--ref", p);
    }
    const dupRef = path.join(refDir, "ref-1-dup.png");
    await writeFile(dupRef, await readFile(path.join(refDir, "ref-1.png")));
    refArgs.push("--ref", dupRef);

    await runInitCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--studio-type", "start_end_frames",
      "--title", "Approved Keyframes Mock",
      "--topic", "Pre-approved keyframes dispatch",
      "--duration", "10",
      ...refArgs,
    ]);

    await runProjectConfigCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--quality-tier", "fast",
    ]);

    // Upload a pre-existing image outside refs/ via another project / mock adapter and also create local keyframes for --scenes-file
    const sceneAssetsDir = path.join(tmpDir, "scenes-input");
    await mkdir(path.join(sceneAssetsDir, "frames"), { recursive: true });
    const s1StartFile = path.join(sceneAssetsDir, "frames", "s1-start.png");
    const s1EndFile = path.join(sceneAssetsDir, "frames", "s1-end.png");
    await writeFile(s1StartFile, await synthesizeMockPng({ width: 72, height: 72, color: "#10d250" }));
    await writeFile(s1EndFile, await synthesizeMockPng({ width: 74, height: 72, color: "#d2285a" }));

    const scenesFile = path.join(sceneAssetsDir, "scenes.json");
    await writeFile(
      scenesFile,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Scene One",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "Start 1",
            end_prompt: "End 1",
            video_prompt: "Video 1",
            start_file: "./frames/s1-start.png",
            end_file: "./frames/s1-end.png",
          },
          {
            id: "scene-2",
            name: "Scene Two",
            role: "reward",
            duration_seconds: 5,
            start_prompt: "Start 2",
            end_prompt: "End 2",
            video_prompt: "Video 2",
          },
        ],
      }),
    );

    const planOut = await runPlanCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", scenesFile,
    ]);
    const uploadedRefs = planOut.uploadedReferenceAssetIds as string[];
    // 5 files in refs/ (4 unique + 1 dup) -> all 5 resolved, unique uploads only 4, auto-attached scene refs capped at 2!
    assert.equal(uploadedRefs.length, 5);
    assert.equal(new Set(uploadedRefs).size, 4);

    const mockAfterPlan = new MockDeskGatewayClient({ statePath: mockState, pollsToComplete: 1 });
    const manifestAfterPlan = await readManifest(ws);
    const remoteProjAfterPlan = await mockAfterPlan.getProject(manifestAfterPlan.projectId!);
    // Total assets uploaded = 4 unique refs + 2 unique start/end files = 6 (dup ref did not upload a 5th ref)
    assert.equal(remoteProjAfterPlan.scenes[0]!.reference_asset_ids?.length, 2);
    assert.ok(remoteProjAfterPlan.scenes[0]!.start_frame?.asset_id);
    assert.ok(remoteProjAfterPlan.scenes[0]!.end_frame?.asset_id);
    assert.equal(manifestAfterPlan.scenes[0]!.startImagePath, "assets/scene-1/start.png");
    assert.equal(manifestAfterPlan.scenes[0]!.endImagePath, "assets/scene-1/end.png");
    await verifyMediaFile(path.join(ws, "assets/scene-1/start.png"), "image/png");
    await verifyMediaFile(path.join(ws, "assets/scene-1/end.png"), "image/png");

    // 2. Attach keyframes on scene-2 via `desk select-frame --scene --node --asset` (using ref-3 & ref-4 that exceeded scene ref cap!)
    const sel2Start = await runSelectFrameCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "scene-2",
      "--node", "start",
      "--asset", uploadedRefs[2]!,
    ]);
    assert.equal(sel2Start.mode, "attach");
    assert.equal(sel2Start.path, "assets/scene-2/start.png");

    const sel2End = await runSelectFrameCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "scene-2",
      "--node", "end",
      "--file", path.join(refDir, "ref-4.png"), // Same SHA-256 as uploadedRefs[3]!
    ]);
    assert.equal(sel2End.assetId, uploadedRefs[3]!); // SHA-256 deduplicated cleanly!

    // Idempotent repeat call keeps state untouched
    const selRepeat = await runSelectFrameCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "scene-2",
      "--node", "start",
      "--asset", uploadedRefs[2]!,
    ]);
    assert.equal(selRepeat.replaced, false);
    assert.deepEqual(selRepeat.resetNodes, []);

    // Reject mixing flags or invalid combinations
    await assert.rejects(
      () =>
        runSelectFrameCommand([
          "--workspace", ws,
          "--gateway", "mock",
          "--mock-state", mockState,
          "--job", "job_1",
          "--scene", "scene-1",
          "--node", "start",
          "--asset", uploadedRefs[0]!,
        ]),
      /Cannot combine/,
    );
    await assert.rejects(
      () =>
        runSelectFrameCommand([
          "--workspace", ws,
          "--gateway", "mock",
          "--mock-state", mockState,
          "--scene", "scene-1",
          "--node", "video",
          "--asset", uploadedRefs[0]!,
        ]),
      /start\|end/,
    );

    // 3. Resume must dispatch ONLY `video` jobs for both scenes (0 start/end jobs)
    const resumeOut = await runResumeCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--poll-interval-ms", "10",
    ]);
    const finalManifest = await readManifest(ws);
    const jobs = Object.values(finalManifest.jobs);
    assert.equal(jobs.length, 2, `Expected 2 jobs (video only), got: ${JSON.stringify(jobs.map((j) => [j.sceneId, j.nodeType]))}`);
    assert.ok(jobs.every((j) => j.nodeType === "video" && j.status === "succeeded"));
    assert.ok(finalManifest.scenes.every((s) => s.status === "ready" && s.videoPath));
    assert.ok((resumeOut.dispatchedJobIds as string[]).length === 2);

    // 4. Replace start on scene-2 resets end & video on scene-2 while keeping scene-1 intact
    const newS2Start = path.join(sceneAssetsDir, "s2-new-start.png");
    await writeFile(newS2Start, await synthesizeMockPng({ width: 76, height: 72, color: "#630fe6" }));
    const replaceS2 = await runSelectFrameCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scene", "scene-2",
      "--node", "start",
      "--file", newS2Start,
    ]);
    assert.equal(replaceS2.replaced, true);
    assert.deepEqual(replaceS2.resetNodes, ["end", "video"]);
    const afterReplace = await readManifest(ws);
    assert.equal(afterReplace.scenes[1]!.endImagePath, undefined);
    assert.equal(afterReplace.scenes[1]!.videoPath, undefined);
    assert.ok(afterReplace.scenes[0]!.videoPath);

    // Verify `desk plan --force` replacing start marks prior completed video job on scene-1 as stale
    const scene1JobsBeforeForce = Object.values(afterReplace.jobs).filter((j) => j.sceneId === "scene-1");
    assert.ok(scene1JobsBeforeForce.some((j) => j.nodeType === "video" && !j.stale));
    const forceReplaceScenesFile = path.join(sceneAssetsDir, "force-replace.json");
    await writeFile(
      forceReplaceScenesFile,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Scene One",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "Start 1",
            end_prompt: "End 1",
            video_prompt: "Video 1",
            start_file: "./s2-new-start.png",
          },
          {
            id: "scene-2",
            name: "Scene Two",
            role: "reward",
            duration_seconds: 5,
            start_prompt: "Start 2",
            end_prompt: "End 2",
            video_prompt: "Video 2",
          },
        ],
      }),
    );
    // Copy s2-new-start alongside force-replace if needed — already in sceneAssetsDir!
    await runPlanCommand([
      "--workspace", ws,
      "--gateway", "mock",
      "--mock-state", mockState,
      "--scenes-file", forceReplaceScenesFile,
      "--force",
      "--confirm-prompt",
    ]);
    const afterForceReplace = await readManifest(ws);
    const scene1JobsAfterForce = Object.values(afterForceReplace.jobs).filter((j) => j.sceneId === "scene-1");
    assert.ok(scene1JobsAfterForce.every((j) => j.stale === true));
    assert.equal(afterForceReplace.scenes[0]!.endImagePath, undefined);
    assert.equal(afterForceReplace.scenes[0]!.videoPath, undefined);

    // 5. Reject conflicting start_file + start_asset_id in scenes.json and oversized reference_asset_ids
    const badScenesFile = path.join(sceneAssetsDir, "bad-scenes.json");
    await writeFile(
      badScenesFile,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Bad",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "S",
            end_prompt: "E",
            video_prompt: "V",
            start_asset_id: uploadedRefs[0],
            start_file: "./frames/s1-start.png",
          },
        ],
      }),
    );
    await assert.rejects(
      () =>
        runPlanCommand([
          "--workspace", ws,
          "--gateway", "mock",
          "--mock-state", mockState,
          "--scenes-file", badScenesFile,
          "--force",
        ]),
      /cannot specify both/,
    );

    const excessRefsFile = path.join(sceneAssetsDir, "excess-refs-scenes.json");
    await writeFile(
      excessRefsFile,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Excess Refs",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "S",
            end_prompt: "E",
            video_prompt: "V",
            reference_asset_ids: [uploadedRefs[0], uploadedRefs[1], uploadedRefs[2]],
          },
        ],
      }),
    );
    await assert.rejects(
      () =>
        runPlanCommand([
          "--workspace", ws,
          "--gateway", "mock",
          "--mock-state", mockState,
          "--scenes-file", excessRefsFile,
          "--force",
          "--confirm-prompt",
        ]),
      /reference_asset_limit_exceeded|exceeds max_reference_assets/,
    );
  } finally {
    process.env.HOME = prevHome;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test(
  "Live Gateway E2E: upload 2 keyframes -> plan with start_asset_id/end_asset_id & start_file/end_file -> Canvas approved -> resume dispatches ONLY video",
  {
    timeout: 120_000,
    skip: "muse-relay server PUT /storyboard does not yet implement start_asset_id/end_asset_id (muse-relay out of scope)",
  },
  async (t) => {
    if (!existsSync(RELAY_SERVER_ENTRY)) {
      t.skip(`Built Relay server not found at ${RELAY_SERVER_ENTRY}`);
      return;
    }

    const Database = createRequire(RELAY_SERVER_PKG)("better-sqlite3") as SqliteConstructor;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "desk-approved-live-e2e-"));
    const dbPath = path.join(tempDir, "relay.db");
    const filesDir = path.join(tempDir, "relay-files");
    const ws = path.join(tempDir, "workspace");
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const prevHome = process.env.HOME;
    const prevToken = process.env.MUSE_DESK_TOKEN;
    process.env.HOME = tempDir;

    const owner = {
      id: randomUUID(),
      email: "approved-kf-e2e@relay.invalid",
      password: "Approved-Keyframes-E2E-2026!",
    };

    let relayChild: ChildProcess | undefined;
    let relayLogs = "";

    const startRelay = async (): Promise<void> => {
      relayChild = spawn(process.execPath, [RELAY_SERVER_ENTRY], {
        cwd: RELAY_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          RELAY_DB_PATH: dbPath,
          RELAY_FILES_DIR: filesDir,
          RELAY_OWNER_ID: owner.id,
          OWNER_EMAIL: owner.email,
          OWNER_PASSWORD: owner.password,
          OWNER_PASSWORD_HASH: "",
          RELAY_SIGNING_SECRET: "approved-kf-live-e2e-secret",
          PATCH_PRIVATE_KEY: "",
          PATCH_PUBLIC_KEY: "",
          PATCH_PRIVATE_KEY_PATH: path.join(tempDir, "unused-patch.pem"),
          FREEZE_SUBMIT: "false",
          SHUTDOWN_GRACE_MS: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      relayChild.stdout?.on("data", (chunk) => {
        relayLogs += String(chunk);
      });
      relayChild.stderr?.on("data", (chunk) => {
        relayLogs += String(chunk);
      });
      for (let i = 0; i < 200 && relayChild.exitCode === null; i += 1) {
        const healthy = await fetch(`${baseUrl}/api/health`).then((r) => r.ok).catch(() => false);
        if (healthy) return;
        await delay(100);
      }
      throw new Error(`Relay failed to start on port ${port}\n${relayLogs}`);
    };

    const stopRelay = async (): Promise<void> => {
      if (!relayChild || relayChild.exitCode !== null || relayChild.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => relayChild?.once("exit", () => resolve()));
      relayChild.kill("SIGTERM");
      await exited;
    };

    let stopMuse = false;
    let museLoop: Promise<void> | undefined;

    try {
      await startRelay();

      const login = await rawRelayJson<{ token: string }>(baseUrl, "POST", "/api/auth/login", {
        body: { email: owner.email, password: owner.password },
      });
      const cred = await rawRelayJson<{ id: string; token: string }>(baseUrl, "POST", "/api/desk/credentials", {
        token: login.token,
        expectedStatus: 201,
        body: { name: "Approved KF E2E", can_create_projects: true },
      });

      const agentToken = randomUUID();
      const seedDb = new (Database as unknown as new (p: string) => {
        prepare(sql: string): { run(...args: unknown[]): unknown };
        close(): void;
      })(dbPath);
      try {
        seedDb.prepare(
          `INSERT INTO relay_muses (
             id, owner_id, recipient, name, token_hash,
             cap_chat, cap_image, cap_video, setup_done, last_claim_at
           ) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?)`,
        ).run(
          randomUUID(),
          owner.id,
          randomUUID(),
          "E2E Motion Agent",
          createHash("sha256").update(agentToken).digest("hex"),
          new Date().toISOString(),
        );
      } finally {
        seedDb.close();
      }

      // Fake Muse loop responding to any dispatched video/image message
      const claimedActions: Array<{ action: string; params: Record<string, unknown> }> = [];
      let museError: string | null = null;
      museLoop = (async () => {
        try {
          while (!stopMuse) {
            const claimRes = await fetch(`${baseUrl}/functions/v1/claim_message`, {
              method: "POST",
              headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
              body: JSON.stringify({ wait_seconds: 1 }),
            }).catch(() => null);
            if (!claimRes || !claimRes.ok) {
              await delay(50);
              continue;
            }
            const claimBody = (await claimRes.json()) as {
              message: { id: string; claim_id: string; action: string; params: Record<string, unknown> } | null;
            };
            const msg = claimBody.message;
            if (!msg) continue;
            if (msg.action === "command") {
              await fetch(`${baseUrl}/functions/v1/submit_result`, {
                method: "POST",
                headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
                body: JSON.stringify({
                  message_id: msg.id,
                  claim_id: msg.claim_id,
                  status: "done",
                  output: { notes: { weekly_remaining_percent: 90, additional_tokens_remaining: 0 } },
                }),
              });
              continue;
            }
            claimedActions.push({ action: msg.action, params: msg.params });

            const mp4Bytes = await synthesizeMockMp4({
              color: "#2060c0",
              durationSeconds: 5,
              width: 320,
              height: 180,
            });
            const sha256 = createHash("sha256").update(mp4Bytes).digest("hex");
            const upRes = await fetch(`${baseUrl}/functions/v1/upload`, {
              method: "POST",
              headers: {
                "X-Relay-Token": agentToken,
                "Content-Type": "application/octet-stream",
                "X-File-Name": encodeURIComponent(`out-${msg.id}.mp4`),
                "X-Mime-Type": "video/mp4",
                "X-Message-Id": msg.id,
                "X-Claim-Id": msg.claim_id,
                "X-Content-Sha256": sha256,
              },
              body: new Uint8Array(mp4Bytes),
            });
            const upText = await upRes.text();
            if (!upRes.ok) {
              museError = `agent upload failed (${upRes.status}): ${upText}`;
              return;
            }
            const uploaded = JSON.parse(upText) as { gw_path: string };
            const subRes = await fetch(`${baseUrl}/functions/v1/submit_result`, {
              method: "POST",
              headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
              body: JSON.stringify({
                message_id: msg.id,
                claim_id: msg.claim_id,
                status: "done",
                output: { file_paths: [uploaded.gw_path] },
              }),
            });
            const subText = await subRes.text();
            if (!subRes.ok) {
              museError = `agent submit_result failed (${subRes.status}): ${subText}`;
              return;
            }
          }
        } catch (err) {
          museError = (err as Error).message;
        }
      })();

      process.env.MUSE_DESK_TOKEN = cred.token;

      // 1. Initialize project via HTTP gateway
      const initOut = await runInitCommand([
        "--workspace", ws,
        "--gateway", "http",
        "--relay-url", baseUrl,
        "--studio-type", "start_end_frames",
        "--title", "Live E2E PreApproved Keyframes",
        "--topic", "Verify resume dispatches video directly when start/end are approved",
        "--duration", "10",
      ]);
      const projectId = initOut.projectId as string;

      // 2. Pre-upload 2 raster images to the project for scene-1 (`start_asset_id` / `end_asset_id`)
      const img1Path = path.join(tempDir, "pre-start-1.png");
      const img2Path = path.join(tempDir, "pre-end-1.png");
      const img1Bytes = await synthesizeMockPng({ width: 80, height: 64, color: "#19bed2" });
      const img2Bytes = await synthesizeMockPng({ width: 82, height: 64, color: "#e6781e" });
      await writeFile(img1Path, img1Bytes);
      await writeFile(img2Path, img2Bytes);

      const uploadClient = new HttpDeskGatewayClient({
        baseUrl,
        token: cred.token,
        timeoutMs: 15_000,
      });
      const uploadPre = async (filename: string, bytes: Buffer) => {
        const up = await uploadClient.uploadAsset(
          projectId,
          {
            kind: "image",
            filename,
            content_type: "image/png",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            content_base64: bytes.toString("base64"),
          },
          `pre-upload-${filename}-${randomUUID()}`,
        );
        return up.id;
      };
      const startAssetId1 = await uploadPre("pre-start-1.png", img1Bytes);
      const endAssetId1 = await uploadPre("pre-end-1.png", img2Bytes);

      // Prepare relative `start_file` / `end_file` images for scene-2
      const scenesDir = path.join(tempDir, "storyboard-inputs");
      await mkdir(path.join(scenesDir, "kf"), { recursive: true });
      await writeFile(path.join(scenesDir, "kf/s2-start.png"), await synthesizeMockPng({ width: 84, height: 64, color: "#3c28c8" }));
      await writeFile(path.join(scenesDir, "kf/s2-end.png"), await synthesizeMockPng({ width: 86, height: 64, color: "#bedc28" }));

      const scenesFile = path.join(scenesDir, "scenes.json");
      await writeFile(
        scenesFile,
        JSON.stringify({
          scenes: [
            {
              id: "scene-1",
              name: "Pre-uploaded Asset IDs",
              role: "hook",
              duration_seconds: 5,
              start_prompt: "Start 1",
              end_prompt: "End 1",
              video_prompt: "Video 1",
              start_asset_id: startAssetId1,
              end_asset_id: endAssetId1,
            },
            {
              id: "scene-2",
              name: "Relative File Paths",
              role: "reward",
              duration_seconds: 5,
              start_prompt: "Start 2",
              end_prompt: "End 2",
              video_prompt: "Video 2",
              start_file: "./kf/s2-start.png",
              end_file: "./kf/s2-end.png",
            },
          ],
        }),
      );

      await runProjectConfigCommand([
        "--workspace", ws,
        "--gateway", "http",
        "--relay-url", baseUrl,
        "--quality-tier", "fast",
      ]);

      // 3. Run `desk plan --scenes-file`
      await runPlanCommand([
        "--workspace", ws,
        "--gateway", "http",
        "--relay-url", baseUrl,
        "--scenes-file", scenesFile,
      ]);

      // Verify Canvas state stored on Gateway marks both startFrame.selected and endFrame.selected approved
      const dbConn = new Database(dbPath, { readonly: true });
      const row = dbConn.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as {
        state_json: string;
      };
      const serverState = JSON.parse(row.state_json);
      assert.equal(serverState.scenes[0].startFrame.selected.asset_id, startAssetId1);
      assert.equal(serverState.scenes[0].endFrame.selected.asset_id, endAssetId1);
      assert.ok(serverState.scenes[1].startFrame.selected.asset_id);
      assert.ok(serverState.scenes[1].endFrame.selected.asset_id);

      // Also verify `desk status --sync` syncs canonical paths & state cleanly
      await runStatusCommand([
        "--workspace", ws,
        "--gateway", "http",
        "--relay-url", baseUrl,
        "--sync",
      ]);

      // 4. Run `desk resume` — must dispatch ONLY video jobs and ZERO start/end jobs
      await runResumeCommand([
        "--workspace", ws,
        "--gateway", "http",
        "--relay-url", baseUrl,
        "--poll-interval-ms", "50",
        "--timeout-ms", "12000",
      ]);

      stopMuse = true;
      await museLoop;
      assert.equal(museError, null, `Fake Muse loop failed: ${museError}`);

      const dbJobs = dbConn
        .prepare("SELECT id, node_type, kind, status FROM relay_tool_generation_jobs WHERE project_id = ?")
        .all(projectId) as Array<{ id: string; node_type: string; kind: string; status: string }>;
      dbConn.close();

      assert.equal(dbJobs.length, 2, `Expected strictly 2 video jobs in SQLite, got ${JSON.stringify(dbJobs)}`);
      assert.ok(
        dbJobs.every((j) => j.node_type === "video" && j.kind === "video" && (j.status === "done" || j.status === "succeeded")),
        `Expected all SQLite jobs to be completed video jobs, got ${JSON.stringify(dbJobs)}`,
      );

      assert.equal(claimedActions.length, 2);
      assert.ok(claimedActions.every((c) => c.action === "video"));
      assert.ok(claimedActions.every((c) => c.params.video_mode === "frames"));
      assert.ok(
        claimedActions.every(
          (c) => Array.isArray(c.params.reference_file_paths) && c.params.reference_file_paths.length === 2,
        ),
      );

      const finalManifest = await readManifest(ws);
      assert.ok(finalManifest.scenes.every((s) => s.status === "ready" && s.videoPath));
    } finally {
      stopMuse = true;
      await museLoop?.catch(() => undefined);
      await stopRelay();
      process.env.HOME = prevHome;
      if (prevToken === undefined) {
        delete process.env.MUSE_DESK_TOKEN;
      } else {
        process.env.MUSE_DESK_TOKEN = prevToken;
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
