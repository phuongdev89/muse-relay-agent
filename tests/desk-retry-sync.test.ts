import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import { initWorkspace, readManifest, updateManifest } from "../src/manifest.js";
import type { GatewayProject, ManifestScene } from "../src/types.js";
import { buildCreateJobPayload } from "../src/workflow/payloads.js";
import { retryScenes, syncProjectSnapshot } from "../src/workflow/recovery.js";

function makeScene(id: string, index: number): ManifestScene {
  return {
    id,
    index,
    name: `Scene ${index + 1}`,
    role: index === 0 ? "hook" : "body",
    durationSeconds: 5,
    startPrompt: `Start prompt ${id}`,
    endPrompt: `End prompt ${id}`,
    videoPrompt: `Video prompt ${id}`,
    referenceAssetIds: [],
    status: "planned",
  };
}

async function captureCliJson(argv: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await runCli(argv);
    const json = JSON.parse(chunks.join("")) as Record<string, unknown>;
    return { code, json };
  } finally {
    process.stdout.write = origWrite;
  }
}

test("HttpDeskGatewayClient maps Relay state config to production_config and omits unset count in createJob", async () => {
  const postedBodies: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/projects/proj-1") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          project: {
            id: "proj-1",
            name: "Config Sync Test",
            description: "Desc",
            orchestrator: "desk",
            state_revision: 4,
            state: {
              aspectRatio: "16:9",
              genCountPerNode: 3,
              videoGenCountPerNode: 2,
              defaultVideoDuration: 6,
              scenes: [],
            },
            created_at: "2026-12-12T00:00:00.000Z",
            updated_at: "2026-12-12T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/projects/proj-1/jobs") && init?.method === "POST") {
      postedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ job_id: "job-123" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
  };

  const client = new HttpDeskGatewayClient({
    baseUrl: "http://localhost:8787",
    token: "test-token",
    fetchImpl: fakeFetch,
  });

  const project = await client.getProject("proj-1");
  assert.deepEqual(project.production_config, {
    aspect_ratio: "16:9",
    image_count: 3,
    video_count: 2,
    video_duration: 6,
  });

  await client.createJob(
    "proj-1",
    {
      scene_id: "scene-1",
      job_type: "video",
      node_type: "video",
      prompt: "Animate scene",
      duration_seconds: 5,
      aspect_ratio: "16:9",
    },
    "idem-1",
  );
  assert.equal(postedBodies.length, 1);
  assert.equal("count" in postedBodies[0]!, false);

  await client.createJob(
    "proj-1",
    {
      scene_id: "scene-1",
      job_type: "video",
      node_type: "video",
      prompt: "Animate scene",
      count: 2,
      duration_seconds: 5,
      aspect_ratio: "16:9",
    },
    "idem-2",
  );
  assert.equal(postedBodies[1]?.count, 2);
});

test("buildCreateJobPayload omits count when unset and uses synced productionConfig when set", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-payload-count-"));
  try {
    const manifest = await initWorkspace(tmpDir, {
      title: "Payload Count",
      topic: "Test",
      summary: "Test",
      targetDurationSeconds: 10,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const scene = makeScene("scene-1", 0);

    const unsetPayload = buildCreateJobPayload(
      manifest,
      scene,
      "video",
      {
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
      },
    );
    assert.equal("count" in unsetPayload, false);

    const withSyncedConfig = {
      ...manifest,
      productionConfig: { imageCount: 3, videoCount: 2, videoDuration: 5 },
    };
    const syncedPayload = buildCreateJobPayload(
      withSyncedConfig,
      scene,
      "video",
      {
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
      },
    );
    assert.equal(syncedPayload.count, 2);

    const overridePayload = buildCreateJobPayload(
      withSyncedConfig,
      scene,
      "video",
      {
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
      },
      false,
      { countOverride: 1 },
    );
    assert.equal(overridePayload.count, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("syncProjectSnapshot and retryScenes sync productionConfig two-way and dispatch/poll multiple scenes in parallel", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-retry-parallel-"));
  const mockStatePath = path.join(tmpDir, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({
      statePath: mockStatePath,
      jobPollsToComplete: 1,
    });
    const project: GatewayProject = await client.createProject({
      name: "Parallel Retry",
      topic: "Testing parallel retry",
      aspect_ratio: "16:9",
      orchestrator: "desk",
      studio_type: "ingredients",
    });
    await client.updateConfig(project.id, {
      aspect_ratio: "9:16",
      image_count: 2,
      video_count: 2,
      video_duration: 6,
    });

    await initWorkspace(
      tmpDir,
      {
        title: "Parallel Retry",
        topic: "Testing parallel retry",
        summary: "Testing parallel retry",
        targetDurationSeconds: 10,
        aspectRatio: "16:9",
        studioType: "ingredients",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      },
      { project },
    );
    await updateManifest(tmpDir, (cur) => ({
      ...cur,
      scenes: [makeScene("scene-1", 0), makeScene("scene-2", 1)],
    }));

    // 1. status --sync pulls all 4 productionConfig fields into project.json
    const syncRes = await syncProjectSnapshot({
      workspaceDir: tmpDir,
      client,
      downloadSucceededAssets: false,
    });
    assert.deepEqual(syncRes.manifest.productionConfig, {
      aspectRatio: "9:16",
      imageCount: 2,
      videoCount: 2,
      videoDuration: 6,
    });
    assert.equal(syncRes.manifest.brief.aspectRatio, "9:16");

    // 2. Update config remotely again, then run retryScenes with countOverride
    await client.updateConfig(project.id, { video_count: 3 });

    const batch = await retryScenes({
      workspaceDir: tmpDir,
      client,
      sceneIds: ["scene-1", "scene-2"],
      nodeType: "video",
      countOverride: 2,
      reviewCandidates: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
    });

    assert.equal(batch.timedOut, false);
    assert.equal(batch.manifest.productionConfig?.videoCount, 3);
    assert.equal(batch.results.length, 2);
    for (const r of batch.results) {
      assert.equal(r.status, "succeeded");
      assert.equal(r.job?.worker_count, 2);
      assert.ok(r.assigned_agent?.id);
      assert.equal(r.downloadedAssets.length, 2);
    }

    // Verify project.json has both scenes' assets and jobs safely persisted
    const finalManifest = await readManifest(tmpDir);
    assert.equal(Object.keys(finalManifest.jobs).length, 2);
    assert.equal(Object.keys(finalManifest.assets).length, 4);

    // 3. Verify CLI --scenes, --count, and --help flags
    const cliRes = await captureCliJson([
      "retry",
      "--workspace",
      tmpDir,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--scenes",
      "scene-1,scene-2",
      "--node",
      "video",
      "--count",
      "1",
      "--poll-interval-ms",
      "50",
    ]);
    assert.equal(cliRes.code, 0);
    assert.equal(cliRes.json.ok, true);
    const results = cliRes.json.results as Array<Record<string, unknown>>;
    assert.equal(results.length, 2);
    assert.equal(results[0]?.sceneId, "scene-1");
    assert.equal(results[1]?.sceneId, "scene-2");
    assert.equal(results[0]?.status, "succeeded");
    assert.equal(results[1]?.status, "succeeded");

    const topHelp = await captureCliJson(["--help"]);
    assert.equal(topHelp.code, 0);
    const commands = topHelp.json.commands as Record<string, string>;
    assert.ok(commands["project-config"]?.includes("--video-count"));
    assert.ok(commands.retry?.includes("--scenes"));
    assert.ok(commands.retry?.includes("--count"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CLI 4 scenes x 6 candidates parallel retry and post-storyboard Muse review flow", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-retry-4x6-"));
  const mockStatePath = path.join(tmpDir, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({
      statePath: mockStatePath,
      jobPollsToComplete: 1,
    });
    const project = await client.createProject({
      name: "4x6 Batch",
      topic: "Four scenes six candidates",
      aspect_ratio: "16:9",
      orchestrator: "desk",
    });

    await initWorkspace(
      tmpDir,
      {
        title: "4x6 Batch",
        topic: "Four scenes six candidates",
        summary: "4 scenes x 6 candidates",
        targetDurationSeconds: 20,
        aspectRatio: "16:9",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      },
      { project },
    );
    await updateManifest(tmpDir, (cur) => ({
      ...cur,
      scenes: [
        makeScene("scene-1", 0),
        makeScene("scene-2", 1),
        makeScene("scene-3", 2),
        makeScene("scene-4", 3),
      ],
    }));

    const cli4x6 = await captureCliJson([
      "retry",
      "--workspace",
      tmpDir,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--scenes",
      "scene-1,scene-2,scene-3,scene-4",
      "--node",
      "start",
      "--count",
      "6",
      "--review-candidates",
      "--poll-interval-ms",
      "50",
    ]);
    assert.equal(cli4x6.code, 0, JSON.stringify(cli4x6.json));
    assert.equal(cli4x6.json.ok, true);
    const results = cli4x6.json.results as Array<Record<string, unknown>>;
    assert.equal(results.length, 4);
    for (const r of results) {
      assert.equal(r.status, "succeeded");
      assert.equal((r.job as Record<string, unknown>).worker_count, 6);
      assert.equal((r.downloadedAssets as string[]).length, 6);
    }

    const manifestAfter = await readManifest(tmpDir);
    assert.equal(Object.keys(manifestAfter.jobs).length, 4);
    assert.equal(Object.keys(manifestAfter.assets).length, 24);

    // Post-storyboard review flow: capabilities check + group fallback mention
    const capsRes = await captureCliJson([
      "capabilities",
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
    ]);
    assert.equal(capsRes.code, 0);
    const agents = ((capsRes.json.capabilities as Record<string, unknown>).available_agents ?? []) as Array<{
      id: string;
      name: string;
    }>;
    assert.ok(agents.length > 0);

    const groupCreate = await captureCliJson([
      "group",
      "create",
      "--workspace",
      tmpDir,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--name",
      "Storyboard Review Room",
    ]);
    assert.equal(groupCreate.code, 0);

    const groupSend = await captureCliJson([
      "group",
      "send",
      "--workspace",
      tmpDir,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--mention",
      agents[0]!.name,
      "--text",
      "Review unexpected continuity and transition risks across scenes 1-4.",
    ]);
    assert.equal(groupSend.code, 0);
    assert.deepEqual(groupSend.json.wokenAgents, [agents[0]!.id]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("cinema_manager retryScenes rejects --count and --review-candidates", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-cm-guard-"));
  const mockStatePath = path.join(tmpDir, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({ statePath: mockStatePath });
    const project = await client.createProject({
      name: "CM Guard",
      topic: "CM Guard",
      aspect_ratio: "16:9",
      orchestrator: "cinema_manager",
    });
    await initWorkspace(
      tmpDir,
      {
        title: "CM Guard",
        topic: "CM Guard",
        summary: "CM Guard",
        targetDurationSeconds: 10,
        aspectRatio: "16:9",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      },
      { project },
    );
    await updateManifest(tmpDir, (cur) => ({
      ...cur,
      scenes: [makeScene("scene-1", 0)],
    }));

    await assert.rejects(
      () =>
        retryScenes({
          workspaceDir: tmpDir,
          client,
          sceneIds: ["scene-1"],
          countOverride: 2,
        }),
      /does not support --count or --review-candidates/i,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
