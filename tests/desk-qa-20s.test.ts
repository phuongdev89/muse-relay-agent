import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import { initWorkspace, readManifest } from "../src/manifest.js";
import { planProject } from "../src/workflow/planner.js";
import { resumeProject } from "../src/workflow/recovery.js";
import { exportProject } from "../src/workflow/editor.js";

const execFileAsync = promisify(execFile);

test("HttpDeskGatewayClient maps muses to available_agents and sends duration_seconds in createJob", async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url.endsWith("/capabilities") && method === "GET") {
      return new Response(
        JSON.stringify({
          can_create_projects: true,
          media: ["image", "video"],
          muses: [
            {
              recipient: "muse_visual_01",
              name: "Visual Agent",
              cap_image: true,
              cap_video: true,
              cap_chat: false,
              online: true,
              setup_done: true,
            },
            {
              recipient: "muse_offline_02",
              name: "Offline Agent",
              cap_image: true,
              cap_video: false,
              cap_chat: false,
              online: false,
              setup_done: true,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.endsWith("/projects/proj_1/jobs") && method === "POST") {
      return new Response(JSON.stringify({ job_id: "job_123" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const client = new HttpDeskGatewayClient({
    baseUrl: "http://127.0.0.1:9999",
    token: "test-token",
    fetchImpl: fetchMock,
  });

  const caps = await client.getCapabilities();
  assert.equal(caps.available_agents?.length, 2);
  assert.deepEqual(caps.available_agents?.[0], {
    id: "muse_visual_01",
    name: "Visual Agent",
    capabilities: ["image", "video"],
    live: true,
  });
  assert.equal(caps.available_agents?.[1]?.live, false);

  const job = await client.createJob(
    "proj_1",
    {
      scene_id: "scene-1",
      job_type: "video",
      node_type: "video",
      prompt: "test prompt",
      duration_seconds: 5,
      aspect_ratio: "16:9",
    },
    "idem-key-1",
  );
  assert.equal(job.id, "job_123");
  const jobCall = calls.find((c) => c.url.endsWith("/projects/proj_1/jobs"));
  assert.equal((jobCall?.body as Record<string, unknown>)?.duration_seconds, 5);
});

test("orchestrateProduction with keyframesOnly=true stops after start/end without dispatching video", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-kf-only-"));
  try {
    const client = new MockDeskGatewayClient({ statePath: path.join(tmpDir, "mock-state.json") });
    const brief = {
      title: "KF Only Test",
      topic: "Cat and dog",
      summary: "Test keyframesOnly",
      targetDurationSeconds: 10,
      aspectRatio: "16:9" as const,
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    };
    const manifest = await initWorkspace(tmpDir, brief);
    const remote = await client.createProject(
      { name: brief.title, topic: brief.topic },
      "proj-kf-1",
    );
    manifest.projectId = remote.id;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(manifest, null, 2));
    await planProject({
      workspaceDir: tmpDir,
      client,
      customScenes: [
        {
          id: "scene-1",
          name: "Scene 1",
          role: "hook",
          durationSeconds: 5,
          startPrompt: "start 1",
          endPrompt: "end 1",
          videoPrompt: "video 1",
        },
      ],
    });

    const res = await resumeProject({
      workspaceDir: tmpDir,
      client,
      pollIntervalMs: 5,
      timeoutMs: 10_000,
      keyframesOnly: true,
    });

    const updated = await readManifest(tmpDir);
    const scene = updated.scenes[0]!;
    assert.ok(scene.startImagePath, "startImagePath should be downloaded");
    assert.ok(scene.endImagePath, "endImagePath should be downloaded");
    assert.equal(scene.videoPath, undefined, "videoPath must remain undefined");
    assert.equal(
      Object.values(res.manifest.jobs).some((j) => j.nodeType === "video"),
      false,
      "no video job should be dispatched",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("exportProject with xfade transition and trimStartSeconds preserves targetDurationSeconds ± 1 frame", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-xfade-"));
  try {
    const assetsDir = path.join(tmpDir, "assets");
    await mkdir(path.join(assetsDir, "scene-1"), { recursive: true });
    await mkdir(path.join(assetsDir, "scene-2"), { recursive: true });

    // Generate two 4s test clips so trimStart=0.2 + 3s + 0.4s xfade fits comfortably
    for (const [idx, sId] of ["scene-1", "scene-2"].entries()) {
      const color = idx === 0 ? "blue" : "red";
      await execFileAsync("ffmpeg", [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color}:s=320x180:d=4:r=24`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        path.join(assetsDir, sId, "video.mp4"),
      ]);
    }

    const initM = await initWorkspace(tmpDir, {
      title: "Xfade Test",
      topic: "Transition QA",
      summary: "Test xfade",
      targetDurationSeconds: 6,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });

    const client = new MockDeskGatewayClient({ statePath: path.join(tmpDir, "mock-state.json") });
    const remote = await client.createProject(
      { name: "Xfade Test", topic: "Transition QA" },
      "proj-xfade-1",
    );
    initM.projectId = remote.id;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(initM, null, 2));
    await planProject({
      workspaceDir: tmpDir,
      client,
      customScenes: [
        {
          id: "scene-1",
          name: "S1",
          role: "hook",
          durationSeconds: 3,
          startPrompt: "s1",
          endPrompt: "e1",
          videoPrompt: "v1",
        },
        {
          id: "scene-2",
          name: "S2",
          role: "reward",
          durationSeconds: 3,
          startPrompt: "s2",
          endPrompt: "e2",
          videoPrompt: "v2",
        },
      ],
    });

    // Attach local video paths directly to manifest for export test
    const manifestPath = path.join(tmpDir, "project.json");
    const manifest = await readManifest(tmpDir);
    if (manifest.scenes.length < 2) {
      manifest.scenes = [
        {
          id: "scene-1",
          index: 0,
          name: "S1",
          role: "hook",
          durationSeconds: 3,
          startPrompt: "s1",
          endPrompt: "e1",
          videoPrompt: "v1",
          status: "ready",
          videoPath: "assets/scene-1/video.mp4",
        },
        {
          id: "scene-2",
          index: 1,
          name: "S2",
          role: "reward",
          durationSeconds: 3,
          startPrompt: "s2",
          endPrompt: "e2",
          videoPrompt: "v2",
          status: "ready",
          videoPath: "assets/scene-2/video.mp4",
        },
      ];
    } else {
      manifest.scenes[0]!.videoPath = "assets/scene-1/video.mp4";
      manifest.scenes[1]!.videoPath = "assets/scene-2/video.mp4";
    }
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const result = await exportProject({
      workspaceDir: tmpDir,
      fps: 24,
      skipUpload: true,
      transition: "fade",
      transitionDurationSeconds: 0.4,
      trimStartSeconds: 0.2,
    });

    assert.equal(result.qaReport.passed, true);
    assert.ok(
      result.qaReport.durationDeltaSeconds <= result.qaReport.frameToleranceSeconds,
      `durationDeltaSeconds (${result.qaReport.durationDeltaSeconds}) must be <= ${result.qaReport.frameToleranceSeconds}`,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("exportProject 4x5s exact-slot clips with xfade + acrossfade preserves 20s targetDurationSeconds ± 1 frame", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-xfade-4x5-"));
  try {
    const assetsDir = path.join(tmpDir, "assets");
    const sceneIds = ["scene-1", "scene-2", "scene-3", "scene-4"];
    const colors = ["blue", "red", "green", "yellow"];
    const freqs = [440, 880, 1320, 1760];
    for (let i = 0; i < sceneIds.length; i += 1) {
      const sId = sceneIds[i]!;
      await mkdir(path.join(assetsDir, sId), { recursive: true });
      await execFileAsync("ffmpeg", [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${colors[i]}:s=320x180:d=5:r=24`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${freqs[i]}:duration=5:sample_rate=44100`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        path.join(assetsDir, sId, "video.mp4"),
      ]);
    }

    const initM = await initWorkspace(tmpDir, {
      title: "Xfade 4x5s Test",
      topic: "Transition QA 20s",
      summary: "Test 4x5s xfade + acrossfade",
      targetDurationSeconds: 20,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });

    const client = new MockDeskGatewayClient({ statePath: path.join(tmpDir, "mock-state.json") });
    const remote = await client.createProject(
      { name: "Xfade 4x5s Test", topic: "Transition QA 20s" },
      "proj-xfade-4x5",
    );
    initM.projectId = remote.id;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(initM, null, 2));

    const manifest = await readManifest(tmpDir);
    manifest.scenes = sceneIds.map((id, index) => ({
      id,
      index,
      name: `S${index + 1}`,
      role: index === 0 ? "hook" : index === 3 ? "reward" : "body",
      durationSeconds: 5,
      startPrompt: `s${index + 1}`,
      endPrompt: `e${index + 1}`,
      videoPrompt: `v${index + 1}`,
      status: "ready",
      videoPath: `assets/${id}/video.mp4`,
    }));
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(manifest, null, 2));

    const result = await exportProject({
      workspaceDir: tmpDir,
      fps: 24,
      skipUpload: true,
      transition: "fade",
      transitionDurationSeconds: 0.4,
    });

    assert.equal(result.qaReport.passed, true);
    assert.equal(result.qaReport.targetDurationSeconds, 20);
    assert.ok(result.ffprobe.audioStream, "exported video must have audioStream");
    const audioDur = Number(result.ffprobe.audioStream.duration ?? result.ffprobe.durationSeconds);
    assert.ok(
      Math.abs(audioDur - 20) <= result.qaReport.frameToleranceSeconds,
      `audio duration (${audioDur}) must be within 1 frame of 20s`,
    );
    assert.ok(
      result.qaReport.durationDeltaSeconds <= result.qaReport.frameToleranceSeconds,
      `durationDeltaSeconds (${result.qaReport.durationDeltaSeconds}) must be <= ${result.qaReport.frameToleranceSeconds}`,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("exportProject supports per-scene sceneTrims and scenePlaybackRates with audio atempo", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-scene-speed-"));
  try {
    const assetsDir = path.join(tmpDir, "assets");
    await mkdir(path.join(assetsDir, "scene-1"), { recursive: true });
    await execFileAsync("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:d=8:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=8:sample_rate=44100",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      path.join(assetsDir, "scene-1", "video.mp4"),
    ]);

    await initWorkspace(tmpDir, {
      title: "Per-Scene Speed Test",
      topic: "Speed QA",
      summary: "Test sceneTrims & scenePlaybackRates",
      targetDurationSeconds: 5,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });

    const manifest = await readManifest(tmpDir);
    manifest.scenes = [
      {
        id: "scene-1",
        index: 0,
        name: "S1",
        role: "hook",
        durationSeconds: 5,
        startPrompt: "s1",
        endPrompt: "e1",
        videoPrompt: "v1",
        status: "ready",
        videoPath: "assets/scene-1/video.mp4",
      },
    ];
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(manifest, null, 2));

    const result = await exportProject({
      workspaceDir: tmpDir,
      fps: 24,
      skipUpload: true,
      sceneTrims: { "scene-1": 1.0 },
      scenePlaybackRates: { "scene-1": 1.25 },
    });

    assert.equal(result.qaReport.passed, true);
    assert.ok(
      result.qaReport.durationDeltaSeconds <= result.qaReport.frameToleranceSeconds,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("buildCreateJobPayload selects frames (max 2, no character sheet) vs ingredients (max 5) and classifyAndFixInvalidParams handles bounded retry", async () => {
  const { buildCreateJobPayload } = await import("../src/workflow/payloads.js");
  const { classifyAndFixInvalidParams } = await import("../src/workflow/orchestrator.js");

  const baseManifest = {
    schemaVersion: 1 as const,
    projectId: "proj_1",
    orchestrator: "desk" as const,
    stateRevision: 1,
    brief: {
      title: "Mode Test",
      topic: "Cat",
      summary: "Test",
      targetDurationSeconds: 5,
      aspectRatio: "16:9" as const,
      referenceFiles: ["refs/char.png"],
      createdAt: new Date().toISOString(),
    },
    referenceAssetIds: ["char-sheet-id"],
    scenes: [],
    jobs: {},
    assets: {
      "start-id": {
        assetId: "start-id",
        projectId: "proj_1",
        sceneId: "scene-1",
        jobId: "j1",
        kind: "output" as const,
        relativePath: "assets/scene-1/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "abc",
        verified: true,
        createdAt: new Date().toISOString(),
      },
      "end-id": {
        assetId: "end-id",
        projectId: "proj_1",
        sceneId: "scene-1",
        jobId: "j2",
        kind: "output" as const,
        relativePath: "assets/scene-1/end.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "def",
        verified: true,
        createdAt: new Date().toISOString(),
      },
    },
    intents: {},
    exports: [],
    updatedAt: new Date().toISOString(),
  };

  // 1. Start-End Frames: must NOT include char-sheet-id (3rd image)
  const framesPayload = buildCreateJobPayload(
    baseManifest,
    {
      id: "scene-1",
      index: 0,
      name: "S1",
      role: "hook",
      durationSeconds: 5,
      startPrompt: "s",
      endPrompt: "e",
      videoPrompt: "v",
      referenceAssetIds: ["char-sheet-id"],
      status: "planned",
      startImagePath: "assets/scene-1/start.png",
      endImagePath: "assets/scene-1/end.png",
    },
    "video",
  );
  assert.equal(framesPayload.video_mode, "frames");
  assert.deepEqual(framesPayload.reference_asset_ids, ["start-id", "end-id"]);

  // 2. Ingredients: Desk payload boundary caps at 3 refs while non-desk provider keeps cap 5
  const ingPayload = buildCreateJobPayload(
    { ...baseManifest, brief: { ...baseManifest.brief, studioType: "ingredients" } },
    {
      id: "scene-2",
      index: 1,
      name: "S2",
      role: "body",
      durationSeconds: 5,
      startPrompt: "s",
      endPrompt: "e",
      videoPrompt: "v",
      referenceAssetIds: ["r1", "r2", "r3", "r4", "r5", "r6"],
      status: "planned",
    },
    "video",
    { video: { max_reference_assets: 6 } } as unknown as Parameters<typeof buildCreateJobPayload>[3],
  );
  assert.equal(ingPayload.video_mode, "ingredients");
  assert.deepEqual(ingPayload.reference_asset_ids, ["r1", "r2", "r3"]);

  const nonDeskIngPayload = buildCreateJobPayload(
    {
      ...baseManifest,
      orchestrator: "cinema_manager",
      brief: { ...baseManifest.brief, studioType: "ingredients" },
    },
    {
      id: "scene-2",
      index: 1,
      name: "S2",
      role: "body",
      durationSeconds: 5,
      startPrompt: "s",
      endPrompt: "e",
      videoPrompt: "v",
      referenceAssetIds: ["r1", "r2", "r3", "r4", "r5", "r6"],
      status: "planned",
    },
    "video",
    { video: { max_reference_assets: 6 } } as unknown as Parameters<typeof buildCreateJobPayload>[3],
  );
  assert.equal(nonDeskIngPayload.video_mode, "ingredients");
  assert.deepEqual(nonDeskIngPayload.reference_asset_ids, ["r1", "r2", "r3", "r4", "r5"]);

  // 3. invalid_params classification
  const fixable = classifyAndFixInvalidParams(
    { ...ingPayload, reference_asset_ids: ["start-id", "end-id", "char-sheet-id"] },
    "reference_file_paths max 2 for video in frames mode",
    ["start-id", "end-id"],
  );
  assert.equal(fixable.fixable, true);
  assert.equal(fixable.patch?.video_mode, "frames");
  assert.deepEqual(fixable.patch?.reference_asset_ids, ["start-id", "end-id"]);

  const noFrames = classifyAndFixInvalidParams(
    ingPayload,
    "reference_file_paths max 2 for video in frames mode",
    [],
  );
  assert.equal(noFrames.fixable, false);

  const unfixable = classifyAndFixInvalidParams(ingPayload, "invalid duration_seconds");
  assert.equal(unfixable.fixable, false);

  // 4. Only End frame exists in start_end_frames -> must throw (no fallback to ingredients)
  assert.throws(
    () =>
      buildCreateJobPayload(
        baseManifest,
        {
          id: "scene-1",
          index: 0,
          name: "S1",
          role: "hook",
          durationSeconds: 5,
          startPrompt: "s",
          endPrompt: "e",
          videoPrompt: "v",
          referenceAssetIds: ["char-sheet-id"],
          status: "planned",
          endImagePath: "assets/scene-1/end.png",
        },
        "video",
        { video: { max_reference_assets: 6 } } as unknown as Parameters<typeof buildCreateJobPayload>[3],
      ),
    /both verified Start and End frames are required/,
  );
});

test("orchestrateProject via HttpDeskGatewayClient retries fixable invalid_params once and keeps unfixable failed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-inv-retry-"));
  try {
    const postedBodies: Array<Record<string, unknown>> = [];
    let getJobCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      if (url.endsWith("/capabilities") && method === "GET") {
        return new Response(
          JSON.stringify({ can_create_projects: true, media: ["image", "video"], muses: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/projects/proj_1") && method === "GET") {
        return new Response(
          JSON.stringify({
            project: {
              id: "proj_1",
              name: "Invalid Params Retry",
              state_revision: 1,
              orchestrator: "desk",
              status: "active",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/projects/proj_1/jobs") && method === "GET") {
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/projects/proj_1/assets") && method === "GET") {
        return new Response(JSON.stringify({ assets: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/projects/proj_1/jobs") && method === "POST") {
        postedBodies.push(body ?? {});
        const jobId = `job_${postedBodies.length}`;
        return new Response(JSON.stringify({ job_id: jobId }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/projects/proj_1/jobs/job_1") && method === "GET") {
        getJobCount += 1;
        return new Response(
          JSON.stringify({
            job: {
              id: "job_1",
              project_id: "proj_1",
              scene_id: "scene-1",
              kind: "video",
              node_type: "video",
              status: "failed",
              cancellation_requested: false,
              result_asset_ids: [],
              error: {
                code: "invalid_params",
                message: "reference_file_paths max 2 for video in frames mode",
                retryable: false,
              },
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/projects/proj_1/jobs/job_2") && method === "GET") {
        return new Response(
          JSON.stringify({
            job: {
              id: "job_2",
              project_id: "proj_1",
              scene_id: "scene-1",
              kind: "video",
              node_type: "video",
              status: "failed",
              cancellation_requested: false,
              result_asset_ids: [],
              error: {
                code: "invalid_params",
                message: "invalid duration_seconds",
                retryable: false,
              },
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const client = new HttpDeskGatewayClient({
      baseUrl: "http://127.0.0.1:9999",
      token: "test-token",
      fetchImpl: fetchMock,
    });

    const manifest = await initWorkspace(tmpDir, {
      title: "Invalid Params Retry",
      topic: "Retry",
      summary: "Test",
      targetDurationSeconds: 5,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    manifest.projectId = "proj_1";
    manifest.assets = {
      "start-id": {
        assetId: "start-id",
        projectId: "proj_1",
        sceneId: "scene-1",
        jobId: "j0",
        kind: "output",
        relativePath: "assets/scene-1/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "abc",
        verified: true,
        createdAt: new Date().toISOString(),
      },
      "end-id": {
        assetId: "end-id",
        projectId: "proj_1",
        sceneId: "scene-1",
        jobId: "j0b",
        kind: "output",
        relativePath: "assets/scene-1/end.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "def",
        verified: true,
        createdAt: new Date().toISOString(),
      },
    };
    manifest.scenes = [
      {
        id: "scene-1",
        index: 0,
        name: "S1",
        role: "hook",
        durationSeconds: 5,
        startPrompt: "s",
        endPrompt: "e",
        videoPrompt: "v",
        referenceAssetIds: ["r1", "r2", "r3"],
        startImagePath: "assets/scene-1/start.png",
        endImagePath: "assets/scene-1/end.png",
        status: "planned",
      },
    ];
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(manifest, null, 2));

    const res = await resumeProject({
      workspaceDir: tmpDir,
      client,
      pollIntervalMs: 10,
      timeoutMs: 5_000,
      keyframes: false,
    });

    assert.ok(getJobCount >= 1);
    assert.equal(postedBodies.length, 1, "must not retry when fixedPayload equals basePayload");
    assert.equal(postedBodies[0]?.video_mode, "frames");
    assert.deepEqual(postedBodies[0]?.reference_asset_ids, ["start-id", "end-id"]);
    assert.equal(res.failedJobs.length, 1);
    assert.equal(res.failedJobs[0]?.jobId, "job_1");
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Ingredients selects ordered 4/10 refs from any scene node, and Start-End blocks video when End is missing", async () => {
  const { buildCreateJobPayload } = await import("../src/workflow/payloads.js");

  const tenRefs = Array.from({ length: 10 }, (_, i) => `ref-${i + 1}`);
  const selectedFour = [tenRefs[3]!, tenRefs[0]!, tenRefs[8]!, tenRefs[2]!]; // ordered 4/10

  const manifest = {
    schemaVersion: 1 as const,
    projectId: "proj_studio",
    orchestrator: "desk" as const,
    stateRevision: 2,
    brief: {
      title: "Studio Ref Test",
      topic: "Cat",
      summary: "Test",
      targetDurationSeconds: 5,
      aspectRatio: "16:9" as const,
      studioType: "ingredients" as const,
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    },
    referenceAssetIds: tenRefs,
    scenes: [],
    jobs: {},
    assets: {
      "start-id": {
        assetId: "start-id",
        projectId: "proj_studio",
        sceneId: "scene-1",
        jobId: "j1",
        kind: "output" as const,
        relativePath: "assets/scene-1/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "abc",
        verified: true,
        createdAt: new Date().toISOString(),
      },
      "other-scene-node-id": {
        assetId: "other-scene-node-id",
        projectId: "proj_studio",
        sceneId: "scene-2",
        jobId: "j2",
        kind: "output" as const,
        relativePath: "assets/scene-2/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "def",
        verified: true,
        createdAt: new Date().toISOString(),
      },
    },
    intents: {},
    exports: [],
    updatedAt: new Date().toISOString(),
  };

  // 1. Desk Ingredients caps ordered 4/10 refs at 3, while non-desk provider preserves 4/5
  const replacedFour = [selectedFour[0]!, "other-scene-node-id", selectedFour[2]!, selectedFour[3]!];
  const ingPayload = buildCreateJobPayload(
    manifest,
    {
      id: "scene-1",
      index: 0,
      name: "S1",
      role: "hook",
      durationSeconds: 5,
      startPrompt: "s",
      endPrompt: "e",
      videoPrompt: "v",
      referenceAssetIds: replacedFour,
      status: "planned",
    },
    "video",
    { video: { max_reference_assets: 6 } } as unknown as Parameters<typeof buildCreateJobPayload>[3],
  );
  assert.equal(ingPayload.video_mode, "ingredients");
  assert.deepEqual(ingPayload.reference_asset_ids, replacedFour.slice(0, 3));

  const providerIngPayload = buildCreateJobPayload(
    { ...manifest, orchestrator: "cinema_manager" as const },
    {
      id: "scene-1",
      index: 0,
      name: "S1",
      role: "hook",
      durationSeconds: 5,
      startPrompt: "s",
      endPrompt: "e",
      videoPrompt: "v",
      referenceAssetIds: replacedFour,
      status: "planned",
    },
    "video",
    { video: { max_reference_assets: 6 } } as unknown as Parameters<typeof buildCreateJobPayload>[3],
  );
  assert.equal(providerIngPayload.video_mode, "ingredients");
  assert.deepEqual(providerIngPayload.reference_asset_ids, replacedFour);

  // 2. Start-End Frames with missing End -> must throw (block dispatch)
  const startEndManifest = {
    ...manifest,
    brief: { ...manifest.brief, studioType: "start_end_frames" as const },
  };
  assert.throws(
    () =>
      buildCreateJobPayload(
        startEndManifest,
        {
          id: "scene-1",
          index: 0,
          name: "S1",
          role: "hook",
          durationSeconds: 5,
          startPrompt: "s",
          endPrompt: "e",
          videoPrompt: "v",
          referenceAssetIds: ["ref-1"],
          startImagePath: "assets/scene-1/start.png",
          status: "planned",
        },
        "video",
      ),
    /both verified Start and End frames are required/,
  );
});

test("planProject with force=true requires confirmPrompt when reference_asset_ids list or order changes", async () => {
  const { planProject } = await import("../src/workflow/planner.js");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-confirm-prompt-"));
  try {
    const client = new MockDeskGatewayClient({ statePath: path.join(tmpDir, "mock-state.json") });
    const manifest = await initWorkspace(tmpDir, {
      title: "Confirm Prompt Test",
      topic: "Cat",
      summary: "Test",
      targetDurationSeconds: 5,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const remote = await client.createProject({ name: "Confirm Prompt Test", topic: "Cat" }, "proj-cp-1");
    manifest.projectId = remote.id;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(tmpDir, "project.json"), JSON.stringify(manifest, null, 2));

    const scenesPath1 = path.join(tmpDir, "scenes1.json");
    const scenesPath2 = path.join(tmpDir, "scenes2.json");
    await writeFile(
      scenesPath1,
      JSON.stringify([
        {
          id: "scene-1",
          name: "S1",
          role: "hook",
          duration_seconds: 5,
          start_prompt: "s1",
          end_prompt: "e1",
          video_prompt: "v1",
          reference_asset_ids: ["r1", "r2"],
        },
      ]),
    );
    await writeFile(
      scenesPath2,
      JSON.stringify([
        {
          id: "scene-1",
          name: "S1",
          role: "hook",
          duration_seconds: 5,
          start_prompt: "s1",
          end_prompt: "e1",
          video_prompt: "v1 updated",
          reference_asset_ids: ["r2", "r1"],
        },
      ]),
    );

    await planProject({ workspaceDir: tmpDir, client, scenesFile: scenesPath1 });

    await assert.rejects(
      () => planProject({ workspaceDir: tmpDir, client, force: true, scenesFile: scenesPath2 }),
      /prompt_confirmation_required/,
    );

    const okRes = await planProject({
      workspaceDir: tmpDir,
      client,
      force: true,
      confirmPrompt: true,
      scenesFile: scenesPath2,
    });
    assert.equal(okRes.manifest.scenes[0]?.videoPrompt, "v1 updated");
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
