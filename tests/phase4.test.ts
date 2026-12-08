import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  GatewayError,
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  buildCreateJobPayload,
  computePayloadFingerprint,
  createIdempotencyKey,
  downloadVerifyAndRegisterAsset,
  exportProject,
  initWorkspace,
  planProject,
  readManifest,
  reconcileJob,
  reconcileProjectSnapshot,
  recordIntent,
  resumeProject,
  retryScene,
  runFfprobe,
  synthesizeMockMp4,
  synthesizeMockPng,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runCliJson(
  args: string[],
  env?: Record<string, string>,
): Promise<{
  exitCode: number;
  json: Record<string, unknown>;
}> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: env ? { ...process.env, ...env } : process.env,
    });
    return {
      exitCode: 0,
      json: JSON.parse(stdout) as Record<string, unknown>,
    };
  } catch (err) {
    const execErr = err as { code?: number; stdout?: string; stderr?: string };
    const stdout = execErr.stdout ?? "";
    return {
      exitCode: typeof execErr.code === "number" ? execErr.code : 1,
      json: JSON.parse(stdout) as Record<string, unknown>,
    };
  }
}

test("CLI accepts global flags before subcommanded commands (group, config) and validates member JSON", async () => {
  const tmp = await makeTempDir("desk-p4-cli-");
  try {
    const ws = path.join(tmp, "ws");
    const cfgPath = path.join(tmp, "config.json");
    const mockState = path.join(tmp, "mock-state.json");

    const setRes = await runCliJson([
      "--config",
      cfgPath,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
      "config",
      "set",
    ]);
    assert.equal(setRes.exitCode, 0);
    assert.equal(setRes.json.command, "config set");

    const showRes = await runCliJson(["--config", cfgPath, "config", "show"]);
    assert.equal(showRes.exitCode, 0);
    assert.equal(showRes.json.command, "config show");

    const initRes = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "init",
      "--title",
      "Subcmd Test",
      "--duration",
      "8",
    ]);
    assert.equal(initRes.exitCode, 0);

    // Invalid member JSON returns invalid_arguments instead of raw SyntaxError
    const badMembers = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "create",
      "--name",
      "Review Room",
      "--members",
      "[bad-json",
    ]);
    assert.equal(badMembers.exitCode, 1);
    assert.equal((badMembers.json.error as { code: string }).code, "invalid_arguments");

    // Global flags BEFORE `group` subcommand must work
    const grpCreate = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "create",
      "--name",
      "Review Room",
    ]);
    assert.equal(grpCreate.exitCode, 0);
    assert.equal(grpCreate.json.command, "group create");
    const grpId = (grpCreate.json.group as { id: string }).id;

    // Post 3 messages and test paginated cursor (`limit`, `after`, `before`)
    await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "send",
      "--text",
      "Note 1: checking lighting",
    ]);
    await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "send",
      "--mention",
      "Visual Agent",
      "--text",
      "Verify keyframe exposure",
    ]);

    const page1 = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "messages",
      "--limit",
      "2",
    ]);
    assert.equal(page1.exitCode, 0);
    assert.equal((page1.json.items as unknown[]).length, 2);
    assert.equal(page1.json.hasMore, true);
    const cursor = page1.json.nextCursor as string;

    const page2 = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "messages",
      "--limit",
      "2",
      "--after",
      cursor,
    ]);
    assert.equal(page2.exitCode, 0);
    assert.equal((page2.json.items as unknown[]).length, 1);
    assert.equal(page2.json.hasMore, false);

    // group link & group update
    const linked = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "link",
      "--group-id",
      grpId,
    ]);
    assert.equal(linked.exitCode, 0);

    const updated = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "update",
      "--name",
      "Updated Room",
    ]);
    assert.equal(updated.exitCode, 0);
    assert.equal((updated.json.group as { name: string }).name, "Updated Room");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("HttpDeskGatewayClient handles query encoding, non-JSON 502 errors, and body-read timeouts", async () => {
  const urls: string[] = [];
  let downloadCalls = 0;

  const client = new HttpDeskGatewayClient({
    baseUrl: "https://relay.example.com/api/desk/v1/",
    token: "tok-super-secret-value",
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);

      if (url.endsWith("/jobs")) {
        return new Response(
          JSON.stringify({ jobs: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({ items: [], has_more: false, next_cursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/assets/a1")) {
        downloadCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png" }),
          arrayBuffer: async () => {
            throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
          },
        } as unknown as Response;
      }

      if (url.includes("/capabilities")) {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "Content-Type": "text/html" },
        });
      }

      return new Response("not-json", { status: 200 });
    },
  });

  await client.listJobs("proj/1", {
    scene_id: "scene 1",
    status: "running",
  });
  assert.equal(
    urls[0],
    "https://relay.example.com/api/desk/v1/projects/proj%2F1/jobs",
  );

  await client.listGroupMessages("proj/1", "grp 1", {
    limit: 25,
    before: "2026-12-08T10:00:00.000Z",
    before_id: "cur+1",
  });
  assert.equal(
    urls[1],
    "https://relay.example.com/api/desk/v1/projects/proj%2F1/groups/grp%201/messages?limit=25&before=2026-12-08T10%3A00%3A00.000Z&before_id=cur%2B1",
  );

  // Non-JSON 502 must produce retryable GatewayError
  await assert.rejects(
    () => client.getCapabilities(),
    (err: unknown) =>
      err instanceof GatewayError &&
      err.status === 502 &&
      err.code === "http_502" &&
      err.retryable === true &&
      err.message.includes("502 Bad Gateway"),
  );

  // Stream abort during downloadAssetContent must map to retryable network_error
  await assert.rejects(
    () => client.downloadAssetContent("proj_1", "a1"),
    (err: unknown) =>
      err instanceof GatewayError &&
      err.status === 0 &&
      err.code === "network_error" &&
      err.retryable === true,
  );
  assert.equal(downloadCalls, 1);

  // Malformed JSON on 200 must map to non-retryable invalid_json_response
  await assert.rejects(
    () => client.getProject("proj_1"),
    (err: unknown) =>
      err instanceof GatewayError &&
      err.status === 200 &&
      err.code === "invalid_json_response" &&
      err.retryable === false,
  );
});

test("Failed download verification never registers asset or leaves temp files in project.json", async () => {
  const tmp = await makeTempDir("desk-p4-verify-");
  try {
    const ws = path.join(tmp, "ws");
    await initWorkspace(ws, {
      title: "Verify Guard",
      topic: "Media integrity check",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    const validPng = await synthesizeMockPng({ useFfmpeg: true });
    const wrongHash = "0".repeat(64);
    const baseClient = new MockDeskGatewayClient({
      statePath: path.join(tmp, "mock.json"),
    });

    // Override download/getAsset to simulate corrupted PNG bytes + checksum mismatch
    const stubClient = Object.create(baseClient) as MockDeskGatewayClient;
    stubClient.getAsset = async () => ({
      id: "asset_bad_png",
      project_id: "proj_1",
      scene_id: "scene-1",
      job_id: "job_1",
      kind: "image",
      filename: "start.png",
      content_type: "image/png",
      size_bytes: validPng.byteLength,
      sha256: wrongHash,
      is_export: false,
      content_url: "/content",
      created_at: "2026-12-08T10:00:00.000Z",
    });
    stubClient.downloadAssetContent = async () => ({
      data: Buffer.from("NOT_A_PNG_FILE"),
      contentType: "image/png",
      sha256: wrongHash,
      filename: "start.png",
    });

    await assert.rejects(
      () =>
        downloadVerifyAndRegisterAsset({
          workspaceDir: ws,
          client: stubClient,
          projectId: "proj_1",
          assetId: "asset_bad_png",
          sceneId: "scene-1",
          jobId: "job_1",
          nodeType: "start",
        }),
      /SHA-256 verification failed/i,
    );

    // Asset must NOT be registered and no .tmp-* file left in assets/
    const manifest = await readManifest(ws);
    assert.equal(manifest.assets.asset_bad_png, undefined);
    const assetEntries = await readdir(path.join(ws, "assets"));
    assert.equal(
      assetEntries.some((f) => f.startsWith(".tmp-")),
      false,
    );

    // Also test corrupt PNG header with matching SHA-256
    const badBytes = Buffer.from("CORRUPTED_IMAGE_BYTES");
    const badSha = createHash("sha256").update(badBytes).digest("hex");
    stubClient.getAsset = async () => ({
      id: "asset_corrupt_hdr",
      project_id: "proj_1",
      scene_id: "scene-1",
      job_id: "job_2",
      kind: "image",
      filename: "start.png",
      content_type: "image/png",
      size_bytes: badBytes.byteLength,
      sha256: badSha,
      is_export: false,
      content_url: "/content",
      created_at: "2026-12-08T10:00:00.000Z",
    });
    stubClient.downloadAssetContent = async () => ({
      data: badBytes,
      contentType: "image/png",
      sha256: badSha,
      filename: "start.png",
    });

    await assert.rejects(
      () =>
        downloadVerifyAndRegisterAsset({
          workspaceDir: ws,
          client: stubClient,
          projectId: "proj_1",
          assetId: "asset_corrupt_hdr",
          sceneId: "scene-1",
          jobId: "job_2",
          nodeType: "start",
        }),
      /Invalid PNG header/i,
    );

    const manifest2 = await readManifest(ws);
    assert.equal(manifest2.assets.asset_corrupt_hdr, undefined);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Crash recovery handles create_project drop, multi-ref upload_asset recovery, and start-node failure without re-running end", async () => {
  const tmp = await makeTempDir("desk-p4-recover-");
  try {
    const ws = path.join(tmp, "ws");
    const mockState = path.join(tmp, "mock.json");
    const cfgPath = path.join(tmp, "config.json");
    const refA = path.join(tmp, "a.png");
    const refB = path.join(tmp, "b.png");

    await writeFile(refA, await synthesizeMockPng({ color: "#111111", useFfmpeg: true }));
    await writeFile(refB, await synthesizeMockPng({ color: "#222222", useFfmpeg: true }));

    const client = new MockDeskGatewayClient({
      statePath: mockState,
      pollsToComplete: 1,
      useFfmpeg: true,
    });

    // 1. Simulate init with pre-existing workspace check (must not copy refs when workspace exists)
    const wsPre = path.join(tmp, "ws-pre");
    await initWorkspace(wsPre, {
      title: "Pre",
      topic: "Pre",
      summary: "Pre",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });
    await runCliJson(["--config", cfgPath, "--gateway", "mock", "--mock-state", mockState, "config", "set"]);
    const dupInit = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      wsPre,
      "init",
      "--title",
      "Dup",
      "--ref",
      refA,
    ]);
    assert.equal(dupInit.exitCode, 1);
    assert.equal((dupInit.json.error as { code: string }).code, "workspace_exists");
    const preRefs = await readdir(path.join(wsPre, "refs"));
    assert.equal(preRefs.length, 0);

    // 2. Simulate create_project crash after Gateway persisted project
    await initWorkspace(ws, {
      title: "Project Drop",
      topic: "Crash on create_project",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });
    const projPayload = {
      name: "Project Drop",
      description: "8s",
      topic: "Crash on create_project",
      aspect_ratio: "16:9",
      orchestrator: "desk" as const,
      brief: { summary: "8s", target_duration_seconds: 8 },
    };
    const projKey = createIdempotencyKey("proj-drop");
    await recordIntent(ws, {
      kind: "create_project",
      idempotencyKey: projKey,
      payload: projPayload,
    });
    await client.armSimulatedConnectionDrop(1);
    await assert.rejects(() => client.createProject(projPayload, projKey));

    // Resume syncOnly recovers the exact projectId
    const resProj = await resumeProject({ workspaceDir: ws, client, syncOnly: true });
    assert.ok(resProj.manifest.projectId);
    assert.equal(resProj.recoveredIntents[0]?.kind, "create_project");
    assert.equal(resProj.recoveredIntents[0]?.resolvedId, resProj.manifest.projectId);

    // 3. Multi-ref upload_asset recovery: upload a.png normally, leave b.png intent pending while Gateway already has b.png
    const bytesA = await readFile(refA);
    const bytesB = await readFile(refB);
    const shaB = createHash("sha256").update(bytesB).digest("hex");
    await writeFile(path.join(ws, "refs/a.png"), bytesA);
    await writeFile(path.join(ws, "refs/b.png"), bytesB);
    const m1 = await readManifest(ws);
    m1.brief.referenceFiles = ["refs/a.png", "refs/b.png"];
    await (await import("../src/manifest.js")).writeManifest(ws, m1);

    await client.uploadAsset(resProj.manifest.projectId!, {
      kind: "reference",
      filename: "a.png",
      content_type: "image/png",
      content_base64: bytesA.toString("base64"),
    });
    const remoteB = await client.uploadAsset(resProj.manifest.projectId!, {
      kind: "reference",
      filename: "b.png",
      content_type: "image/png",
      content_base64: bytesB.toString("base64"),
    });
    await recordIntent(ws, {
      kind: "upload_asset",
      idempotencyKey: "idem-upload-b",
      payload: { filename: "b.png", sha256: shaB, kind: "reference" },
    });

    const resUpload = await resumeProject({ workspaceDir: ws, client, syncOnly: true });
    const recoveredB = resUpload.recoveredIntents.find((i) => i.idempotencyKey === "idem-upload-b");
    assert.equal(recoveredB?.resolvedId, remoteB.id);

    // 4. Plan + test start node failure reconciled in manifest & selective retry on start
    await planProject({ workspaceDir: ws, client });
    const mPlanned = await readManifest(ws);
    const s1 = mPlanned.scenes[0]!;
    const caps = await client.getCapabilities();

    await client.setTargetFailure("scene-1:start", {
      errorCode: "model_busy",
      errorMessage: "Start frame worker busy",
      retryable: true,
      remainingFailures: 1,
    });
    const startJob = await client.createJob(
      mPlanned.projectId!,
      buildCreateJobPayload(mPlanned, s1, "start", caps),
      createIdempotencyKey("s1-start-fail"),
    );
    const polledStart = await client.getJob(mPlanned.projectId!, startJob.id);
    assert.equal(polledStart.status, "failed");
    const mAfterReconcile = await reconcileJob(ws, polledStart);
    assert.equal(mAfterReconcile.scenes[0]?.status, "failed");

    // retryScene without --node should pick `start` automatically
    const retriedStart = await retryScene({
      workspaceDir: ws,
      client,
      sceneId: "scene-1",
      pollIntervalMs: 20,
    });
    assert.equal(retriedStart.nodeType, "start");
    assert.equal(retriedStart.job.status, "succeeded");
    assert.deepEqual(retriedStart.downloadedAssets, ["assets/scene-1/start.png"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("exportProject probes staged output before rename and rejects duration mismatch beyond 1 frame", async () => {
  const tmp = await makeTempDir("desk-p4-export-");
  try {
    const ws = path.join(tmp, "ws");
    await initWorkspace(ws, {
      title: "Duration Guard",
      topic: "Strict 1-frame tolerance",
      summary: "10s target with 4s clip",
      targetDurationSeconds: 10,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    const m = await readManifest(ws);
    // Give scene-1 only a 4s clip while targetDurationSeconds is 10s
    const shortMp4 = await synthesizeMockMp4({ durationSeconds: 4, useFfmpeg: true });
    const clipRel = "assets/scene-1/video.mp4";
    await mkdir(path.dirname(path.join(ws, clipRel)), { recursive: true });
    await writeFile(path.join(ws, clipRel), shortMp4);

    m.scenes = [
      {
        id: "scene-1",
        index: 0,
        name: "Only Scene",
        role: "hook",
        durationSeconds: 4,
        startPrompt: "A",
        endPrompt: "B",
        videoPrompt: "C",
        referenceAssetIds: [],
        videoPath: clipRel,
        status: "ready",
      },
    ];
    await (await import("../src/manifest.js")).writeManifest(ws, m);

    // 4s concat padded vs 10s target -> delta ~6s >> 1/24s -> MUST throw and NOT leave exports/final.mp4
    await assert.rejects(
      () => exportProject({ workspaceDir: ws, fps: 24, skipUpload: true }),
      /Export verification failed/i,
    );
    await assert.rejects(() => stat(path.join(ws, "exports/final.mp4")));

    // Now set targetDurationSeconds to 4 and export -> succeeds within +-1 frame
    const m2 = await readManifest(ws);
    m2.brief.targetDurationSeconds = 4;
    await (await import("../src/manifest.js")).writeManifest(ws, m2);

    const exported = await exportProject({ workspaceDir: ws, fps: 24, skipUpload: true });
    assert.equal(exported.qaReport.passed, true);
    const probe = await runFfprobe(path.join(ws, "exports/final.mp4"));
    assert.ok(Math.abs(probe.durationSeconds - 4) <= 1 / 24);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Relay seam alignment: plan 409 revision_conflict, Step 2b job replay without idempotency_key, and CLI flags", async () => {
  const tmp = await makeTempDir("desk-p4-seams-");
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

    // 1. CLI init validates title <= 80, brief <= 500, UUIDs on --recipient & --openai-agent-id
    const badTitle = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      path.join(tmp, "ws-bad1"),
      "init",
      "--title",
      "x".repeat(81),
      "--no-remote",
    ]);
    assert.equal(badTitle.exitCode, 1);
    assert.equal((badTitle.json.error as { code: string }).code, "invalid_arguments");

    const badRecipient = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      path.join(tmp, "ws-bad2"),
      "init",
      "--title",
      "Valid",
      "--recipient",
      "not-a-uuid",
      "--no-remote",
    ]);
    assert.equal(badRecipient.exitCode, 1);
    assert.equal((badRecipient.json.error as { code: string }).code, "invalid_arguments");

    const recipientUuid = "11111111-1111-1111-1111-111111111111";
    const agentUuid = "22222222-2222-2222-2222-222222222222";
    const okInit = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "init",
      "--title",
      "Relay Seams",
      "--duration",
      "8",
      "--recipient",
      recipientUuid,
      "--openai-agent-id",
      agentUuid,
      "--group",
    ]);
    assert.equal(okInit.exitCode, 0);
    const mInit = await readManifest(ws);
    assert.deepEqual(mInit.brief.museRecipients, [recipientUuid]);
    assert.equal(mInit.brief.openaiAgentId, agentUuid);

    // 2. CLI group messages rejects --before without --before-id
    const badCursor = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "messages",
      "--before",
      "2026-12-08T10:00:00.000Z",
    ]);
    assert.equal(badCursor.exitCode, 1);
    assert.equal((badCursor.json.error as { code: string }).code, "invalid_arguments");

    const okCursor = await runCliJson([
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "group",
      "messages",
      "--before",
      "2026-12-08T10:00:00.000Z",
      "--before-id",
      "33333333-3333-3333-3333-333333333333",
    ]);
    assert.equal(okCursor.exitCode, 0);

    // 3. planProject surfaces non-retryable 409 revision_conflict with status --sync guidance
    const client = new MockDeskGatewayClient({ statePath: mockState, pollsToComplete: 1 });
    await client.updateProject(mInit.projectId!, { description: "Remote edit bumped rev" });

    await assert.rejects(
      () => planProject({ workspaceDir: ws, client }),
      (err: unknown) =>
        err instanceof GatewayError &&
        err.status === 409 &&
        err.code === "revision_conflict" &&
        err.retryable === false &&
        /status --sync/.test(err.message) &&
        /plan --force/.test(err.message),
    );

    // 4. resumeProject Step 2b replays createJob with same idempotencyKey when listJobs omits idempotency_key
    const wsHttp = path.join(tmp, "ws-http-replay");
    const projId = "44444444-4444-4444-4444-444444444444";
    const jobId = "55555555-5555-5555-5555-555555555555";
    const recordedKey = "job-scene-1-video-replay01";
    const replayedKeys: string[] = [];
    let jobFetchCount = 0;

    const httpClient = new HttpDeskGatewayClient({
      baseUrl: "https://relay.example.com",
      token: "sk-desk-test-token",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;

        if (url.endsWith("/capabilities")) {
          return new Response(
            JSON.stringify({
              can_create_projects: true,
              projects: [{ project_id: projId, scope: "write" }],
              media: ["image", "video"],
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && url.endsWith(`/projects/${projId}`)) {
          return new Response(
            JSON.stringify({
              project: {
                id: projId,
                tool_id: "cinemaflow",
                name: "Replay Test",
                description: "8s",
                openai_agent_id: "",
                state_revision: 1,
                orchestrator: "desk",
                state: {
                  topic: "Replay",
                  storyboard: {
                    topic: "Replay",
                    category: "creative",
                    totalDurationSeconds: 8,
                    scenes: [
                      {
                        id: "scene-1",
                        nameVi: "Hook",
                        role: "hook",
                        durationSeconds: 8,
                        startPrompt: "A",
                        endPrompt: "B",
                        videoPrompt: "C",
                      },
                    ],
                  },
                },
                status: "active",
                muse_recipients: [],
                rr_cursors: { image: 0, video: 0, chat: 0 },
                created_at: "2026-12-08T10:00:00.000Z",
                updated_at: "2026-12-08T10:00:00.000Z",
              },
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && url.endsWith(`/projects/${projId}/jobs`)) {
          jobFetchCount += 1;
          return new Response(
            JSON.stringify({
              jobs:
                jobFetchCount === 1
                  ? []
                  : [
                      {
                        id: jobId,
                        project_id: projId,
                        scene_id: "scene-1",
                        kind: "video",
                        node_type: "video",
                        status: "failed",
                        cancellation_requested: false,
                        result_asset_ids: [],
                        error: { code: "job_timeout_300s", retryable: true },
                        created_at: "2026-12-08T10:00:00.000Z",
                        updated_at: "2026-12-08T10:05:00.000Z",
                      },
                    ],
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith(`/projects/${projId}/jobs`)) {
          replayedKeys.push(headers["Idempotency-Key"] ?? "");
          return new Response(JSON.stringify({ job_id: jobId }), { status: 202 });
        }
        if (method === "GET" && url.endsWith(`/projects/${projId}/assets`)) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      },
    });

    await initWorkspace(wsHttp, {
      title: "Replay Test",
      topic: "Replay",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });
    const mHttp = await readManifest(wsHttp);
    mHttp.projectId = projId;
    mHttp.stateRevision = 1;
    mHttp.storyboardRevision = 1;
    mHttp.scenes = [
      {
        id: "scene-1",
        index: 0,
        name: "Hook",
        role: "hook",
        durationSeconds: 8,
        startPrompt: "A",
        endPrompt: "B",
        videoPrompt: "C",
        referenceAssetIds: [],
        status: "planned",
      },
    ];
    await (await import("../src/manifest.js")).writeManifest(wsHttp, mHttp);
    await recordIntent(wsHttp, {
      kind: "create_job",
      idempotencyKey: recordedKey,
      sceneId: "scene-1",
      nodeType: "video",
      payload: buildCreateJobPayload(mHttp, mHttp.scenes[0]!, "video"),
    });

    const resReplay = await resumeProject({
      workspaceDir: wsHttp,
      client: httpClient,
      syncOnly: true,
    });
    assert.deepEqual(replayedKeys, [recordedKey]);
    assert.equal(resReplay.recoveredIntents[0]?.action, "replayed");
    assert.equal(resReplay.recoveredIntents[0]?.resolvedId, jobId);
    assert.equal(resReplay.manifest.jobs[jobId]?.idempotencyKey, recordedKey);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI config set/show supports single 0600 config.yaml (--token) and --env-file with secret redaction", async () => {
  const tmp = await makeTempDir("desk-p4-yaml-");
  try {
    const yamlPath = path.join(tmp, "config.yaml");
    const envPath = path.join(tmp, ".env");

    const setRes = await runCliJson([
      "--config",
      yamlPath,
      "config",
      "set",
      "--relay-url",
      "https://relay.example.com",
      "--gateway",
      "http",
      "--token",
      "sk-desk-cli-yaml-secret-token-123456",
    ]);
    assert.equal(setRes.exitCode, 0);
    assert.equal(setRes.json.hasToken, true);
    assert.equal(setRes.json.configPath, yamlPath);
    assert.doesNotMatch(JSON.stringify(setRes.json), /sk-desk-cli-yaml-secret-token-123456/);

    const showRes = await runCliJson(["--config", yamlPath, "config", "show"]);
    assert.equal(showRes.exitCode, 0);
    assert.equal(showRes.json.hasToken, true);
    assert.doesNotMatch(JSON.stringify(showRes.json), /sk-desk-cli-yaml-secret-token-123456/);

    const rawYaml = await readFile(yamlPath, "utf8");
    assert.match(rawYaml, /^relayUrl: https:\/\/relay\.example\.com$/m);
    assert.match(rawYaml, /^token: sk-desk-cli-yaml-secret-token-123456$/m);

    // .env file works on its own without writing token into a fresh config.yaml
    const cleanYamlPath = path.join(tmp, "clean-config.yaml");
    await writeFile(
      envPath,
      "MUSE_DESK_RELAY_URL=https://relay.env.example\nMUSE_DESK_TOKEN=sk-desk-env-only-token-9999\n",
      "utf8",
    );
    const setWithEnv = await runCliJson([
      "--config",
      cleanYamlPath,
      "--env-file",
      envPath,
      "config",
      "set",
      "--gateway",
      "http",
    ]);
    assert.equal(setWithEnv.exitCode, 0);
    assert.equal(setWithEnv.json.hasToken, true);
    const cleanRaw = await readFile(cleanYamlPath, "utf8");
    assert.doesNotMatch(cleanRaw, /sk-desk-env-only-token-9999/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
