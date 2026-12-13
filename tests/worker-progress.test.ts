import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { initWorkspace, readManifest, updateManifest } from "../src/manifest.js";
import type { GatewayJob, GatewayProject, GatewaySubTask, ManifestScene } from "../src/types.js";
import { JobProgressTracker } from "../src/workflow/progressLogger.js";
import { resumeProject, retryScenes } from "../src/workflow/recovery.js";

const CLI_PATH = path.resolve("dist/cli.js");

function makeScene(id: string, index: number): ManifestScene {
  return {
    id,
    index,
    name: `Scene ${index + 1}`,
    role: index === 0 ? "hook" : "body",
    durationSeconds: 5,
    startPrompt: `Start ${id}`,
    endPrompt: `End ${id}`,
    videoPrompt: `Video ${id}`,
    referenceAssetIds: [],
    status: "planned",
  };
}

function makeSubTask(
  index: number,
  status: GatewaySubTask["status"],
  agent: { id: string; name: string } | null,
  error?: { code: string; message: string },
): GatewaySubTask {
  return {
    index,
    taskId: `task-${index}`,
    agentId: agent?.id ?? null,
    agentName: agent?.name ?? null,
    status,
    updatedAt: "2026-12-13T04:00:00.000Z",
    errorCode: error?.code ?? null,
    errorMessage: error?.message ?? null,
  };
}

function makeGatewayJob(overrides: Partial<GatewayJob> = {}): GatewayJob {
  return {
    id: "job-1",
    project_id: "proj-1",
    scene_id: "scene-1",
    job_type: "image",
    node_type: "start",
    status: "running",
    idempotency_key: "idem-1",
    asset_ids: [],
    error_code: null,
    error_message: null,
    retryable: false,
    cancel_requested: false,
    assigned_agent: null,
    created_at: "2026-12-13T04:00:00.000Z",
    updated_at: "2026-12-13T04:00:00.000Z",
    ...overrides,
  };
}

async function captureCliStreams(
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string; json: Record<string, unknown> }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array) => {
    outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    const code = await runCli(argv);
    const stdout = outChunks.join("");
    const stderr = errChunks.join("");
    const json = JSON.parse(stdout) as Record<string, unknown>;
    return { code, stdout, stderr, json };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test("JobProgressTracker deduplicates consecutive identical snapshots, sorts #1..#6, tracks transitions, and derives distribution", () => {
  const lines: string[] = [];
  const tracker = new JobProgressTracker({
    writer: (line) => lines.push(line.trimEnd()),
    now: () => new Date(2026, 11, 13, 11, 2, 39),
  });

  // 1. Initial 6 queued tasks (passed out of order to verify sorting by index ascending)
  const snap1 = makeGatewayJob({
    subTasks: [
      makeSubTask(5, "queued", null),
      makeSubTask(0, "queued", null),
      makeSubTask(2, "queued", null),
      makeSubTask(1, "queued", null),
      makeSubTask(4, "queued", null),
      makeSubTask(3, "queued", null),
    ],
  });
  tracker.observe(snap1);
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    "[11:02:39] scene-1/start #1 -> (queued) | #2 -> (queued) | #3 -> (queued) | #4 -> (queued) | #5 -> (queued) | #6 -> (queued)",
  );
  assert.equal(lines[1], "[11:02:39] scene-1/start summary: 0/6 done, queued=6");

  // 2. Identical consecutive snapshot -> NO new output
  tracker.observe(structuredClone(snap1));
  assert.equal(lines.length, 2);

  // 3. Workers assigned (#1 Koda running, #2 Javn running) -> emits assignment + summary with derived dist
  const snap2 = makeGatewayJob({
    subTasks: [
      makeSubTask(0, "running", { id: "a1", name: "Koda" }),
      makeSubTask(1, "running", { id: "a2", name: "Javn" }),
      makeSubTask(2, "queued", null),
      makeSubTask(3, "queued", null),
      makeSubTask(4, "queued", null),
      makeSubTask(5, "queued", null),
    ],
  });
  tracker.observe(snap2);
  assert.equal(lines.length, 4);
  assert.match(
    lines[2]!,
    /^\[11:02:39\] scene-1\/start #1 -> Koda \(running\) \| #2 -> Javn \(running\) \| #3 -> \(queued\)/,
  );
  assert.equal(
    lines[3],
    "[11:02:39] scene-1/start summary: 0/6 done, running=2, queued=4 | dist: Koda=1, Javn=1",
  );

  // 4. Identical consecutive snapshot again -> NO new output
  tracker.observe(structuredClone(snap2));
  assert.equal(lines.length, 4);

  // 5. Reassigned, succeeded, failed, timeout transitions + explicit agentDistribution
  const snap3 = makeGatewayJob({
    subTasks: [
      makeSubTask(0, "succeeded", { id: "a1", name: "Koda" }),
      makeSubTask(1, "reassigned", { id: "a3", name: "Milo" }),
      makeSubTask(2, "failed", { id: "a2", name: "Javn" }, { code: "upstream_error", message: "502" }),
      makeSubTask(3, "timeout", { id: "a4", name: "Aria" }, { code: "worker_timeout", message: "Timed out" }),
      makeSubTask(4, "running", { id: "a5", name: "Nova" }),
      makeSubTask(5, "queued", null),
    ],
    agentDistribution: { Milo: 1, Nova: 1 },
  });
  tracker.observe(snap3);
  assert.equal(lines.length, 6);
  assert.equal(
    lines[4],
    "[11:02:39] scene-1/start #1 -> Koda (succeeded) | #2 -> Milo (reassigned) | #3 -> Javn (failed: upstream_error) | #4 -> Aria (timeout: worker_timeout) | #5 -> Nova (running) | #6 -> (queued)",
  );
  assert.equal(
    lines[5],
    "[11:02:39] scene-1/start summary: 1/6 done, running=1, reassigned=1, queued=1, failed=1, timeout=1 | dist: Milo=1, Nova=1",
  );

  // 6. Distribution-only change -> emits ONLY summary line
  const snap4 = makeGatewayJob({
    ...snap3,
    agentDistribution: { Milo: 2, Nova: 1 },
  });
  tracker.observe(snap4);
  assert.equal(lines.length, 7);
  assert.equal(
    lines[6],
    "[11:02:39] scene-1/start summary: 1/6 done, running=1, reassigned=1, queued=1, failed=1, timeout=1 | dist: Milo=2, Nova=1",
  );
});

test("JobProgressTracker handles quiet=true and old Gateway fallback without subTasks", () => {
  const quietLines: string[] = [];
  const quietTracker = new JobProgressTracker({
    quiet: true,
    writer: (line) => quietLines.push(line),
  });
  quietTracker.observe(makeGatewayJob({ assigned_agent: { id: "a1", name: "Koda" } }));
  assert.equal(quietLines.length, 0);

  const lines: string[] = [];
  const fallbackTracker = new JobProgressTracker({
    writer: (line) => lines.push(line.trimEnd()),
    now: () => new Date(2026, 11, 13, 9, 5, 1),
  });

  const legacyQueued = makeGatewayJob({
    node_type: "video",
    status: "queued",
    assigned_agent: null,
  });
  fallbackTracker.observe(legacyQueued);
  fallbackTracker.observe(legacyQueued); // deduped
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "[09:05:01] scene-1/video -> (unassigned) (queued)");

  fallbackTracker.observe(
    makeGatewayJob({
      node_type: "video",
      status: "running",
      assigned_agent: { id: "a1", name: "Koda" },
    }),
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[1], "[09:05:01] scene-1/video -> Koda (running)");

  fallbackTracker.observe(
    makeGatewayJob({
      node_type: "video",
      status: "succeeded",
      assigned_agent: { id: "a1", name: "Koda" },
    }),
  );
  assert.equal(lines.length, 3);
  assert.equal(lines[2], "[09:05:01] scene-1/video -> Koda (succeeded)");
});

test("HttpDeskGatewayClient maps subTasks & agentDistribution and stays compatible when omitted", async () => {
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/api/desk/v1/projects/p1/jobs/job-new") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          job: {
            id: "job-new",
            project_id: "p1",
            scene_id: "scene-1",
            kind: "image",
            node_type: "start",
            status: "running",
            cancellation_requested: false,
            assigned_agent: { id: "a1", name: "Koda" },
            result_asset_ids: [],
            subTasks: [
              {
                index: 0,
                taskId: "t-0",
                agentId: "a1",
                agentName: "Koda",
                status: "running",
                updatedAt: "2026-12-13T04:01:00.000Z",
                errorCode: null,
                errorMessage: null,
              },
              {
                index: 1,
                taskId: "t-1",
                agentId: null,
                agentName: null,
                status: "queued",
                updatedAt: "2026-12-13T04:01:00.000Z",
                errorCode: null,
                errorMessage: null,
              },
            ],
            agentDistribution: { Koda: 1 },
            error: null,
            created_at: "2026-12-13T04:00:00.000Z",
            updated_at: "2026-12-13T04:01:00.000Z",
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url === "/api/desk/v1/projects/p1/jobs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jobs: [
            {
              id: "job-legacy",
              project_id: "p1",
              scene_id: "scene-1",
              kind: "video",
              node_type: "video",
              status: "queued",
              cancellation_requested: false,
              result_asset_ids: [],
              error: null,
              created_at: "2026-12-13T04:00:00.000Z",
              updated_at: "2026-12-13T04:00:00.000Z",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "Not found", retryable: false } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const client = new HttpDeskGatewayClient({
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token: "tok",
  });

  try {
    const newJob = await client.getJob("p1", "job-new");
    assert.equal(newJob.subTasks?.length, 2);
    assert.equal(newJob.subTasks?.[0]?.agentName, "Koda");
    assert.equal(newJob.subTasks?.[1]?.agentName, null);
    assert.deepEqual(newJob.agentDistribution, { Koda: 1 });

    const list = await client.listJobs("p1");
    assert.equal(list.items.length, 1);
    assert.equal("subTasks" in list.items[0]!, false);
    assert.equal("agentDistribution" in list.items[0]!, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CLI retry and resume stream stderr before exit, keep stdout strictly one JSON object, and include latest subTasks/agentDistribution on timeout", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-progress-http-"));
  let pollStep = 0;
  let mode: "retry_timeout" | "resume_timeout" | "legacy_timeout" = "retry_timeout";

  const projectPayload: GatewayProject = {
    id: "proj-prog",
    name: "Progress Test",
    description: "Desc",
    topic: "Test",
    aspect_ratio: "16:9",
    orchestrator: "desk",
    studio_type: "ingredients",
    status: "active",
    state_revision: 1,
    storyboard_revision: 1,
    web_url: "http://relay.invalid/projects/proj-prog",
    group_id: null,
    scenes: [
      {
        id: "scene-1",
        name: "Scene 1",
        role: "hook",
        duration_seconds: 5,
        start_prompt: "Start 1",
        end_prompt: "End 1",
        video_prompt: "Video 1",
      },
    ],
    created_at: "2026-12-13T04:00:00.000Z",
    updated_at: "2026-12-13T04:00:00.000Z",
  };

  let createdCounter = 0;
  const createdJobMeta = new Map<string, { kind: string; node_type: string }>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/api/desk/v1/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            api_version: "1.0.0",
            orchestrators: ["desk"],
            image: { enabled: true, supported_aspect_ratios: ["16:9"], max_reference_assets: 4, max_file_size_mb: 10 },
            video: {
              enabled: true,
              supported_durations_seconds: [5],
              max_duration_seconds: 10,
              supported_aspect_ratios: ["16:9"],
              max_reference_assets: 2,
              max_file_size_mb: 10,
              supports_start_end_frames: false,
            },
            groups_enabled: false,
            polling_interval_ms: 50,
            idempotency_ttl_seconds: 60,
          }),
        );
        return;
      }
      if (req.method === "GET" && url === "/api/desk/v1/projects/proj-prog") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            project: {
              id: projectPayload.id,
              name: projectPayload.name,
              description: projectPayload.description,
              orchestrator: "desk",
              studio_type: "ingredients",
              state_revision: 1,
              state: {
                aspectRatio: "16:9",
                storyboard: {
                  scenes: [
                    {
                      id: "scene-1",
                      name: "Scene 1",
                      role: "hook",
                      durationSeconds: 5,
                      startPrompt: "Start 1",
                      endPrompt: "End 1",
                      videoPrompt: "Video 1",
                    },
                  ],
                },
              },
              created_at: projectPayload.created_at,
              updated_at: projectPayload.updated_at,
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && url === "/api/desk/v1/projects/proj-prog/jobs") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }
      if (req.method === "GET" && url === "/api/desk/v1/projects/proj-prog/assets") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      if (req.method === "POST" && url === "/api/desk/v1/projects/proj-prog/jobs") {
        createdCounter += 1;
        const jobId = `job-${createdCounter}`;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          kind?: string;
          node_type?: string;
        };
        createdJobMeta.set(jobId, {
          kind: body.kind ?? (body.node_type === "video" ? "video" : "image"),
          node_type: body.node_type ?? "video",
        });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ job_id: jobId }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/api/desk/v1/projects/proj-prog/jobs/")) {
        const jobId = url.split("/").pop()!;
        const meta = createdJobMeta.get(jobId) ?? { kind: "video", node_type: "video" };
        pollStep += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (mode === "legacy_timeout") {
          res.end(
            JSON.stringify({
              job: {
                id: jobId,
                project_id: "proj-prog",
                scene_id: "scene-1",
                kind: meta.kind,
                node_type: meta.node_type,
                status: "running",
                cancellation_requested: false,
                assigned_agent: { id: "a1", name: "Koda" },
                result_asset_ids: [],
                error: null,
                created_at: "2026-12-13T04:00:00.000Z",
                updated_at: `2026-12-13T04:00:0${Math.min(9, pollStep)}.000Z`,
              },
            }),
          );
          return;
        }
        // Snapshot 1 & 2 identical on poll 1 & 2, then snapshot 3 changes on poll >= 3
        const isFirstWave = pollStep <= 2;
        res.end(
          JSON.stringify({
            job: {
              id: jobId,
              project_id: "proj-prog",
              scene_id: "scene-1",
              kind: meta.kind,
              node_type: meta.node_type,
              status: "running",
              cancellation_requested: false,
              assigned_agent: { id: "a1", name: "Koda" },
              result_asset_ids: [],
              subTasks: isFirstWave
                ? [
                    makeSubTask(0, "running", { id: "a1", name: "Koda" }),
                    makeSubTask(1, "queued", null),
                  ]
                : [
                    makeSubTask(0, "succeeded", { id: "a1", name: "Koda" }),
                    makeSubTask(1, "running", { id: "a2", name: "Javn" }),
                  ],
              agentDistribution: isFirstWave ? { Koda: 1 } : { Javn: 1 },
              error: null,
              created_at: "2026-12-13T04:00:00.000Z",
              updated_at: `2026-12-13T04:00:0${Math.min(9, pollStep)}.000Z`,
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Not found", retryable: false } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await initWorkspace(
      tmpDir,
      {
        title: "Progress Test",
        topic: "Test",
        summary: "Test",
        targetDurationSeconds: 5,
        aspectRatio: "16:9",
        studioType: "ingredients",
        referenceFiles: [],
        createdAt: "2026-12-13T04:00:00.000Z",
      },
      { project: projectPayload },
    );
    await updateManifest(tmpDir, (m) => ({
      ...m,
      scenes: [makeScene("scene-1", 0)],
    }));

    // 1. Spawn real CLI process for `retry` timeout and verify stderr arrives BEFORE stdout/exit
    mode = "retry_timeout";
    pollStep = 0;
    const spawned = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
      stderrArrivedBeforeClose: boolean;
    }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          CLI_PATH,
          "retry",
          "--workspace",
          tmpDir,
          "--relay-url",
          baseUrl,
          "--gateway",
          "http",
          "--scene",
          "scene-1",
          "--node",
          "video",
          "--count",
          "2",
          "--poll-interval-ms",
          "50",
          "--timeout-ms",
          "220",
        ],
        {
          env: { ...process.env, MUSE_DESK_TOKEN: "test-token" },
        },
      );
      let stdout = "";
      let stderr = "";
      let stderrArrivedBeforeClose = false;
      child.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
        if (stdout.length === 0) {
          stderrArrivedBeforeClose = true;
        }
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code, stdout, stderr, stderrArrivedBeforeClose });
      });
    });

    assert.equal(spawned.code, 0);
    assert.equal(spawned.stderrArrivedBeforeClose, true);
    const retryJson = JSON.parse(spawned.stdout) as Record<string, unknown>;
    assert.equal(retryJson.ok, true, JSON.stringify(retryJson));
    assert.equal(retryJson.timedOut, true, JSON.stringify(retryJson));
    assert.ok(Array.isArray(retryJson.subTasks), `Missing subTasks in: ${JSON.stringify(retryJson)} | stderr: ${spawned.stderr}`);
    assert.ok(retryJson.agentDistribution && typeof retryJson.agentDistribution === "object");
    const retryJob = retryJson.job as Record<string, unknown>;
    assert.ok(Array.isArray(retryJob.subTasks));
    assert.ok(retryJob.agentDistribution && typeof retryJob.agentDistribution === "object");
    const retryResults = retryJson.results as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(retryResults[0]?.subTasks));
    assert.ok(retryResults[0]?.agentDistribution && typeof retryResults[0]?.agentDistribution === "object");
    assert.ok(Array.isArray((retryResults[0]?.job as Record<string, unknown>)?.subTasks));

    // Verify stderr has deduped progress lines (initial + wave1 + wave2, NOT duplicated on poll 2)
    const stderrLines = spawned.stderr.trim().split("\n");
    assert.ok(stderrLines.some((l) => l.includes("#1 -> Koda (running) | #2 -> (queued)")));
    assert.ok(stderrLines.some((l) => l.includes("summary: 0/2 done, running=1, queued=1 | dist: Koda=1")));
    const wave1Matches = stderrLines.filter((l) =>
      l.includes("#1 -> Koda (running) | #2 -> (queued)"),
    );
    assert.equal(wave1Matches.length, 1);

    // 2. Test `--quiet` suppresses stderr completely on `retry`
    await updateManifest(tmpDir, (m) => ({
      ...m,
      jobs: {},
      scenes: [makeScene("scene-1", 0)],
    }));
    pollStep = 0;
    const prevToken = process.env.MUSE_DESK_TOKEN;
    process.env.MUSE_DESK_TOKEN = "test-token";
    const quietRetry = await captureCliStreams([
      "retry",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--scene",
      "scene-1",
      "--node",
      "video",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "120",
      "--quiet",
    ]);
    assert.equal(quietRetry.code, 0, JSON.stringify(quietRetry.json));
    assert.equal(quietRetry.stderr, "");
    assert.equal(quietRetry.json.timedOut, true);

    // 3. Test `--no-wait` on `retry` emits no stderr
    await updateManifest(tmpDir, (m) => ({
      ...m,
      jobs: {},
      scenes: [makeScene("scene-1", 0)],
    }));
    const noWaitRetry = await captureCliStreams([
      "retry",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--scene",
      "scene-1",
      "--node",
      "video",
      "--no-wait",
    ]);
    assert.equal(noWaitRetry.code, 0, JSON.stringify(noWaitRetry.json));
    assert.equal(noWaitRetry.stderr, "");

    // 4. Test `resume` timeout includes activeJobs with latest subTasks & agentDistribution
    await updateManifest(tmpDir, (m) => ({
      ...m,
      jobs: {},
      pendingIntents: [],
      scenes: [makeScene("scene-1", 0)],
    }));
    mode = "resume_timeout";
    pollStep = 0;
    const resumeTimeout = await captureCliStreams([
      "resume",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--no-keyframes",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "220",
    ]);
    assert.equal(resumeTimeout.code, 0);
    assert.equal(resumeTimeout.json.timedOut, true);
    assert.ok(resumeTimeout.stderr.includes("scene-1/video"));
    const activeJobs = resumeTimeout.json.activeJobs as Array<Record<string, unknown>>;
    assert.equal(activeJobs.length, 1);
    assert.ok(Array.isArray(activeJobs[0]?.subTasks));
    assert.ok(activeJobs[0]?.agentDistribution);

    // Verify manifest persisted subTasks & agentDistribution via hasJobChanged + reconcileJob
    const savedManifest = await readManifest(tmpDir);
    const savedJob = Object.values(savedManifest.jobs)[0]!;
    assert.ok(Array.isArray(savedJob.subTasks));
    assert.ok(savedJob.agentDistribution);

    // 5. Test `resume --sync-only` emits NO wait-loop stderr
    const syncOnlyResume = await captureCliStreams([
      "resume",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--sync-only",
    ]);
    assert.equal(syncOnlyResume.code, 0);
    assert.equal(syncOnlyResume.stderr, "");

    // 6. Test `resume --quiet` suppresses stderr
    const quietResume = await captureCliStreams([
      "resume",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--no-keyframes",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "120",
      "-q",
    ]);
    assert.equal(quietResume.code, 0);
    assert.equal(quietResume.stderr, "");

    // 7. Test legacy Gateway (no subTasks / agentDistribution) on both retry and resume timeout
    await updateManifest(tmpDir, (m) => ({
      ...m,
      jobs: {},
      scenes: [makeScene("scene-1", 0)],
    }));
    mode = "legacy_timeout";
    pollStep = 0;
    const legacyRetry = await captureCliStreams([
      "retry",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--scene",
      "scene-1",
      "--node",
      "video",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "130",
    ]);
    assert.equal(legacyRetry.code, 0);
    assert.equal(legacyRetry.json.timedOut, true);
    assert.equal("subTasks" in legacyRetry.json, false);
    assert.equal("agentDistribution" in legacyRetry.json, false);
    assert.ok(legacyRetry.stderr.includes("scene-1/video -> Koda (running)"));

    await updateManifest(tmpDir, (m) => ({
      ...m,
      jobs: {},
      pendingIntents: [],
      scenes: [makeScene("scene-1", 0)],
    }));
    pollStep = 0;
    const legacyResume = await captureCliStreams([
      "resume",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--gateway",
      "http",
      "--no-keyframes",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "130",
    ]);
    assert.equal(legacyResume.code, 0);
    assert.equal(legacyResume.json.timedOut, true);
    const legacyActiveJobs = legacyResume.json.activeJobs as Array<Record<string, unknown>>;
    assert.equal(legacyActiveJobs.length, 1);
    assert.equal("subTasks" in legacyActiveJobs[0]!, false);
    assert.equal("agentDistribution" in legacyActiveJobs[0]!, false);
    assert.ok(legacyResume.stderr.includes("scene-1/video -> Koda (running)"));

    // 8. Verify --help includes --quiet
    const helpRes = await captureCliStreams(["--help"]);
    assert.ok((helpRes.json.globalFlags as string[]).includes("--quiet, -q"));
    const retryHelp = await captureCliStreams(["retry", "--help"]);
    assert.ok(String(retryHelp.json.usage).includes("--quiet"));
    const resumeHelp = await captureCliStreams(["resume", "--help"]);
    assert.ok(String(resumeHelp.json.usage).includes("--quiet"));
    if (prevToken === undefined) {
      delete process.env.MUSE_DESK_TOKEN;
    } else {
      process.env.MUSE_DESK_TOKEN = prevToken;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("cinema_manager resumeProject emits deduplicated subTasks progress during polling and respects quiet", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-cm-progress-"));
  let pollCount = 0;
  const client = new HttpDeskGatewayClient({
    baseUrl: "http://relay.invalid",
    token: "test-token",
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/capabilities")) {
        return new Response(JSON.stringify({ media: ["image", "video"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.endsWith("/manager")) {
        return new Response(JSON.stringify({ manager: { enabled: 1, status: "running" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.endsWith("/assets")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.endsWith("/jobs")) {
        pollCount += 1;
        const job = {
          id: "cm-job-1",
          project_id: "proj-cm",
          scene_id: "scene-1",
          kind: "image",
          node_type: "start",
          status: "running",
          cancellation_requested: false,
          result_asset_ids: [],
          subTasks:
            pollCount <= 2
              ? [makeSubTask(0, "running", { id: "a1", name: "Koda" })]
              : [makeSubTask(0, "running", { id: "a2", name: "Javn" })],
          agentDistribution: pollCount <= 2 ? { Koda: 1 } : { Javn: 1 },
          error: null,
          created_at: "2026-12-13T04:00:00.000Z",
          updated_at: "2026-12-13T04:00:01.000Z",
        };
        return new Response(JSON.stringify({ jobs: pollCount >= 2 ? [job] : [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          project: {
            id: "proj-cm",
            name: "CM Progress",
            orchestrator: "cinema_manager",
            manager: { enabled: 1, status: "running" },
            state_revision: 1,
            state: {
              storyboard: {
                scenes: [{ id: "scene-1", durationSeconds: 5, startPrompt: "A", videoPrompt: "B" }],
              },
            },
            created_at: "2026-12-13T04:00:00.000Z",
            updated_at: "2026-12-13T04:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  try {
    await initWorkspace(
      tmpDir,
      {
        title: "CM Progress",
        topic: "Test",
        summary: "Test",
        targetDurationSeconds: 5,
        aspectRatio: "16:9",
        referenceFiles: [],
        createdAt: "2026-12-13T04:00:00.000Z",
      },
      { orchestrator: "cinema_manager" },
    );
    await updateManifest(tmpDir, (m) => ({
      ...m,
      projectId: "proj-cm",
      scenes: [makeScene("scene-1", 0)],
    }));

    const lines: string[] = [];
    const res = await resumeProject({
      workspaceDir: tmpDir,
      client,
      pollIntervalMs: 50,
      timeoutMs: 140,
      progressWriter: (line) => lines.push(line.trimEnd()),
    });
    assert.equal(res.timedOut, true);
    assert.ok(lines.some((l) => l.includes("scene-1/start #1 -> Koda (running)")));

    const quietLines: string[] = [];
    await resumeProject({
      workspaceDir: tmpDir,
      client,
      pollIntervalMs: 50,
      timeoutMs: 60,
      quiet: true,
      progressWriter: (line) => quietLines.push(line),
    });
    assert.equal(quietLines.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
