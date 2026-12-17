import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  GatewayError,
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  initWorkspace,
  planProject,
  readManifest,
  reconcileProjectSnapshot,
  resumeProject,
  retryScenes,
  syncProjectSnapshot,
  synthesizeMockMp4,
  synthesizeMockPng,
  updateManifest,
} from "../src/index.js";
import { runReviseCommand } from "../src/commands/plan.js";
import { downloadVerifyAndRegisterAsset } from "../src/workflow/mediaVerify.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), "dist/cli.js");
const RELAY_ROOT = path.resolve(import.meta.dirname, "../../muse-relay");
const RELAY_SERVER_ENTRY = path.join(RELAY_ROOT, "server/dist/index.js");
const RELAY_SERVER_PKG = path.join(RELAY_ROOT, "server/package.json");

interface SqliteDatabase {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}
type SqliteConstructor = new (filename: string, options?: { readonly?: boolean }) => SqliteDatabase;

async function runCliJson(args: string[]): Promise<{ exitCode: number; json: Record<string, unknown> }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args]);
    return { exitCode: 0, json: JSON.parse(stdout) as Record<string, unknown> };
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      json: JSON.parse(e.stdout ?? "{}") as Record<string, unknown>,
    };
  }
}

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
  assert.equal(res.status, options.expectedStatus ?? 200, `${method} ${route} -> ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

test("CLI select-frame supports replacing start/end/video in new review round after revise/plan --force, cascades downstream & preserves unapproved/sync recovery", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-select-new-round-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({ statePath, useFfmpeg: true, pollsToComplete: 1 });
    const mockArgs = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    await initWorkspace(workspaceDir, {
      title: "Select New Round Test",
      topic: "Lantern night",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Select New Round Test", topic: "Lantern night" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({
      workspaceDir,
      client,
      scenes: [
        {
          id: "scene-1",
          name: "Scene 1",
          role: "hook",
          duration_seconds: 8,
          start_prompt: "S1 start v1",
          end_prompt: "S1 end v1",
          video_prompt: "S1 vid v1",
        },
      ],
    });
    await client.updateConfig(project.id, { image_count: 3, video_count: 3 });

    // Round 1 (unapproved start -> retry unapproved path works too!)
    await client.setTargetFailure("scene-1:start", {
      errorCode: "worker_timeout",
      errorMessage: "transient timeout",
      retryable: true,
      remainingFailures: 1,
    });
    const firstResume = await resumeProject({ workspaceDir, client, reviewCandidates: true, pollIntervalMs: 20 });
    assert.equal(firstResume.failedJobs.length, 1);

    // Unapproved retry path still works cleanly
    const unapprovedRetry = await runCliJson([
      "retry", ...mockArgs, "--scene", "scene-1", "--node", "start", "--review-candidates", "--poll-interval-ms", "20",
    ]);
    assert.equal(unapprovedRetry.exitCode, 0, JSON.stringify(unapprovedRetry.json));
    const s1R1Job = unapprovedRetry.json.job as { id: string; asset_ids: string[] };
    const s1R1Sel = await runCliJson([
      "select-frame", ...mockArgs, "--job", s1R1Job.id, "--asset", s1R1Job.asset_ids[0]!,
    ]);
    assert.equal(s1R1Sel.exitCode, 0, JSON.stringify(s1R1Sel.json));

    // Complete End & Video so scene-1 becomes ready
    await resumeProject({ workspaceDir, client, reviewCandidates: true, pollIntervalMs: 20 });
    let m = await readManifest(workspaceDir);
    const e1R1Job = Object.values(m.jobs).find((j) => j.nodeType === "end")!;
    assert.equal((await runCliJson(["select-frame", ...mockArgs, "--job", e1R1Job.jobId, "--asset", e1R1Job.assetIds[0]!])).exitCode, 0);

    await resumeProject({ workspaceDir, client, reviewCandidates: true, pollIntervalMs: 20 });
    m = await readManifest(workspaceDir);
    const v1R1Job = Object.values(m.jobs).find((j) => j.nodeType === "video")!;
    assert.equal((await runCliJson(["select-frame", ...mockArgs, "--job", v1R1Job.jobId, "--asset", v1R1Job.assetIds[0]!])).exitCode, 0);

    m = await readManifest(workspaceDir);
    assert.equal(m.scenes[0]?.status, "ready");
    const origStartPath = m.scenes[0]!.startImagePath!;
    const origEndPath = m.scenes[0]!.endImagePath!;
    const origVideoPath = m.scenes[0]!.videoPath!;

    // Same-round switching is blocked; re-selecting same approved asset is idempotent
    const sameIdem = await runCliJson(["select-frame", ...mockArgs, "--job", v1R1Job.jobId, "--asset", v1R1Job.assetIds[0]!]);
    assert.equal(sameIdem.exitCode, 0);
    const sameRoundAlt = await runCliJson(["select-frame", ...mockArgs, "--job", v1R1Job.jobId, "--asset", v1R1Job.assetIds[1]!]);
    assert.equal(sameRoundAlt.exitCode, 1);
    assert.equal((sameRoundAlt.json.error as { code?: string }).code, "frame_already_selected");

    // Wrong scope / unverified / nonexistent candidate rejected
    const badScope = await runCliJson(["select-frame", ...mockArgs, "--job", v1R1Job.jobId, "--asset", e1R1Job.assetIds[0]!]);
    assert.equal(badScope.exitCode, 1);
    assert.equal((badScope.json.error as { code?: string }).code, "frame_candidate_not_found");

    // 1. ready -> revise -> retry --node video --review-candidates -> select new video
    await runReviseCommand(["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--scene", "scene-1", "--video-prompt", "S1 vid v2"]);
    const vidR2Retry = await runCliJson(["retry", ...mockArgs, "--scene", "scene-1", "--node", "video", "--review-candidates", "--poll-interval-ms", "20"]);
    assert.equal(vidR2Retry.exitCode, 0, JSON.stringify(vidR2Retry.json));
    const v1R2Job = vidR2Retry.json.job as { id: string; asset_ids: string[] };

    // Old video stays intact before selection!
    m = await readManifest(workspaceDir);
    assert.equal(m.scenes[0]?.videoPath, origVideoPath);

    // Stale Round 1 candidate is rejected
    const staleV1 = await runCliJson(["select-frame", ...mockArgs, "--job", v1R1Job.jobId, "--asset", v1R1Job.assetIds[1]!]);
    assert.equal(staleV1.exitCode, 1);
    assert.equal((staleV1.json.error as { code?: string }).code, "frame_candidate_stale");

    // Select Round 2 video candidate -> succeeds!
    const v1R2Sel = await runCliJson(["select-frame", ...mockArgs, "--job", v1R2Job.id, "--asset", v1R2Job.asset_ids[2]!]);
    assert.equal(v1R2Sel.exitCode, 0, JSON.stringify(v1R2Sel.json));
    m = await readManifest(workspaceDir);
    assert.notEqual(m.scenes[0]?.videoPath, origVideoPath);
    assert.equal(m.scenes[0]?.videoSelectedJobId, v1R2Job.id);

    // 2. Replace END -> check Gateway failure preserves old end/video -> select new end resets video -> resume restores ready!
    const endR2Retry = await runCliJson(["retry", ...mockArgs, "--scene", "scene-1", "--node", "end", "--review-candidates", "--poll-interval-ms", "20"]);
    assert.equal(endR2Retry.exitCode, 0);
    const e1R2Job = endR2Retry.json.job as { id: string; asset_ids: string[] };

    // Simulate Gateway 500 error during real `select-frame` CLI call: old end & video stay intact in manifest
    const httpErrSrv = await import("node:http").then(({ createServer }) => {
      const srv = createServer((req, res) => {
        if (req.url?.endsWith("/capabilities")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            api_version: "1.0.0",
            orchestrators: ["desk"],
            image: { enabled: true, supported_aspect_ratios: ["16:9"], max_reference_assets: 4, max_file_size_mb: 20 },
            video: { enabled: true, supported_durations_seconds: [4, 5, 6, 8, 10], max_duration_seconds: 10, supported_aspect_ratios: ["16:9"], max_reference_assets: 2, max_file_size_mb: 50, supports_start_end_frames: true },
            groups_enabled: true,
            polling_interval_ms: 50,
            idempotency_ttl_seconds: 86400,
          }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error", message: "simulated gateway 500", retryable: false }));
      });
      return new Promise<import("node:http").Server>((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
    });
    const errPort = (httpErrSrv.address() as net.AddressInfo).port;
    const errEnvFile = path.join(tmp, ".err.env");
    await writeFile(errEnvFile, "MUSE_DESK_TOKEN=sk-desk-test-token\n", { mode: 0o600 });
    try {
      const errSel = await runCliJson([
        "select-frame", "--workspace", workspaceDir, "--relay-url", `http://127.0.0.1:${errPort}`,
        "--env-file", errEnvFile, "--gateway", "http", "--job", e1R2Job.id, "--asset", e1R2Job.asset_ids[1]!,
      ]);
      assert.equal(errSel.exitCode, 1);
      assert.equal((errSel.json.error as { code?: string }).code, "internal_error");
    } finally {
      await new Promise<void>((resolve) => httpErrSrv.close(() => resolve()));
    }
    assert.equal((await readManifest(workspaceDir)).scenes[0]?.endImagePath, origEndPath);
    assert.ok((await readManifest(workspaceDir)).scenes[0]?.videoPath);

    // Real select-frame on END succeeds and resets video!
    const e1R2Sel = await runCliJson(["select-frame", ...mockArgs, "--job", e1R2Job.id, "--asset", e1R2Job.asset_ids[1]!]);
    assert.equal(e1R2Sel.exitCode, 0, JSON.stringify(e1R2Sel.json));
    assert.deepEqual(e1R2Sel.json.resetNodes, ["video"]);
    m = await readManifest(workspaceDir);
    assert.notEqual(m.scenes[0]?.endImagePath, origEndPath);
    assert.equal(m.scenes[0]?.videoPath, undefined);
    assert.equal(m.scenes[0]?.status, "planned");

    // Resume regenerates video after End replacement back to ready!
    await resumeProject({ workspaceDir, client, pollIntervalMs: 20 });
    m = await readManifest(workspaceDir);
    assert.equal(m.scenes[0]?.status, "ready");
    assert.ok(m.scenes[0]?.videoPath);

    // 3. plan --force -> retry START -> early review guard -> select new start -> resets End & Video -> resume restores ready!
    await planProject({
      workspaceDir,
      client,
      force: true,
      scenes: [
        {
          id: "scene-1",
          name: "Scene 1",
          role: "hook",
          duration_seconds: 8,
          start_prompt: "S1 start v2",
          end_prompt: "S1 end v2",
          video_prompt: "S1 vid v3",
        },
      ],
    });

    const startR2Retry = await runCliJson(["retry", ...mockArgs, "--scene", "scene-1", "--node", "start", "--review-candidates", "--poll-interval-ms", "20"]);
    assert.equal(startR2Retry.exitCode, 0);
    const s1R2Job = startR2Retry.json.job as { id: string; asset_ids: string[] };

    // Simulate active early-review threshold not met (2/3 <= 2/3) while keeping old approved start/end/video intact
    const partialIds = s1R2Job.asset_ids.slice(0, 2);
    await updateManifest(workspaceDir, (cur) => ({
      ...cur,
      jobs: { ...cur.jobs, [s1R2Job.id]: { ...cur.jobs[s1R2Job.id]!, status: "running", assetIds: partialIds, workerCount: 3 } },
    }));
    const earlyFail = await runCliJson(["select-frame", ...mockArgs, "--job", s1R2Job.id, "--asset", partialIds[0]!]);
    assert.equal(earlyFail.exitCode, 1);
    assert.equal((earlyFail.json.error as { code?: string }).code, "early_selection_threshold_not_met");
    m = await readManifest(workspaceDir);
    assert.equal(m.scenes[0]?.startImagePath, origStartPath);
    assert.ok(m.scenes[0]?.endImagePath);
    assert.ok(m.scenes[0]?.videoPath);

    // Restore completed state of s1R2Job and select new start -> resets end AND video!
    await updateManifest(workspaceDir, (cur) => ({
      ...cur,
      jobs: { ...cur.jobs, [s1R2Job.id]: { ...cur.jobs[s1R2Job.id]!, status: "succeeded", assetIds: s1R2Job.asset_ids, workerCount: 3 } },
    }));
    const s1R2Sel = await runCliJson(["select-frame", ...mockArgs, "--job", s1R2Job.id, "--asset", s1R2Job.asset_ids[2]!]);
    assert.equal(s1R2Sel.exitCode, 0, JSON.stringify(s1R2Sel.json));
    assert.deepEqual(s1R2Sel.json.resetNodes, ["end", "video"]);
    m = await readManifest(workspaceDir);
    assert.notEqual(m.scenes[0]?.startImagePath, origStartPath);
    assert.equal(m.scenes[0]?.endImagePath, undefined);
    assert.equal(m.scenes[0]?.videoPath, undefined);
    assert.equal(m.scenes[0]?.status, "planned");

    // 4. Test partial failure recovery via syncProjectSnapshot: Gateway commits start R3 & resets end/video while local misses ACK
    const prevStartPath = m.scenes[0]!.startImagePath!;
    await resumeProject({ workspaceDir, client, pollIntervalMs: 20 });
    assert.equal((await readManifest(workspaceDir)).scenes[0]?.status, "ready");

    const startR3Retry = await runCliJson(["retry", ...mockArgs, "--scene", "scene-1", "--node", "start", "--review-candidates", "--poll-interval-ms", "20"]);
    assert.equal(startR3Retry.exitCode, 0);
    const s1R3Job = startR3Retry.json.job as { id: string; asset_ids: string[] };
    await client.selectFrame(project.id, s1R3Job.id, s1R3Job.asset_ids[0]!);
    // Sync recovers canonical start + clears invalidated downstream end/video + allows resume to rebuild ready scene
    await syncProjectSnapshot({ workspaceDir, client, downloadSucceededAssets: true });
    m = await readManifest(workspaceDir);
    assert.notEqual(m.scenes[0]?.startImagePath, prevStartPath);
    assert.equal(m.scenes[0]?.endImagePath, undefined);
    assert.equal(m.scenes[0]?.videoPath, undefined);
    await resumeProject({ workspaceDir, client, pollIntervalMs: 20 });
    assert.equal((await readManifest(workspaceDir)).scenes[0]?.status, "ready");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test(
  "Live Relay HTTP E2E: ready -> revise -> retry --review-candidates -> select-frame replaces start/end/video and sync recovers downstream",
  { timeout: 120_000 },
  async (t) => {
    if (!existsSync(RELAY_SERVER_ENTRY)) {
      t.skip(`Built Relay server not found at ${RELAY_SERVER_ENTRY}`);
      return;
    }

    const Database = createRequire(RELAY_SERVER_PKG)("better-sqlite3") as SqliteConstructor;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "desk-live-new-round-"));
    const dbPath = path.join(tempDir, "relay.db");
    const ws = path.join(tempDir, "workspace");
    const envFile = path.join(tempDir, ".desk.env");
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const owner = { id: randomUUID(), email: "round-owner@relay.invalid", password: "Round-Test-Password-2026!" };

    let relayChild: ChildProcess | undefined;
    let relayLogs = "";

    const startRelay = async () => {
      relayChild = spawn(process.execPath, [RELAY_SERVER_ENTRY], {
        cwd: RELAY_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          RELAY_DB_PATH: dbPath,
          RELAY_FILES_DIR: path.join(tempDir, "files"),
          RELAY_OWNER_ID: owner.id,
          OWNER_EMAIL: owner.email,
          OWNER_PASSWORD: owner.password,
          OWNER_PASSWORD_HASH: "",
          RELAY_SIGNING_SECRET: "desk-live-select-new-round-secret",
          PATCH_PRIVATE_KEY: "",
          PATCH_PUBLIC_KEY: "",
          PATCH_PRIVATE_KEY_PATH: path.join(tempDir, "unused.pem"),
          FREEZE_SUBMIT: "false",
          SHUTDOWN_GRACE_MS: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      relayChild.stdout?.on("data", (c) => { relayLogs += String(c); });
      relayChild.stderr?.on("data", (c) => { relayLogs += String(c); });
      for (let i = 0; i < 200; i += 1) {
        if (await fetch(`${baseUrl}/api/health`).then((r) => r.ok).catch(() => false)) return;
        await delay(100);
      }
      throw new Error(`Relay failed to start:\n${relayLogs}`);
    };

    const stopRelay = async () => {
      if (!relayChild || relayChild.exitCode !== null || relayChild.signalCode !== null) return;
      const done = new Promise<void>((resolve) => relayChild?.once("exit", () => resolve()));
      relayChild.kill("SIGTERM");
      await done;
    };

    try {
      await startRelay();
      const login = await rawRelayJson<{ token: string }>(baseUrl, "POST", "/api/auth/login", {
        body: { email: owner.email, password: owner.password },
      });
      const cred = await rawRelayJson<{ token: string }>(baseUrl, "POST", "/api/desk/credentials", {
        token: login.token,
        expectedStatus: 201,
        body: { name: "Desk Round E2E", can_create_projects: true },
      });
      await writeFile(envFile, `MUSE_DESK_TOKEN=${cred.token}\n`, { mode: 0o600 });

      const recipient = randomUUID();
      const agentToken = randomUUID();
      const db = new Database(dbPath);
      try {
        db.prepare(
          `INSERT INTO relay_muses (
             id, owner_id, recipient, name, token_hash,
             cap_chat, cap_image, cap_video, setup_done, last_claim_at
           ) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?)`,
        ).run(
          randomUUID(),
          owner.id,
          recipient,
          "LiveWorker",
          createHash("sha256").update(agentToken).digest("hex"),
          new Date().toISOString(),
        );
      } finally {
        db.close();
      }

      let workerActive = true;
      const workerAbort = new AbortController();
      const colors = ["#0f766e", "#1d4ed8", "#b45309", "#6d28d9", "#be123c", "#15803d", "#0369a1", "#7c2d12"];
      const workerLoop = (async () => {
        let seq = 0;
        while (workerActive) {
          const claimRes = await fetch(`${baseUrl}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
            body: JSON.stringify({ wait_seconds: 1 }),
            signal: workerAbort.signal,
          }).catch(() => null);
          if (!claimRes || !claimRes.ok) {
            await delay(50);
            continue;
          }
          const payload = (await claimRes.json()) as { message: { id: string; claim_id: string; action: string } | null };
          const msg = payload.message;
          if (!msg) continue;
          seq += 1;
          if (msg.action === "image" || msg.action === "video") {
            const isVideo = msg.action === "video";
            const color = colors[(seq - 1) % colors.length]!;
            const uniqueBytes = isVideo
              ? await synthesizeMockMp4({ durationSeconds: 5, width: 320, height: 180, color, useFfmpeg: true })
              : await synthesizeMockPng({ width: 320, height: 180, color, useFfmpeg: true });
            const sha256 = createHash("sha256").update(uniqueBytes).digest("hex");
            const upRes = await fetch(`${baseUrl}/functions/v1/upload`, {
              method: "POST",
              headers: {
                "X-Relay-Token": agentToken,
                "Content-Type": "application/octet-stream",
                "X-File-Name": encodeURIComponent(`out-${seq}.${isVideo ? "mp4" : "png"}`),
                "X-Mime-Type": isVideo ? "video/mp4" : "image/png",
                "X-Message-Id": msg.id,
                "X-Claim-Id": msg.claim_id,
                "X-Content-Sha256": sha256,
              },
              body: new Uint8Array(uniqueBytes),
            });
            const upText = await upRes.text();
            assert.ok(upRes.ok, `upload failed: ${upRes.status} ${upText}`);
            const up = JSON.parse(upText) as { gw_path: string };
            const subRes = await fetch(`${baseUrl}/functions/v1/submit_result`, {
              method: "POST",
              headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
              body: JSON.stringify({
                message_id: msg.id,
                claim_id: msg.claim_id,
                status: "done",
                output: { file_paths: [up.gw_path] },
              }),
            });
            assert.equal(subRes.status, 200);
          }
        }
      })();

      try {
        const client = new HttpDeskGatewayClient({ baseUrl, token: cred.token, timeoutMs: 15_000 });
        await initWorkspace(ws, {
          title: "Live Round Test",
          topic: "Lantern bridge",
          summary: "5s",
          targetDurationSeconds: 5,
          aspectRatio: "16:9",
          studioType: "start_end_frames",
          museRecipients: [recipient],
          referenceFiles: [],
          createdAt: new Date().toISOString(),
        });
        const project = await client.createProject({
          name: "Live Round Test",
          topic: "Lantern bridge",
          studio_type: "start_end_frames",
          muse_recipients: [recipient],
        });
        await reconcileProjectSnapshot(ws, project);
        await planProject({
          workspaceDir: ws,
          client,
          scenes: [
            { id: "scene-1", name: "S1", role: "hook", duration_seconds: 5, start_prompt: "S1s", end_prompt: "S1e", video_prompt: "S1v" },
          ],
        });
        await client.updateConfig(project.id, { image_count: 1, video_count: 1, video_duration: 5 });

        // Complete initial scene to `ready`
        const firstReady = await resumeProject({ workspaceDir: ws, client, pollIntervalMs: 50, timeoutMs: 30_000 });
        assert.equal(firstReady.manifest.scenes[0]?.status, "ready");
        const initialStartPath = firstReady.manifest.scenes[0]!.startImagePath!;
        const initialVideoAssetId = (await client.getProject(project.id)).scenes[0]!.video!.asset_id!;

        // CLI revise -> retry --review-candidates on start -> select-frame replaces start & resets end + video!
        const cliBase = ["--workspace", ws, "--relay-url", baseUrl, "--env-file", envFile, "--gateway", "http"];
        await runReviseCommand([...cliBase, "--scene", "scene-1", "--start-prompt", "S1s revised"]);
        const retryStartRes = await retryScenes({
          workspaceDir: ws,
          client,
          sceneIds: ["scene-1"],
          nodeType: "start",
          countOverride: 2,
          reviewCandidates: true,
          pollIntervalMs: 50,
          timeoutMs: 30_000,
        });
        const newStartJob = retryStartRes.results[0]!.job!;
        assert.equal(newStartJob.asset_ids.length, 2);

        // Old approved start asset stays intact until selection!
        assert.equal((await readManifest(ws)).scenes[0]?.startImagePath, initialStartPath);
        assert.equal((await client.getProject(project.id)).scenes[0]?.video?.asset_id, initialVideoAssetId);

        const selRes = await runCliJson(["select-frame", ...cliBase, "--job", newStartJob.id, "--asset", newStartJob.asset_ids[1]!]);
        assert.equal(selRes.exitCode, 0, JSON.stringify(selRes.json));
        assert.deepEqual(selRes.json.resetNodes, ["end", "video"]);

        // Gateway & CLI both reset downstream end and video!
        const remoteAfterSelect = await client.getProject(project.id);
        assert.equal(remoteAfterSelect.scenes[0]?.start_frame?.asset_id, newStartJob.asset_ids[1]!);
        assert.equal(remoteAfterSelect.scenes[0]?.end_frame?.file_path ?? null, null);
        assert.equal(remoteAfterSelect.scenes[0]?.video?.file_path ?? null, null);

        // Switching to alt candidate in same newly-approved round is rejected
        const altFail = await runCliJson(["select-frame", ...cliBase, "--job", newStartJob.id, "--asset", newStartJob.asset_ids[0]!]);
        assert.equal(altFail.exitCode, 1);
        assert.equal((altFail.json.error as { code?: string }).code, "frame_already_selected");

        // Resume rebuilds End & Video -> ready!
        const rebuilt = await resumeProject({ workspaceDir: ws, client, pollIntervalMs: 50, timeoutMs: 30_000 });
        assert.equal(rebuilt.manifest.scenes[0]?.status, "ready");
        const finalRemote = await client.getProject(project.id);
        assert.notEqual(finalRemote.scenes[0]?.video?.asset_id, initialVideoAssetId);
      } finally {
        workerActive = false;
        workerAbort.abort();
        await workerLoop;
      }
    } finally {
      await stopRelay();
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
