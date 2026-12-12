import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  GatewayError,
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  SCHEMA_VERSION,
  WORKSPACE_SUBDIRS,
  createIdempotencyKey,
  getDefaultConfig,
  initWorkspace,
  loadConfig,
  readManifest,
  recordIntent,
  reconcileJob,
  reconcileProjectSnapshot,
  reconcileStoryboard,
  redactObject,
  redactSecret,
  registerVerifiedAsset,
  resolveToken,
  resolveWorkspacePath,
  saveConfig,
  saveFileToken,
} from "../src/index.js";

import { runInitCommand } from "../src/commands/init.js";
import { synthesizeMockPng } from "../src/client/mockMedia.js";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

test("config, 0600 credentials, and secret redaction", async () => {
  const tmp = await makeTempDir("desk-cfg-");
  try {
    const cfgPath = path.join(tmp, "config.json");
    const credPath = path.join(tmp, "credentials.json");
    const cfg = {
      ...getDefaultConfig(),
      relayUrl: "https://relay.test.local/",
      credentialSource: "file" as const,
      credentialsFile: credPath,
      gatewayMode: "http" as const,
      mockStatePath: path.join(tmp, "mock-state.json"),
    };

    await saveConfig(cfg, cfgPath);
    const loaded = await loadConfig(cfgPath);
    assert.equal(loaded.relayUrl, "https://relay.test.local");
    assert.equal(loaded.credentialSource, "file");

    const savedCredPath = await saveFileToken("super-secret-bearer-token-1234", loaded);
    const info = await stat(savedCredPath);
    if (process.platform !== "win32") {
      assert.equal(info.mode & 0o777, 0o600);
    }

    const token = await resolveToken(loaded);
    assert.equal(token, "super-secret-bearer-token-1234");

    // Insecure file permissions must fail closed on POSIX
    if (process.platform !== "win32") {
      await chmod(savedCredPath, 0o644);
      await assert.rejects(() => resolveToken(loaded), /insecure permissions/i);
      await chmod(savedCredPath, 0o600);
    }

    assert.equal(redactSecret("abcd"), "[REDACTED]");
    assert.match(redactSecret("super-secret-token"), /^sup\*\*\*\[REDACTED:/);

    const redacted = redactObject({
      token: "secret-123456789",
      header: "Bearer my-live-token-xyz",
      nested: { apiKey: "key-99999999", ok: "visible" },
    });
    assert.doesNotMatch(JSON.stringify(redacted), /secret-123456789|my-live-token-xyz|key-99999999/);
    assert.equal(redacted.nested.ok, "visible");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("single-file config.yaml (0600) and .env credential resolution", async () => {
  const tmp = await makeTempDir("desk-yaml-env-");
  try {
    const yamlPath = path.join(tmp, "config.yaml");
    const envPath = path.join(tmp, ".env");

    await saveConfig(
      {
        ...getDefaultConfig(),
        relayUrl: "https://relay.yaml.local",
        gatewayMode: "http",
        credentialSource: "auto",
        token: "sk-desk-yaml-single-file-token-1234",
        mockStatePath: path.join(tmp, "mock.json"),
      },
      yamlPath,
    );

    const yamlStat = await stat(yamlPath);
    if (process.platform !== "win32") {
      assert.equal(yamlStat.mode & 0o777, 0o600);
    }

    const loadedYaml = await loadConfig(yamlPath);
    assert.equal(loadedYaml.relayUrl, "https://relay.yaml.local");
    assert.equal(loadedYaml.credentialSource, "auto");
    assert.equal(await resolveToken(loadedYaml), "sk-desk-yaml-single-file-token-1234");

    // Insecure 0644 on config.yaml containing token must fail closed on POSIX
    if (process.platform !== "win32") {
      await chmod(yamlPath, 0o644);
      await assert.rejects(() => resolveToken(loadedYaml), /insecure permissions/i);
      await chmod(yamlPath, 0o600);
    }

    // Single .env file overrides relayUrl & token without modifying config.yaml
    await writeFile(
      envPath,
      [
        "# Desk env config",
        "MUSE_DESK_RELAY_URL=https://relay.dotenv.local",
        'MUSE_DESK_TOKEN="sk-desk-dotenv-token-5678"',
        "MUSE_DESK_GATEWAY_MODE=http",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );

    const loadedWithEnv = await loadConfig(yamlPath, { envFile: envPath });
    assert.equal(loadedWithEnv.relayUrl, "https://relay.dotenv.local");
    assert.equal(await resolveToken(loadedWithEnv), "sk-desk-dotenv-token-5678");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("atomic workspace manifest, path guards, intents, and asset verification", async () => {
  const tmp = await makeTempDir("desk-ws-");
  try {
    const manifest = await initWorkspace(tmp, {
      title: "Lantern Valley",
      topic: "Fox guided by paper lantern",
      summary: "40s 5-scene short",
      targetDurationSeconds: 40,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
    for (const sub of WORKSPACE_SUBDIRS) {
      const s = await stat(path.join(tmp, sub));
      assert.equal(s.isDirectory(), true);
    }

    // Path traversal & absolute path guards
    assert.throws(() => resolveWorkspacePath(tmp, "../outside.txt"), /escapes/i);
    assert.throws(() => resolveWorkspacePath(tmp, "/etc/passwd"), /Absolute paths/i);

    const idemKey = createIdempotencyKey("job-s1");
    const { intent } = await recordIntent(tmp, {
      kind: "create_job",
      idempotencyKey: idemKey,
      sceneId: "scene-1",
      nodeType: "video",
      payload: { scene_id: "scene-1", job_type: "video" },
    });
    assert.equal(intent.status, "pending");

    const loaded = await readManifest(tmp);
    assert.equal(loaded.idempotencyKeys[idemKey]?.status, "pending");

    // Verify local asset registration
    const relAsset = "assets/scene-1/sample.txt";
    await mkdir(path.dirname(path.join(tmp, relAsset)), { recursive: true });
    await writeFile(path.join(tmp, relAsset), "hello-desk-asset", "utf8");
    const afterAsset = await registerVerifiedAsset(tmp, {
      assetId: "asset_01",
      projectId: "proj_01",
      sceneId: "scene-1",
      jobId: null,
      kind: "reference",
      relativePath: relAsset,
      contentType: "text/plain",
    });
    assert.equal(afterAsset.assets.asset_01?.verified, true);
    assert.equal(afterAsset.assets.asset_01?.relativePath, relAsset);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("init --project-id recovers an existing project without changing the Gateway", async () => {
  const tmp = await makeTempDir("desk-adopt-");
  try {
    const workspace = path.join(tmp, "adopted");
    const mockStatePath = path.join(tmp, "gateway.json");
    const client = new MockDeskGatewayClient({ statePath: mockStatePath });
    const project = await client.createProject({
      name: "Existing production",
      topic: "One short scene",
      aspect_ratio: "16:9",
      studio_type: "ingredients",
    });
    const png = await synthesizeMockPng({ useFfmpeg: false });
    const asset = await client.uploadAsset(project.id, {
      kind: "reference",
      filename: "hero.png",
      content_type: "image/png",
      content_base64: png.toString("base64"),
    });
    const storyboard = await client.putStoryboard(project.id, {
      expected_revision: project.state_revision,
      topic: project.topic,
      total_duration_seconds: 8,
      scenes: [{
        id: "scene-1",
        name: "Original",
        role: "hook",
        index: 0,
        duration_seconds: 8,
        start_prompt: "Original start",
        end_prompt: "Original end",
        video_prompt: "Original video",
        reference_asset_ids: [asset.id],
      }],
    });

    const before = await readFile(mockStatePath, "utf8");
    const args = ["--gateway", "mock", "--mock-state", mockStatePath, "--workspace", workspace, "--project-id", project.id];
    const result = await runInitCommand(args);
    assert.equal(result.remoteCreated, false);
    assert.equal(result.attached, true);
    const manifest = await readManifest(workspace);
    assert.equal(manifest.projectId, project.id);
    assert.equal(manifest.stateRevision, storyboard.state_revision);
    assert.equal(manifest.brief.targetDurationSeconds, 8);
    assert.equal(manifest.scenes[0]?.startPrompt, "Original start");
    assert.deepEqual(manifest.scenes[0]?.referenceAssetIds, [asset.id]);
    assert.equal(manifest.assets[asset.id]?.verified, true);
    assert.deepEqual(await readFile(path.join(workspace, manifest.brief.referenceFiles[0]!)), png);
    assert.deepEqual(manifest.pendingIntents, []);

    const repeated = await runInitCommand(args);
    assert.deepEqual(repeated.referenceFiles, result.referenceFiles);
    await assert.rejects(
      () => runInitCommand([...args.slice(0, -1), "proj_different"]),
      /different project/,
    );
    await assert.rejects(() => runInitCommand([...args, "--overwrite"]), /cannot be combined/);
    assert.equal(await readFile(mockStatePath, "utf8"), before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mock adapter: storyboard 409, idempotency drop recovery, failure retry, ffmpeg asset, and group mentions", async () => {
  const tmp = await makeTempDir("desk-mock-");
  try {
    const ws = path.join(tmp, "workspace");
    const mockStatePath = path.join(tmp, "mock-state.json");
    const mock = new MockDeskGatewayClient({
      statePath: mockStatePath,
      pollsToComplete: 2,
      useFfmpeg: true,
    });

    await initWorkspace(ws, {
      title: "Lantern Valley",
      topic: "Paper lantern guides fox home",
      summary: "40s short",
      targetDurationSeconds: 40,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    const caps = await mock.getCapabilities();
    assert.equal(caps.video.max_duration_seconds, 8);
    assert.ok(caps.available_agents?.every((a) => !/muse|bot/i.test(a.name)));

    const project = await mock.createProject(
      {
        name: "Lantern Valley",
        topic: "Paper lantern guides fox home",
        aspect_ratio: "16:9",
        orchestrator: "desk",
      },
      "idem-proj-001",
    );
    await reconcileProjectSnapshot(ws, project);

    const sb = await mock.putStoryboard(project.id, {
      expected_revision: 0,
      topic: project.topic,
      total_duration_seconds: 16,
      scenes: [
        {
          id: "scene-1",
          name: "Hook",
          role: "hook",
          duration_seconds: 8,
          start_prompt: "Fox in misty forest",
          end_prompt: "Lantern appears",
          video_prompt: "Dolly in as lantern descends",
        },
        {
          id: "scene-2",
          name: "Setup",
          role: "setup",
          duration_seconds: 8,
          start_prompt: "Fox follows lantern",
          end_prompt: "Creek crossing",
          video_prompt: "Tracking shot along creek",
        },
      ],
    });
    assert.equal(sb.storyboard_revision, 1);
    await reconcileStoryboard(ws, sb);

    // Stale revision must return 409
    await assert.rejects(
      () =>
        mock.putStoryboard(project.id, {
          expected_revision: 0,
          topic: project.topic,
          total_duration_seconds: 16,
          scenes: sb.scenes,
        }),
      (err: unknown) => err instanceof GatewayError && err.status === 409 && err.code === "revision_conflict",
    );

    // Simulate connection drop after gateway accepted 202 job, then retry same key
    const jobReq = {
      scene_id: "scene-1",
      job_type: "video" as const,
      node_type: "video" as const,
      prompt: "Dolly in as lantern descends",
      duration_seconds: 8,
    };
    const key1 = "idem-scene-1-video-001";
    await recordIntent(ws, {
      kind: "create_job",
      idempotencyKey: key1,
      sceneId: "scene-1",
      nodeType: "video",
      payload: jobReq,
    });
    await mock.armSimulatedConnectionDrop(1);
    await assert.rejects(
      () => mock.createJob(project.id, jobReq, key1),
      (err: unknown) => err instanceof GatewayError && err.status === 503 && err.retryable,
    );

    // Conflicting payload with same key must return 409
    await assert.rejects(
      () =>
        mock.createJob(
          project.id,
          { ...jobReq, prompt: "Modified prompt" },
          key1,
        ),
      (err: unknown) => err instanceof GatewayError && err.status === 409 && err.code === "idempotency_conflict",
    );

    // Retry with exact same key & payload returns persisted job_id
    const job1 = await mock.createJob(project.id, jobReq, key1);
    assert.equal(job1.status, "queued");
    await reconcileJob(ws, job1);

    // Poll across persistent mock instance restart
    const mockRestarted = new MockDeskGatewayClient({
      statePath: mockStatePath,
      pollsToComplete: 2,
      useFfmpeg: true,
    });
    const poll1 = await mockRestarted.getJob(project.id, job1.id);
    assert.equal(poll1.status, "running");
    const poll2 = await mockRestarted.getJob(project.id, job1.id);
    assert.equal(poll2.status, "succeeded");
    assert.equal(poll2.asset_ids.length, 1);
    await reconcileJob(ws, poll2);

    // Download generated synthetic MP4 and verify with ffprobe + registerVerifiedAsset
    const assetId = poll2.asset_ids[0]!;
    const downloaded = await mockRestarted.downloadAssetContent(project.id, assetId);
    assert.equal(downloaded.contentType, "video/mp4");
    const clipRel = "assets/scene-1/clip.mp4";
    const clipAbs = path.join(ws, clipRel);
    await mkdir(path.dirname(clipAbs), { recursive: true });
    await writeFile(clipAbs, downloaded.data);

    const { stdout: probeOut } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      clipAbs,
    ]);
    const probeJson = JSON.parse(probeOut) as { format: { duration: string } };
    assert.equal(Math.round(Number(probeJson.format.duration)), 8);

    const updatedManifest = await registerVerifiedAsset(ws, {
      assetId,
      projectId: project.id,
      sceneId: "scene-1",
      jobId: job1.id,
      kind: "video",
      nodeType: "video",
      relativePath: clipRel,
      contentType: downloaded.contentType,
      expectedSha256: downloaded.sha256,
    });
    assert.equal(updatedManifest.scenes[0]?.videoPath, clipRel);
    assert.equal(updatedManifest.scenes[0]?.status, "ready");

    // Scene-2 failure then retry with new key
    await mockRestarted.setTargetFailure("scene-2:video", {
      errorCode: "generation_timeout",
      errorMessage: "Timed out",
      retryable: true,
      remainingFailures: 1,
    });
    const s2Req = {
      scene_id: "scene-2",
      job_type: "video" as const,
      node_type: "video" as const,
      prompt: "Tracking shot along creek",
      duration_seconds: 8,
    };
    const s2FailJob = await mockRestarted.createJob(project.id, s2Req, "idem-s2-fail");
    await mockRestarted.getJob(project.id, s2FailJob.id); // running
    const s2Failed = await mockRestarted.getJob(project.id, s2FailJob.id); // failed
    assert.equal(s2Failed.status, "failed");
    assert.equal(s2Failed.retryable, true);

    const s2RetryJob = await mockRestarted.createJob(project.id, s2Req, "idem-s2-retry");
    await mockRestarted.getJob(project.id, s2RetryJob.id);
    const s2Succeeded = await mockRestarted.getJob(project.id, s2RetryJob.id);
    assert.equal(s2Succeeded.status, "succeeded");

    // Group & mention rules
    const group = await mockRestarted.createGroup(project.id, {
      name: "Production Room",
      members: [
        { id: "owner-01", name: "Owner", kind: "owner" },
        { id: "agent-visual-01", name: "Visual Agent", kind: "agent", role: "Keyframes" },
      ],
    });

    const nonMention = await mockRestarted.postGroupMessage(project.id, group.id, {
      content: "Logging scene-1 duration check without waking any agent.",
    });
    assert.deepEqual(nonMention.woken_agents, []);
    assert.deepEqual(nonMention.replies, []);

    const mentioned = await mockRestarted.postGroupMessage(project.id, group.id, {
      content: "@Visual Agent please confirm amber palette.",
    });
    assert.deepEqual(mentioned.woken_agents, ["agent-visual-01"]);
    assert.equal(mentioned.replies?.length, 1);

    await assert.rejects(
      () =>
        mockRestarted.postGroupMessage(project.id, group.id, {
          sender_kind: "agent",
          sender_name: "Visual Agent",
          content: "@all please check this",
        }),
      (err: unknown) => err instanceof GatewayError && err.status === 422,
    );

    const page = await mockRestarted.listGroupMessages(project.id, group.id, { limit: 2 });
    assert.equal(page.items.length, 2);
    assert.equal(page.has_more, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("http client sends bearer auth, Idempotency-Key, and parses Relay GatewayError", async () => {
  const captured: Array<{ url: string; headers: Record<string, string>; method: string }> = [];
  const client = new HttpDeskGatewayClient({
    baseUrl: "https://relay.example.com",
    token: "tok-test-123",
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      captured.push({ url, headers, method: init?.method ?? "GET" });

      if (url.endsWith("/capabilities")) {
        return new Response(
          JSON.stringify({
            can_create_projects: true,
            projects: [{ project_id: "11111111-1111-1111-1111-111111111111", scope: "write" }],
            media: ["image", "video"],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      return new Response(
        JSON.stringify({
          error: "idempotency_conflict",
          message: "Mismatch",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const caps = await client.getCapabilities();
  assert.equal(caps.api_version, "1.0.0");
  assert.equal(caps.can_create_projects, true);
  assert.deepEqual(caps.project_grants, [
    { project_id: "11111111-1111-1111-1111-111111111111", scope: "write" },
  ]);
  assert.equal(caps.image.enabled, true);
  assert.equal(caps.video.enabled, true);
  assert.equal(caps.video.max_reference_assets, 6);
  assert.equal(caps.video.max_duration_seconds, 10);
  assert.equal(captured[0]?.url, "https://relay.example.com/api/desk/v1/capabilities");
  assert.equal(captured[0]?.headers.Authorization, "Bearer tok-test-123");

  await assert.rejects(
    () =>
      client.createJob(
        "proj_1",
        {
          scene_id: "scene-1",
          job_type: "image",
          node_type: "start",
          prompt: "Fox",
        },
        "idem-http-001",
      ),
    (err: unknown) =>
      err instanceof GatewayError &&
      err.status === 409 &&
      err.code === "idempotency_conflict" &&
      err.retryable === false,
  );
  assert.equal(captured[1]?.headers["Idempotency-Key"], "idem-http-001");
});

test("http client aligns all Relay /api/desk/v1 envelopes, binary assets, 202 jobs, and groups", async () => {
  const calls: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
    bodyText?: string;
    bodyBytes?: Buffer;
  }> = [];

  const projId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const recipientId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const agentId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const jobId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const assetId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const groupId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  const msgId = "12121212-1212-1212-1212-121212121212";
  const sampleBytes = Buffer.from("PNG_BINARY_PAYLOAD");
  const sampleSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const relayProject = (revision: number, scenes: unknown[] = []) => ({
    id: projId,
    tool_id: "cinemaflow",
    name: "Lantern Valley",
    description: "Short story",
    openai_agent_id: agentId,
    state_revision: revision,
    orchestrator: "desk",
    state:
      scenes.length > 0
        ? {
            topic: "Fox and lantern",
            storyboard: {
              topic: "Fox and lantern",
              category: "creative",
              totalDurationSeconds: 8,
              scenes,
            },
          }
        : {},
    status: "active",
    muse_recipients: [recipientId],
    rr_cursors: { image: 0, video: 0, chat: 0 },
    created_at: "2026-12-08T10:00:00.000Z",
    updated_at: "2026-12-08T10:01:00.000Z",
  });

  const client = new HttpDeskGatewayClient({
    baseUrl: "https://relay.example.com",
    token: "sk-desk-test-token",
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let bodyText: string | undefined;
      let bodyBytes: Buffer | undefined;
      if (init?.body instanceof Uint8Array) {
        bodyBytes = Buffer.from(init.body);
      } else if (typeof init?.body === "string") {
        bodyText = init.body;
      }
      calls.push({ method, url, headers, bodyText, bodyBytes });

      if (method === "POST" && url.endsWith("/projects")) {
        return new Response(JSON.stringify({ project: relayProject(0) }), { status: 201 });
      }
      if (method === "PATCH" && url.endsWith(`/projects/${projId}`)) {
        return new Response(JSON.stringify({ project: relayProject(0) }), { status: 200 });
      }
      if (method === "PUT" && url.endsWith(`/projects/${projId}/storyboard`)) {
        const reqBody = JSON.parse(bodyText ?? "{}") as { scenes: unknown[] };
        return new Response(
          JSON.stringify({ project: relayProject(1, reqBody.scenes) }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith(`/projects/${projId}/jobs`)) {
        return new Response(JSON.stringify({ job_id: jobId }), { status: 202 });
      }
      if (method === "GET" && url.endsWith(`/projects/${projId}/jobs`)) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: jobId,
                project_id: projId,
                scene_id: "scene-1",
                kind: "video",
                node_type: "video",
                status: "running",
                cancellation_requested: false,
                result_asset_ids: [],
                error: null,
                created_at: "2026-12-08T10:02:00.000Z",
                updated_at: "2026-12-08T10:02:05.000Z",
              },
              {
                id: "other-job",
                project_id: projId,
                scene_id: "scene-2",
                kind: "image",
                node_type: "start",
                status: "failed",
                cancellation_requested: false,
                result_asset_ids: [],
                error: { code: "job_timeout_300s", retryable: true },
                created_at: "2026-12-08T10:02:01.000Z",
                updated_at: "2026-12-08T10:07:01.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith(`/projects/${projId}/jobs/${jobId}/cancel`)) {
        return new Response(
          JSON.stringify({
            job: {
              id: jobId,
              project_id: projId,
              scene_id: "scene-1",
              kind: "video",
              node_type: "video",
              status: "cancelled",
              cancellation_requested: true,
              result_asset_ids: [],
              error: null,
              created_at: "2026-12-08T10:02:00.000Z",
              updated_at: "2026-12-08T10:02:10.000Z",
            },
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith(`/projects/${projId}/assets`)) {
        return new Response(
          JSON.stringify({
            id: assetId,
            scene_id: "scene-1",
            kind: "reference",
            filename: "cảnh 1.png",
            mime_type: "image/png",
            size_bytes: sampleBytes.byteLength,
            sha256: sampleSha,
            created_at: "2026-12-08T10:03:00.000Z",
          }),
          { status: 201 },
        );
      }
      if (method === "GET" && url.endsWith(`/projects/${projId}/assets`)) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: assetId,
                scene_id: "scene-1",
                kind: "output",
                filename: "render.mp4",
                mime_type: "video/mp4",
                size_bytes: sampleBytes.byteLength,
                sha256: sampleSha,
                created_at: "2026-12-08T10:03:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.endsWith(`/projects/${projId}/assets/${assetId}`)) {
        return new Response(sampleBytes, {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Disposition": `attachment; filename="render.mp4"; filename*=UTF-8''render.mp4`,
            ETag: `"${sampleSha}"`,
          },
        });
      }
      if (method === "POST" && url.endsWith(`/projects/${projId}/groups`)) {
        return new Response(
          JSON.stringify({
            id: groupId,
            name: "Room",
            members: [{ muse_recipient: recipientId, name: "Agent One" }],
            rules: "Be concise",
            created_at: "2026-12-08T10:04:00.000Z",
          }),
          { status: 201 },
        );
      }
      if (method === "POST" && url.endsWith(`/projects/${projId}/groups/${groupId}/messages`)) {
        return new Response(
          JSON.stringify({
            group_id: groupId,
            message_ids: [msgId],
            status: "pending",
            expires_at: "2026-12-08T10:34:00.000Z",
          }),
          { status: 201 },
        );
      }
      if (method === "GET" && url.includes(`/projects/${projId}/groups/${groupId}/messages`)) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: msgId,
                text: "Hello agent",
                from_kind: "owner",
                from_name: "Owner",
                turn: 0,
                batch_id: null,
                created_at: "2026-12-08T10:04:10.000Z",
                status: "done",
              },
            ],
            has_more: true,
            next_cursor: {
              before: "2026-12-08T10:04:10.000Z",
              before_id: msgId,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    },
  });

  // Project create & patch
  const createdProj = await client.createProject({
    name: "Lantern Valley",
    description: "Short story",
    topic: "Fox and lantern",
    orchestrator: "desk",
    openai_agent_id: agentId,
    muse_recipients: [recipientId],
  });
  assert.equal(createdProj.id, projId);
  assert.equal(createdProj.web_url, `https://relay.example.com/studio/projects/${projId}`);
  assert.equal(createdProj.state_revision, 0);
  assert.equal(createdProj.storyboard_revision, 0);
  assert.ok(calls[0]?.headers["Idempotency-Key"]);

  const sb = await client.putStoryboard(projId, {
    expected_revision: 0,
    topic: "Fox and lantern",
    total_duration_seconds: 8,
    scenes: [
      {
        id: "scene-1",
        name: "Hook",
        role: "hook",
        duration_seconds: 8,
        start_prompt: "Start",
        end_prompt: "End",
        video_prompt: "Motion",
        reference_asset_ids: [assetId],
      },
    ],
  });
  assert.equal(sb.state_revision, 1);
  assert.equal(sb.storyboard_revision, 1);
  assert.deepEqual(sb.scenes[0]?.reference_asset_ids, [assetId]);
  const sbWire = JSON.parse(calls[1]?.bodyText ?? "{}") as {
    scenes: Array<{ nameVi: string; durationSeconds: number; videoPrompt: string }>;
  };
  assert.equal(sbWire.scenes[0]?.nameVi, "Hook");
  assert.equal(sbWire.scenes[0]?.durationSeconds, 8);
  assert.equal(sbWire.scenes[0]?.videoPrompt, "Motion");

  // 202 createJob returns provisional queued job without calling getJob
  const createdJob = await client.createJob(
    projId,
    {
      scene_id: "scene-1",
      job_type: "video",
      node_type: "video",
      prompt: "Motion",
      aspect_ratio: "16:9",
      reference_asset_ids: [assetId],
    },
    "idem-job-1",
  );
  assert.equal(createdJob.id, jobId);
  assert.equal(createdJob.status, "queued");
  assert.equal(createdJob.idempotency_key, "idem-job-1");
  const jobWire = JSON.parse(calls[2]?.bodyText ?? "{}") as Record<string, unknown>;
  assert.equal(jobWire.kind, "video");
  assert.equal("count" in jobWire, false);

  // listJobs filters client-side & cancelJob unwraps { job }
  const filteredJobs = await client.listJobs(projId, { scene_id: "scene-2" });
  assert.equal(filteredJobs.items.length, 1);
  assert.equal(filteredJobs.items[0]?.error_code, "job_timeout_300s");
  assert.equal(filteredJobs.items[0]?.retryable, true);

  const cancelled = await client.cancelJob(projId, jobId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancel_requested, true);

  // uploadAsset binary headers, getAsset via listAssets, downloadAssetContent
  const uploaded = await client.uploadAsset(projId, {
    scene_id: "scene-1",
    kind: "reference",
    filename: "cảnh 1.png",
    content_type: "image/png",
    content_base64: sampleBytes.toString("base64"),
  });
  assert.equal(uploaded.id, assetId);
  const uploadCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/assets"));
  assert.equal(uploadCall?.headers["Content-Type"], "application/octet-stream");
  assert.equal(uploadCall?.headers["X-File-Name"], encodeURIComponent("cảnh 1.png"));
  assert.equal(uploadCall?.headers["X-Mime-Type"], "image/png");
  assert.equal(uploadCall?.headers["X-Asset-Kind"], "reference");
  assert.equal(uploadCall?.headers["X-Scene-Id"], "scene-1");
  assert.deepEqual(uploadCall?.bodyBytes, sampleBytes);

  const fetchedMeta = await client.getAsset(projId, assetId);
  assert.equal(fetchedMeta.kind, "video");
  await assert.rejects(
    () => client.getAsset(projId, "missing-id"),
    (err: unknown) => err instanceof GatewayError && err.status === 404 && err.code === "asset_not_found",
  );

  const downloaded = await client.downloadAssetContent(projId, assetId);
  assert.deepEqual(downloaded.data, sampleBytes);
  assert.equal(downloaded.filename, "render.mp4");
  assert.equal(downloaded.sha256, sampleSha);

  // Groups & messages
  const group = await client.createGroup(projId, {
    name: "Room",
    system_prompt: "Be concise",
    members: [
      { id: "owner-01", name: "Owner", kind: "owner" },
      { id: recipientId, name: "Agent One", kind: "agent" },
    ],
  });
  assert.equal(group.id, groupId);
  assert.equal(group.system_prompt, "Be concise");
  assert.deepEqual(group.members, [{ id: recipientId, name: "Agent One", kind: "agent" }]);

  const sentMsg = await client.postGroupMessage(projId, groupId, {
    content: "@Agent One hi",
  });
  assert.equal(sentMsg.status, "pending");
  assert.deepEqual(sentMsg.message_ids, [msgId]);

  const msgPage = await client.listGroupMessages(projId, groupId, {
    limit: 10,
    before: "2026-12-08T10:05:00.000Z",
    before_id: msgId,
  });
  assert.equal(msgPage.items.length, 1);
  assert.equal(msgPage.items[0]?.content, "Hello agent");
  assert.deepEqual(msgPage.next_cursor, {
    before: "2026-12-08T10:04:10.000Z",
    before_id: msgId,
  });
});
