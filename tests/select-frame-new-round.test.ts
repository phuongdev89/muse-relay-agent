import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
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
  "Live Relay HTTP E2E (Muse4AI): ready -> revise -> retry --review-candidates -> select-frame replaces video candidate cleanly",
  { timeout: 120_000 },
  async (t) => {
    if (!existsSync(RELAY_SERVER_ENTRY)) {
      t.skip(`Built Relay server not found at ${RELAY_SERVER_ENTRY}`);
      return;
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "desk-live-new-round-"));
    const dbPath = path.join(tempDir, "relay.db");
    const ws = path.join(tempDir, "workspace");
    const envFile = path.join(tempDir, ".desk.env");
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const providerKey = randomUUID();
    const owner = { id: randomUUID(), email: "round-owner@relay.invalid", password: "Round-Test-Password-2026!" };

    const accounts = [
      { id: randomUUID(), alias: "round-a@example.test", used: 10 },
      { id: randomUUID(), alias: "round-b@example.test", used: 20 },
    ];
    const submissions: Array<{ id: string; kind: string; account: string; status: string; bytes: Buffer }> = [];
    const accepted = new Map<string, { input: unknown; job: { id: string; kind: string; account: string; status: string; bytes: Buffer } }>();
    const colors = ["#0f766e", "#1d4ed8", "#b45309", "#6d28d9", "#be123c", "#15803d"];
    let seq = 0;

    const fakeMuse4ai: Server = createServer(async (req, res) => {
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${providerKey}`) {
        json(401, { code: "invalid_api_key" });
        return;
      }
      const publicJob = (job: { id: string; kind: string; account: string; status: string; bytes: Buffer }) => ({
        id: job.id,
        kind: job.kind,
        account: job.account,
        status: job.status,
        outputs: [
          {
            asset_id: job.id,
            available: true,
            filename: job.kind === "image" ? "frame.png" : "clip.mp4",
            mime: job.kind === "image" ? "image/png" : "video/mp4",
            bytes: job.bytes.length,
          },
        ],
      });
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/v1/status") {
        json(200, {
          service: "muse4ai",
          version: "4.0.0",
          key: { scope: "staff" },
          capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
          accounts: { items: accounts.map(({ alias, used }) => ({ alias, group: "ready", quota: { weekly_used_percent: used, stale: false, tier: "ok" } })) },
        });
        return;
      }
      if (pathname === "/v1/accounts") {
        json(200, { accounts: accounts.map(({ id, alias }) => ({ id, alias, group: "ready", media_rotation: true, available: true, max_concurrent: 2 })) });
        return;
      }
      if (pathname === "/v1/references" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        json(201, { reference_id: `round-ref-${submissions.length + 1}` });
        return;
      }
      if (pathname === "/v1/jobs" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { kind: "image" | "video"; account: string };
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !key) {
          json(400, { code: "invalid_request" });
          return;
        }
        const prev = accepted.get(key);
        if (prev) {
          json(202, { jobs: [publicJob(prev.job)] });
          return;
        }
        seq += 1;
        const color = colors[(seq - 1) % colors.length]!;
        const bytes =
          input.kind === "image"
            ? await synthesizeMockPng({ width: 320, height: 180, color, useFfmpeg: true })
            : await synthesizeMockMp4({ durationSeconds: 5, width: 320, height: 180, color, useFfmpeg: true });
        const job = { id: `round-m4a-${submissions.length + 1}`, kind: input.kind, account: input.account, status: "succeeded", bytes };
        submissions.push(job);
        accepted.set(key, { input, job });
        json(202, { jobs: [publicJob(job)] });
        return;
      }
      const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
      if (jobMatch) {
        const job = submissions.find((j) => j.id === jobMatch[1]);
        if (!job) {
          json(404, { code: "not_found" });
          return;
        }
        json(200, publicJob(job));
        return;
      }
      const assetMatch = /^\/v1\/assets\/([^/]+)\/content$/.exec(pathname);
      if (assetMatch) {
        const job = submissions.find((j) => j.id === assetMatch[1]);
        if (!job) {
          json(404, { code: "not_found" });
          return;
        }
        res.writeHead(200, { "Content-Type": job.kind === "image" ? "image/png" : "video/mp4" }).end(job.bytes);
        return;
      }
      json(404, { code: "not_found" });
    });
    await new Promise<void>((resolve) => fakeMuse4ai.listen(0, "127.0.0.1", resolve));
    const providerUrl = `http://127.0.0.1:${(fakeMuse4ai.address() as net.AddressInfo).port}`;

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
          MUSE4AI_API_KEY: providerKey,
          MUSE4AI_BASE_URL: providerUrl,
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

      const client = new HttpDeskGatewayClient({ baseUrl, token: cred.token, timeoutMs: 15_000 });
      await initWorkspace(ws, {
        title: "Live Round Test",
        topic: "Lantern bridge",
        summary: "5s",
        targetDurationSeconds: 5,
        aspectRatio: "16:9",
        studioType: "ingredients",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      });
      const project = await client.createProject({
        name: "Live Round Test",
        topic: "Lantern bridge",
        studio_type: "ingredients",
      });
      await reconcileProjectSnapshot(ws, project);
      await planProject({
        workspaceDir: ws,
        client,
        scenes: [
          { id: "scene-1", name: "S1", role: "hook", duration_seconds: 5, start_prompt: "S1s", video_prompt: "S1v" },
        ],
      });
      await client.updateConfig(project.id, { image_count: 1, video_count: 1, video_duration: 5 });

      const firstReady = await resumeProject({ workspaceDir: ws, client, pollIntervalMs: 50, timeoutMs: 30_000 });
      assert.equal(firstReady.manifest.scenes[0]?.status, "ready");
      const initialVideoAssetId = (await client.getProject(project.id)).scenes[0]!.video!.asset_id!;

      const cliBase = ["--workspace", ws, "--relay-url", baseUrl, "--env-file", envFile, "--gateway", "http"];
      await runReviseCommand([...cliBase, "--scene", "scene-1", "--video-prompt", "S1v revised"]);
      const retryVideoRes = await retryScenes({
        workspaceDir: ws,
        client,
        sceneIds: ["scene-1"],
        nodeType: "video",
        countOverride: 2,
        reviewCandidates: true,
        pollIntervalMs: 50,
        timeoutMs: 30_000,
      });
      const newVideoJob = retryVideoRes.results[0]!.job!;
      assert.equal(newVideoJob.asset_ids.length, 2);

      // Old approved video asset stays intact until selection!
      assert.equal((await client.getProject(project.id)).scenes[0]?.video?.asset_id, initialVideoAssetId);

      const selRes = await runCliJson(["select-frame", ...cliBase, "--job", newVideoJob.id, "--asset", newVideoJob.asset_ids[1]!]);
      assert.equal(selRes.exitCode, 0, JSON.stringify(selRes.json));

      const remoteAfterSelect = await client.getProject(project.id);
      assert.equal(remoteAfterSelect.scenes[0]?.video?.asset_id, newVideoJob.asset_ids[1]!);

      const altFail = await runCliJson(["select-frame", ...cliBase, "--job", newVideoJob.id, "--asset", newVideoJob.asset_ids[0]!]);
      assert.equal(altFail.exitCode, 1);
      assert.equal((altFail.json.error as { code?: string }).code, "frame_already_selected");
    } finally {
      await stopRelay();
      await new Promise<void>((resolve) => fakeMuse4ai.close(() => resolve()));
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
