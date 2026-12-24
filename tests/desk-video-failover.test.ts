import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  initWorkspace,
  planProject,
  readManifest,
  reconcileJob,
  reconcileProjectSnapshot,
  retryScene,
  writeManifest,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runCliJson(args: string[]): Promise<{
  exitCode: number;
  json: Record<string, unknown>;
}> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: process.cwd(),
      env: { ...process.env },
    });
    return { exitCode: 0, json: JSON.parse(stdout) as Record<string, unknown> };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    const text = (e.stdout ?? "").trim() || (e.stderr ?? "").trim();
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      json: JSON.parse(text) as Record<string, unknown>,
    };
  }
}

test("HttpDeskGatewayClient forwards preferred_agent and exclude_agent_ids in createJob wireBody and normalizes assigned_agent", async () => {
  const postedBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/api/desk/v1/projects/proj_1/jobs") {
        postedBodies.push(JSON.parse(bodyStr) as Record<string, unknown>);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ job_id: "job_wire_1" }));
        return;
      }
      if (req.method === "GET" && url === "/api/desk/v1/projects/proj_1/jobs/job_wire_1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            job: {
              id: "job_wire_1",
              project_id: "proj_1",
              scene_id: "scene-1",
              kind: "video",
              node_type: "video",
              status: "failed",
              cancellation_requested: false,
              assigned_agent: "Legacy Agent Name",
              result_asset_ids: [],
              error: {
                code: "worker_timeout",
                message: "Worker timed out after 25s",
                retryable: true,
              },
              created_at: "2026-12-12T00:00:00.000Z",
              updated_at: "2026-12-12T00:00:25.000Z",
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found", retryable: false } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const client = new HttpDeskGatewayClient({
      baseUrl,
      token: "test-token",
    });
    await client.createJob(
      "proj_1",
      {
        scene_id: "scene-1",
        job_type: "video",
        node_type: "video",
        prompt: "Wide shot of workshop",
        duration_seconds: 5,
        preferred_agent: "agent-motion-02",
        exclude_agent_ids: ["agent-motion-01", "agent-motion-03"],
      },
      "idem-wire-1",
    );

    assert.equal(postedBodies.length, 1);
    assert.equal(postedBodies[0]?.preferred_agent, "agent-motion-02");
    assert.deepEqual(postedBodies[0]?.exclude_agent_ids, ["agent-motion-01", "agent-motion-03"]);

    const fetched = await client.getJob("proj_1", "job_wire_1");
    assert.deepEqual(fetched.assigned_agent, {
      id: "Legacy Agent Name",
      name: "Legacy Agent Name",
    });
    assert.equal(fetched.error_code, "worker_timeout");
    assert.equal(fetched.error_message, "Worker timed out after 25s");
    assert.equal(fetched.retryable, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("desk status --sync after revise syncs start_prompt, end_prompt, and video_prompt from latest server state", async () => {
  const tmp = await makeTempDir("desk-sync-revise-");
  const ws = path.join(tmp, "ws");
  const cfgPath = path.join(tmp, "config.json");

  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/api/desk/v1/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          api_version: "1.0.0",
          orchestrators: ["desk"],
          image: { enabled: true, max_reference_assets: 4 },
          video: { enabled: true, max_reference_assets: 2, supports_start_end_frames: true },
          groups_enabled: false,
          polling_interval_ms: 50,
          idempotency_ttl_seconds: 3600,
          muses: [],
        }),
      );
      return;
    }
    if (req.method === "GET" && url === "/api/desk/v1/projects/proj_sync_1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          project: {
            id: "proj_sync_1",
            name: "Revise Sync Test",
            orchestrator: "desk",
            state_revision: 3,
            status: "active",
            created_at: "2026-12-12T00:00:00.000Z",
            updated_at: "2026-12-12T00:05:00.000Z",
            state: {
              topic: "Test topic",
              aspectRatio: "16:9",
              storyboard: {
                topic: "Test topic",
                scenes: [
                  {
                    id: "scene-1",
                    nameVi: "Scene 1",
                    role: "hook",
                    durationSeconds: 5,
                    startPrompt: "Old storyboard start",
                    endPrompt: "Old storyboard end",
                    videoPrompt: "Old storyboard video",
                  },
                ],
              },
              scenes: [
                {
                  id: "scene-1",
                  plan: {
                    id: "scene-1",
                    nameVi: "Scene 1",
                    role: "hook",
                    durationSeconds: 5,
                    startPrompt: "Plan start prompt",
                    endPrompt: "Plan end prompt",
                    videoPrompt: "Plan video prompt",
                  },
                  startFrame: {
                    prompt: "Revised start frame prompt",
                  },
                  endFrame: {
                    prompt: "Revised end frame prompt",
                  },
                  video: {
                    customVideoPrompt: "Revised custom video prompt",
                  },
                },
              ],
            },
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url === "/api/desk/v1/projects/proj_sync_1/jobs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jobs: [] }));
      return;
    }
    if (req.method === "GET" && url === "/api/desk/v1/projects/proj_sync_1/assets") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ assets: [] }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not found", retryable: false } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const relayUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await initWorkspace(ws, {
      title: "Revise Sync Test",
      topic: "Test topic",
      summary: "5s",
      targetDurationSeconds: 5,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const m = await readManifest(ws);
    m.projectId = "proj_sync_1";
    m.stateRevision = 1;
    m.storyboardRevision = 1;
    m.scenes = [
      {
        id: "scene-1",
        index: 0,
        name: "Scene 1",
        role: "hook",
        durationSeconds: 5,
        startPrompt: "Local stale start",
        endPrompt: "Local stale end",
        videoPrompt: "Local stale video",
        referenceAssetIds: [],
        status: "planned",
      },
    ];
    await writeManifest(ws, m);

    await runCliJson([
      "--config",
      cfgPath,
      "--gateway",
      "http",
      "--relay-url",
      relayUrl,
      "config",
      "set",
      "--token",
      "tok_test",
    ]);

    const statusRes = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--gateway",
      "http",
      "--relay-url",
      relayUrl,
      "status",
      "--sync",
    ]);
    assert.equal(statusRes.exitCode, 0);

    const synced = await readManifest(ws);
    assert.equal(synced.scenes[0]?.startPrompt, "Revised start frame prompt");
    assert.equal(synced.scenes[0]?.endPrompt, "Revised end frame prompt");
    assert.equal(synced.scenes[0]?.videoPrompt, "Revised custom video prompt");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk retry accepts --agent and multiple --exclude-agent flags and exposes assigned_agent/error fields in retry and resume JSON", async () => {
  const tmp = await makeTempDir("desk-retry-cli-");
  try {
    const ws = path.join(tmp, "ws");
    const cfgPath = path.join(tmp, "config.json");
    const mockState = path.join(tmp, "mock.json");

    await runCliJson([
      "--config",
      cfgPath,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "config",
      "set",
    ]);

    const client = new MockDeskGatewayClient({
      statePath: mockState,
      pollsToComplete: 1,
      useFfmpeg: false,
      agents: [
        {
          id: "agent-visual-01",
          name: "Visual Agent",
          capabilities: ["chat", "image"],
          live: true,
          freeQuota: 100,
          email: "visual@example.com",
        },
        {
          id: "agent-motion-01",
          name: "Motion Agent 1",
          capabilities: ["chat", "video"],
          live: true,
          freeQuota: 100,
          email: "m1@example.com",
        },
        {
          id: "agent-motion-02",
          name: "Motion Agent 2",
          capabilities: ["chat", "video"],
          live: true,
          freeQuota: 100,
          email: "m2@example.com",
        },
        {
          id: "agent-motion-03",
          name: "Motion Agent 3",
          capabilities: ["chat", "video"],
          live: true,
          freeQuota: 100,
          email: "m3@example.com",
        },
      ],
    });

    await initWorkspace(ws, {
      title: "Retry Flags",
      topic: "Workshop",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const proj = await client.createProject({ name: "Retry Flags", topic: "Workshop" });
    await reconcileProjectSnapshot(ws, proj);
    await planProject({ workspaceDir: ws, client });

    // Run keyframes first so video prerequisites exist
    const kfRes = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "resume",
      "--keyframes-only",
      "--poll-interval-ms",
      "20",
    ]);
    assert.equal(kfRes.exitCode, 0);

    // Fail scene-1:video once via target failure rule
    await client.setTargetFailure("scene-1:video", {
      errorCode: "worker_timeout",
      errorMessage: "Timed out waiting for render",
      retryable: true,
      remainingFailures: 1,
    });

    const resumeFailed = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "resume",
      "--poll-interval-ms",
      "20",
    ]);
    assert.equal(resumeFailed.exitCode, 0);
    const failedJobs = resumeFailed.json.failedJobs as Array<Record<string, unknown>>;
    assert.equal(failedJobs.length, 1);
    assert.deepEqual(failedJobs[0]?.assigned_agent, {
      id: "agent-motion-01",
      name: "Motion Agent 1",
    });
    assert.equal(failedJobs[0]?.error_code, "worker_timeout");
    assert.equal(failedJobs[0]?.error_message, "Timed out waiting for render");
    assert.equal(failedJobs[0]?.retryable, true);

    // Retry excluding agent-motion-01 and agent-motion-02, preferring agent-motion-03
    const retryRes = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "retry",
      "--scene",
      "scene-1",
      "--node",
      "video",
      "--agent",
      "agent-motion-03",
      "--exclude-agent",
      "agent-motion-01",
      "--exclude-agent",
      "agent-motion-02",
      "--poll-interval-ms",
      "20",
    ]);
    assert.equal(retryRes.exitCode, 0);
    assert.equal(retryRes.json.status, "succeeded");
    assert.deepEqual(retryRes.json.assigned_agent, {
      id: "agent-motion-03",
      name: "Motion Agent 3",
    });
    assert.equal(retryRes.json.error_code, null);
    assert.equal(retryRes.json.error_message, null);
    assert.equal(retryRes.json.retryable, false);

    // Reject conflicting --agent and --exclude-agent
    const conflictRes = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "retry",
      "--scene",
      "scene-1",
      "--node",
      "video",
      "--agent",
      "agent-motion-02",
      "--exclude-agent",
      "agent-motion-02",
    ]);
    assert.equal(conflictRes.exitCode, 1);
    assert.equal((conflictRes.json.error as { code: string }).code, "invalid_arguments");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("MockDeskGatewayClient enforces quota/non-Gmail priority over preference, fails over with cooldown on transient infra error, and stops immediately on content_policy_rejected / invalid_input", async () => {
  const tmp = await makeTempDir("desk-mock-failover-");
  try {
    const mockState = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({
      statePath: mockState,
      pollsToComplete: 1,
      useFfmpeg: false,
      agents: [
        {
          id: "agent-high-quota-corp",
          name: "High Quota Corp",
          capabilities: ["chat", "video"],
          live: true,
          freeQuota: 100,
          email: "ops@company.com",
        },
        {
          id: "agent-low-quota-gmail",
          name: "Low Quota Gmail",
          capabilities: ["chat", "video"],
          live: true,
          freeQuota: 20,
          email: "worker@gmail.com",
        },
      ],
    });

    const proj = await client.createProject({ name: "Failover Test", topic: "Failover" });

    // 1. Priority 1 (higher freeQuota) beats preferred_agent
    const job1 = await client.createJob(
      proj.id,
      {
        scene_id: "scene-1",
        job_type: "video",
        node_type: "video",
        prompt: "Test prompt",
        preferred_agent: "agent-low-quota-gmail",
      },
      "idem-prio-1",
    );
    assert.deepEqual(job1.assigned_agent, {
      id: "agent-high-quota-corp",
      name: "High Quota Corp",
    });

    // Configure agent-high-quota-corp to fail with transient worker_timeout -> Gateway fails over to agent-low-quota-gmail and puts corp in cooldown
    await client.setAgentFailure("agent-high-quota-corp", {
      errorCode: "worker_timeout",
      errorMessage: "Worker timed out",
      retryable: true,
      remainingFailures: 1,
    });
    const polled1 = await client.getJob(proj.id, job1.id);
    assert.equal(polled1.status, "succeeded");
    assert.deepEqual(polled1.assigned_agent, {
      id: "agent-low-quota-gmail",
      name: "Low Quota Gmail",
    });
    const corpState = await client.getAgentState("agent-high-quota-corp");
    assert.equal(corpState?.consecutiveFailures, 1);
    assert.ok(corpState?.cooldownUntil && Date.parse(corpState.cooldownUntil) > Date.now());

    // 2. content_policy_rejected stops immediately with retryable: false (no failover)
    await client.setAgentFailure("agent-low-quota-gmail", {
      errorCode: "content_policy_rejected",
      errorMessage: "Prompt violated safety policy",
      retryable: false,
      remainingFailures: 1,
    });
    const job2 = await client.createJob(
      proj.id,
      {
        scene_id: "scene-2",
        job_type: "video",
        node_type: "video",
        prompt: "Unsafe prompt",
      },
      "idem-policy-1",
    );
    const polled2 = await client.getJob(proj.id, job2.id);
    assert.equal(polled2.status, "failed");
    assert.equal(polled2.error_code, "content_policy_rejected");
    assert.equal(polled2.retryable, false);
    assert.deepEqual(polled2.assigned_agent, {
      id: "agent-low-quota-gmail",
      name: "Low Quota Gmail",
    });

    // 3. invalid_input stops immediately with retryable: false (no failover)
    await client.setAgentFailure("agent-low-quota-gmail", {
      errorCode: "invalid_input",
      errorMessage: "Unsupported duration",
      retryable: false,
      remainingFailures: 1,
    });
    const job3 = await client.createJob(
      proj.id,
      {
        scene_id: "scene-3",
        job_type: "video",
        node_type: "video",
        prompt: "Bad input",
      },
      "idem-input-1",
    );
    const polled3 = await client.getJob(proj.id, job3.id);
    assert.equal(polled3.status, "failed");
    assert.equal(polled3.error_code, "invalid_input");
    assert.equal(polled3.retryable, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("cinema_manager retryScene forwards --agent and --exclude-agent to retryCinemaManagerNode and preserves assigned_agent", async () => {
  const tmp = await makeTempDir("desk-cm-retry-");
  const ws = path.join(tmp, "ws");
  const originalFetch = globalThis.fetch;
  const retryBodies: Array<Record<string, unknown>> = [];

  try {
    await initWorkspace(ws, {
      title: "CM Retry",
      topic: "Workshop",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const manifest = await readManifest(ws);
    manifest.projectId = "proj-cm-1";
    manifest.orchestrator = "cinema_manager";
    manifest.scenes = [
      {
        id: "scene-1",
        index: 0,
        durationSeconds: 8,
        startPrompt: "Start",
        endPrompt: "End",
        videoPrompt: "Video",
        status: "failed",
      },
    ];
    await writeManifest(ws, manifest);

    const projectPayload = {
      id: "proj-cm-1",
      name: "CM Retry",
      topic: "Workshop",
      orchestrator: "cinema_manager",
      status: "running",
      state_revision: 3,
      created_at: "2026-12-12T00:00:00.000Z",
      updated_at: "2026-12-12T00:00:05.000Z",
      state: {
        storyboard: {
          scenes: [
            {
              id: "scene-1",
              durationSeconds: 8,
              startPrompt: "Start",
              endPrompt: "End",
              videoPrompt: "Video",
            },
          ],
        },
        scenes: [
          {
            id: "scene-1",
            plan: {
              id: "scene-1",
              durationSeconds: 8,
              startPrompt: "Start",
              endPrompt: "End",
              videoPrompt: "Video",
            },
          },
        ],
      },
    };

    const jobPayload = {
      id: "job-cm-video-1",
      project_id: "proj-cm-1",
      scene_id: "scene-1",
      kind: "video",
      node_type: "video",
      status: "queued",
      idempotency_key: "cm-idem-1",
      assigned_agent: { id: "agent-corp", name: "Corp Agent" },
      result_asset_ids: [],
      error: null,
      cancellation_requested: false,
      created_at: "2026-12-12T00:00:05.000Z",
      updated_at: "2026-12-12T00:00:05.000Z",
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname.endsWith("/capabilities")) {
        return new Response(
          JSON.stringify({
            orchestrators: ["desk", "cinema_manager"],
            video: { supports_start_end_frames: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-cm-1/jobs")) {
        return new Response(JSON.stringify({ jobs: [jobPayload] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-cm-1")) {
        return new Response(JSON.stringify({ project: projectPayload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && pathname.endsWith("/projects/proj-cm-1/retry")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        retryBodies.push(body);
        return new Response(
          JSON.stringify({ ok: true, target_key: body.target_key, node_status: "queued" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-cm-1/assets")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "not_found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const client = new HttpDeskGatewayClient({
      baseUrl: "http://mock-gateway.local",
      token: "test-token",
    });

    const result = await retryScene({
      workspaceDir: ws,
      client,
      sceneId: "scene-1",
      nodeType: "video",
      preferredAgent: "agent-pref",
      excludeAgentIds: ["agent-bad-1", "agent-bad-2"],
    });

    assert.equal(retryBodies.length, 1);
    assert.deepEqual(retryBodies[0], {
      target_key: "0:video",
      preferred_agent: "agent-pref",
      exclude_agent_ids: ["agent-bad-1", "agent-bad-2"],
    });
    assert.deepEqual(result.job?.assigned_agent, {
      id: "agent-corp",
      name: "Corp Agent",
    });
    assert.equal(result.job?.status, "queued");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("orchestrator auto-fixes fixable invalid_input once and stops on unfixable invalid_input", async () => {
  const { resumeProject } = await import("../src/index.js");
  const tmp = await makeTempDir("desk-invalid-input-fix-");
  const ws = path.join(tmp, "ws");
  const originalFetch = globalThis.fetch;
  const createBodies: Array<Record<string, unknown>> = [];
  let jobCounter = 0;

  try {
    await initWorkspace(ws, {
      title: "Invalid Input Fix",
      topic: "Workshop",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const manifest = await readManifest(ws);
    manifest.projectId = "proj-fix-1";
    manifest.brief.studioType = "ingredients";
    manifest.assets = {
      "start-id": {
        assetId: "start-id",
        projectId: "proj-fix-1",
        sceneId: "scene-1",
        jobId: "j0",
        kind: "output",
        relativePath: "assets/scene-1/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "a",
        verified: true,
        downloadedAt: "2026-12-12T00:00:00.000Z",
      },
      "end-id": {
        assetId: "end-id",
        projectId: "proj-fix-1",
        sceneId: "scene-1",
        jobId: "j1",
        kind: "output",
        relativePath: "assets/scene-1/end.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "b",
        verified: true,
        downloadedAt: "2026-12-12T00:00:00.000Z",
      },
    };
    manifest.scenes = [
      {
        id: "scene-1",
        index: 0,
        durationSeconds: 8,
        startPrompt: "Start",
        endPrompt: "End",
        videoPrompt: "Video",
        startImagePath: "assets/scene-1/start.png",
        endImagePath: "assets/scene-1/end.png",
        referenceAssetIds: ["start-id", "end-id", "extra-id"],
        status: "planned",
      },
    ];
    await writeManifest(ws, manifest);

    const projectPayload = {
      id: "proj-fix-1",
      name: "Invalid Input Fix",
      topic: "Workshop",
      orchestrator: "desk",
      status: "running",
      state_revision: 1,
      created_at: "2026-12-12T00:00:00.000Z",
      updated_at: "2026-12-12T00:00:00.000Z",
      state: {
        storyboard: {
          scenes: [
            {
              id: "scene-1",
              durationSeconds: 8,
              startPrompt: "Start",
              endPrompt: "End",
              videoPrompt: "Video",
              referenceAssetIds: ["start-id", "end-id", "extra-id"],
            },
          ],
        },
        scenes: [
          {
            id: "scene-1",
            plan: {
              id: "scene-1",
              durationSeconds: 8,
              startPrompt: "Start",
              endPrompt: "End",
              videoPrompt: "Video",
              referenceAssetIds: ["start-id", "end-id", "extra-id"],
            },
          },
        ],
      },
    };

    const jobsMap = new Map<string, Record<string, unknown>>();
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname.endsWith("/capabilities")) {
        return new Response(
          JSON.stringify({
            orchestrators: ["desk"],
            image: { max_reference_assets: 4 },
            video: { supports_start_end_frames: false, max_reference_assets: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-fix-1")) {
        return new Response(JSON.stringify({ project: projectPayload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-fix-1/assets")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && pathname.endsWith("/projects/proj-fix-1/jobs")) {
        return new Response(JSON.stringify({ jobs: Array.from(jobsMap.values()) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "PATCH" && pathname.endsWith("/projects/proj-fix-1/scenes/scene-1")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const nextRefs = Array.isArray(body.reference_asset_ids)
          ? (body.reference_asset_ids as string[])
          : ["start-id", "extra-id"];
        projectPayload.state_revision += 1;
        projectPayload.state.storyboard.scenes[0]!.referenceAssetIds = nextRefs;
        projectPayload.state.scenes[0]!.plan.referenceAssetIds = nextRefs;
        return new Response(
          JSON.stringify({
            project_id: "proj-fix-1",
            project: projectPayload,
            scene_id: "scene-1",
            scene: {
              id: "scene-1",
              name: "Scene 1",
              role: "hook",
              duration_seconds: 8,
              start_prompt: "Start",
              end_prompt: "End",
              video_prompt: "Video",
              reference_asset_ids: nextRefs,
            },
            state_revision: projectPayload.state_revision,
            storyboard_revision: 1,
            total_duration_seconds: 8,
            changed_fields: ["reference_asset_ids"],
            nodes_to_retry: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && pathname.endsWith("/projects/proj-fix-1/jobs")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        createBodies.push(body);
        jobCounter += 1;
        const jobId = `job-fix-${jobCounter}`;
        const jobRecord = {
          id: jobId,
          project_id: "proj-fix-1",
          scene_id: body.scene_id,
          kind: body.kind,
          node_type: body.node_type,
          status: "failed",
          idempotency_key: `idem-${jobCounter}`,
          assigned_agent: { id: "agent-1", name: "Agent 1" },
          result_asset_ids: [],
          error:
            jobCounter === 1
              ? { code: "invalid_input", message: "reference_file_paths max 2 for video in frames mode", retryable: false }
              : { code: "invalid_input", message: "invalid duration_seconds", retryable: false },
          cancellation_requested: false,
          created_at: `2026-12-12T00:00:0${jobCounter}.000Z`,
          updated_at: `2026-12-12T00:00:0${jobCounter}.000Z`,
        };
        jobsMap.set(jobId, jobRecord);
        return new Response(JSON.stringify({ job_id: jobId }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && pathname.includes("/projects/proj-fix-1/jobs/")) {
        const jobId = pathname.split("/").pop()!;
        return new Response(JSON.stringify({ job: jobsMap.get(jobId) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "not_found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const client = new HttpDeskGatewayClient({
      baseUrl: "http://mock-gateway.local",
      token: "test-token",
    });
    const res = await resumeProject({
      workspaceDir: ws,
      client,
      pollIntervalMs: 10,
      timeoutMs: 2000,
    });

    // scene-1:video failed with fixable invalid_input ("reference_file_paths max 2 for video in frames mode")
    // -> retried once with video_mode: "frames" and [start-id, end-id];
    // second failure ("invalid duration_seconds") is unfixable -> stopped immediately without 3rd retry.
    assert.equal(createBodies.length, 2);
    assert.equal(createBodies[1]?.video_mode, "frames");
    assert.deepEqual(createBodies[1]?.reference_asset_ids, ["start-id", "end-id"]);
    assert.equal(res.failedJobs.length, 1);
    assert.equal(res.failedJobs[0]?.errorCode, "invalid_input");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tmp, { recursive: true, force: true });
  }
});
