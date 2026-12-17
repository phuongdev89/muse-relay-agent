import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  MockDeskGatewayClient,
  buildCreateJobPayload,
  createIdempotencyKey,
  dispatchAndPollSceneJobs,
  initWorkspace,
  planProject,
  planSceneDurations,
  readManifest,
  recordIntent,
  resumeProject,
  retryScene,
  runFfprobe,
  synthesizeMockPng,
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
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args]);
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

test("planSceneDurations handles exact 40s split and non-divisible trim note", () => {
  const exact40 = planSceneDurations(40, [4, 5, 6, 8]);
  assert.deepEqual(exact40.durations, [8, 8, 8, 8, 8]);
  assert.equal(exact40.totalPlannedSeconds, 40);
  assert.equal(exact40.exactMatch, true);

  const exact13 = planSceneDurations(13, [4, 5, 6, 8]);
  assert.equal(
    exact13.durations.reduce((a, b) => a + b, 0),
    13,
  );
  assert.equal(exact13.exactMatch, true);

  const trim3 = planSceneDurations(3, [4, 5, 8]);
  assert.deepEqual(trim3.durations, [4]);
  assert.equal(trim3.exactMatch, false);
  assert.match(trim3.editorialTrimNote ?? "", /Trim 1s/);
});

test("Phase 2 CLI end-to-end 40s 5-scene production with refs, group, FFmpeg/ffprobe, and export", async () => {
  const tmp = await makeTempDir("desk-p2-cli-");
  try {
    const ws = path.join(tmp, "workspace");
    const mockState = path.join(tmp, "mock-state.json");
    const cfgPath = path.join(tmp, "config.json");
    const refFile = path.join(tmp, "fox-ref.png");

    const pngBytes = await synthesizeMockPng({ width: 128, height: 128, useFfmpeg: true });
    await writeFile(refFile, pngBytes);

    // 1. config set & capabilities
    const cfgSet = await runCliJson([
      "config",
      "set",
      "--config",
      cfgPath,
      "--gateway",
      "mock",
      "--mock-state",
      mockState,
    ]);
    assert.equal(cfgSet.exitCode, 0);
    assert.equal(cfgSet.json.ok, true);

    const capsRes = await runCliJson(["capabilities", "--config", cfgPath]);
    assert.equal(capsRes.exitCode, 0);
    assert.equal(capsRes.json.ok, true);

    // 2. init with --ref and --group
    const initRes = await runCliJson([
      "init",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--title",
      "Lantern Valley",
      "--topic",
      "A small paper lantern spirit guides a lost red fox home",
      "--brief",
      "40s animated short with warm amber lantern",
      "--duration",
      "40",
      "--aspect-ratio",
      "16:9",
      "--style",
      "stylized 3D animation",
      "--studio-type",
      "start_end_frames",
      "--ref",
      refFile,
      "--group",
    ]);
    assert.equal(initRes.exitCode, 0);
    assert.equal(initRes.json.ok, true);
    assert.ok(typeof initRes.json.projectId === "string");
    assert.ok(typeof initRes.json.groupId === "string");
    assert.deepEqual(initRes.json.referenceFiles, ["refs/fox-ref.png"]);

    // 3. plan
    const planRes = await runCliJson([
      "plan",
      "--config",
      cfgPath,
      "--workspace",
      ws,
    ]);
    assert.equal(planRes.exitCode, 0);
    assert.equal(planRes.json.ok, true);
    assert.equal(planRes.json.storyboardRevision, 1);
    assert.equal(planRes.json.totalDurationSeconds, 40);
    const plannedScenes = planRes.json.scenes as Array<{ id: string; durationSeconds: number }>;
    assert.equal(plannedScenes.length, 5);
    assert.ok(plannedScenes.every((s) => s.durationSeconds === 8));

    // Verify storyboard artifacts exist
    await stat(path.join(ws, "storyboard/script.md"));
    await stat(path.join(ws, "storyboard/characters.md"));
    await stat(path.join(ws, "storyboard/storyboard.json"));

    // 4. resume (dispatch & poll 5 scenes x [start, end, video], download & verify)
    const resumeRes = await runCliJson([
      "resume",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--poll-interval-ms",
      "50",
    ]);
    assert.equal(resumeRes.exitCode, 0);
    assert.equal(resumeRes.json.ok, true);
    assert.equal((resumeRes.json.failedJobs as unknown[]).length, 0);
    assert.equal((resumeRes.json.dispatchedJobIds as unknown[]).length, 15);

    const manifestAfterResume = await readManifest(ws);
    for (let i = 1; i <= 5; i += 1) {
      const s = manifestAfterResume.scenes[i - 1]!;
      assert.equal(s.status, "ready");
      assert.equal(s.startImagePath, `assets/scene-${i}/start.png`);
      assert.equal(s.endImagePath, `assets/scene-${i}/end.png`);
      assert.equal(s.videoPath, `assets/scene-${i}/video.mp4`);
    }

    // 5. group commands (send without mention, send with mention, messages)
    const msgNoMention = await runCliJson([
      "group",
      "send",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--text",
      "All 5 scenes verified locally.",
    ]);
    assert.equal(msgNoMention.exitCode, 0);
    assert.deepEqual(msgNoMention.json.wokenAgents, []);

    const msgMention = await runCliJson([
      "group",
      "send",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--mention",
      "Visual Agent",
      "--text",
      "confirm emerald scarf color consistency",
    ]);
    assert.equal(msgMention.exitCode, 0);
    assert.deepEqual(msgMention.json.wokenAgents, ["agent-visual-01"]);

    const forbiddenMsg = await runCliJson([
      "group",
      "send",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--text",
      "Ask the other muse in the fleet",
    ]);
    assert.equal(forbiddenMsg.exitCode, 1);
    assert.equal(forbiddenMsg.json.ok, false);

    const msgList = await runCliJson([
      "group",
      "messages",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--limit",
      "10",
    ]);
    assert.equal(msgList.exitCode, 0);
    assert.ok((msgList.json.items as unknown[]).length >= 3);

    // 6. status --sync
    const statusRes = await runCliJson([
      "status",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--sync",
    ]);
    assert.equal(statusRes.exitCode, 0);
    assert.equal(statusRes.json.synced, true);

    // 7. export (FFmpeg timeline + audio/subtitles + ffprobe ±1 frame + QA + upload)
    const exportRes = await runCliJson([
      "export",
      "--config",
      cfgPath,
      "--workspace",
      ws,
      "--fps",
      "24",
    ]);
    assert.equal(exportRes.exitCode, 0);
    assert.equal(exportRes.json.ok, true);
    assert.equal(exportRes.json.localPath, "exports/final.mp4");
    assert.ok(typeof exportRes.json.assetId === "string");
    assert.ok(typeof exportRes.json.webUrl === "string");

    const finalProbe = await runFfprobe(path.join(ws, "exports/final.mp4"));
    assert.ok(finalProbe.videoStream !== null);
    assert.ok(finalProbe.audioStream !== null);
    assert.ok(finalProbe.subtitleStream !== null);
    assert.ok(
      Math.abs(finalProbe.durationSeconds - 40) <= 1 / 24,
      `Expected 40s ± 1/24s, got ${finalProbe.durationSeconds}`,
    );

    const qaRaw = await readFile(path.join(ws, "exports/qa-report.json"), "utf8");
    const qa = JSON.parse(qaRaw) as { passed: boolean };
    assert.equal(qa.passed, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Crash recovery replays pending create_job intent to same job_id and retryScene uses new key after failure", async () => {
  const tmp = await makeTempDir("desk-p2-recover-");
  try {
    const ws = path.join(tmp, "workspace");
    const mockState = path.join(tmp, "mock-state.json");
    const client = new MockDeskGatewayClient({
      statePath: mockState,
      pollsToComplete: 2,
      useFfmpeg: true,
    });

    await initWorkspace(ws, {
      title: "Recovery Test",
      topic: "Lantern bridge",
      summary: "16s 2-scene test",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    const proj = await client.createProject({
      name: "Recovery Test",
      topic: "Lantern bridge",
      orchestrator: "desk",
    });
    const m0 = await readManifest(ws);
    await (await import("../src/manifest.js")).reconcileProjectSnapshot(ws, proj);
    await planProject({ workspaceDir: ws, client });

    // Arm simulated drop right after Gateway accepts scene-1 start job
    const mPlanned = await readManifest(ws);
    const scene1 = mPlanned.scenes[0]!;
    const caps = await client.getCapabilities();
    const s1StartPayload = buildCreateJobPayload(mPlanned, scene1, "start", caps);
    const crashedKey = createIdempotencyKey("crash-s1-start");

    await recordIntent(ws, {
      kind: "create_job",
      idempotencyKey: crashedKey,
      sceneId: "scene-1",
      nodeType: "start",
      payload: s1StartPayload,
    });
    await client.armSimulatedConnectionDrop(1);
    await assert.rejects(() =>
      client.createJob(proj.id, s1StartPayload, crashedKey),
    );

    // Check what job_id the Gateway persisted before dropping
    const gatewayJobsBeforeResume = await client.listJobs(proj.id);
    assert.equal(gatewayJobsBeforeResume.items.length, 1);
    const persistedJobId = gatewayJobsBeforeResume.items[0]!.id;

    // Configure scene-2 video to fail once so we can test selective retryScene
    await client.setTargetFailure("scene-2:video", {
      errorCode: "render_error",
      errorMessage: "Simulated GPU timeout",
      retryable: true,
      remainingFailures: 1,
    });

    const createJob = client.createJob.bind(client);
    client.createJob = async (projectId, request, key) => {
      if (request.node_type === "end") {
        const current = await readManifest(ws);
        const start = Object.values(current.assets).find(
          (asset) => asset.sceneId === request.scene_id &&
            asset.verified && asset.relativePath === `assets/${request.scene_id}/start.png`,
        );
        assert.ok(start, "End must wait for the verified Start frame");
        assert.equal(request.reference_asset_ids?.[0], start.assetId);
      }
      return createJob(projectId, request, key);
    };

    const resumed = await resumeProject({
      workspaceDir: ws,
      client,
      pollIntervalMs: 30,
    });

    assert.equal(resumed.recoveredIntents.length, 1);
    assert.equal(resumed.recoveredIntents[0]?.idempotencyKey, crashedKey);
    assert.equal(resumed.recoveredIntents[0]?.resolvedId, persistedJobId);
    assert.equal(resumed.recoveredIntents[0]?.action, "matched_remote");

    // Scene-1 succeeded, Scene-2 failed on video
    assert.equal(resumed.failedJobs.length, 1);
    assert.equal(resumed.failedJobs[0]?.sceneId, "scene-2");
    assert.equal(resumed.failedJobs[0]?.nodeType, "video");
    assert.equal(resumed.manifest.scenes[0]?.status, "ready");
    assert.equal(resumed.manifest.scenes[1]?.status, "failed");

    // Retry scene-2 video using a brand-new idempotency key
    const retried = await retryScene({
      workspaceDir: ws,
      client,
      sceneId: "scene-2",
      nodeType: "video",
      pollIntervalMs: 30,
    });

    assert.notEqual(retried.idempotencyKey, resumed.failedJobs[0]?.idempotencyKey);
    assert.equal(retried.job.status, "succeeded");
    assert.deepEqual(retried.downloadedAssets, ["assets/scene-2/video.mp4"]);
    assert.equal(retried.manifest.scenes[1]?.status, "ready");

    // Verify retryScene refuses when a job is still queued/running
    const activeJob = await client.createJob(
      proj.id,
      buildCreateJobPayload(retried.manifest, retried.manifest.scenes[1]!, "video", caps),
      createIdempotencyKey("active-check"),
    );
    assert.equal(activeJob.status, "queued");
    await assert.rejects(
      () =>
        retryScene({
          workspaceDir: ws,
          client,
          sceneId: "scene-2",
          nodeType: "video",
        }),
      /non-terminal job still active/i,
    );

    // Silence unused var warning for m0
    assert.equal(m0.projectId, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("orchestrator can dispatch directly when supports_start_end_frames=false and CLI emits JSON errors", async () => {
  const tmp = await makeTempDir("desk-p2-direct-");
  try {
    const ws = path.join(tmp, "ws");
    const mockState = path.join(tmp, "mock-state.json");
    const client = new MockDeskGatewayClient({
      statePath: mockState,
      pollsToComplete: 1,
      useFfmpeg: true,
    });

    await initWorkspace(ws, {
      title: "Direct Video",
      topic: "Direct clip generation",
      summary: "8s single scene",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: "2026-12-08T10:00:00.000Z",
    });

    const proj = await client.createProject({
      name: "Direct Video",
      topic: "Direct clip generation",
      orchestrator: "desk",
    });
    const { reconcileProjectSnapshot } = await import("../src/manifest.js");
    await reconcileProjectSnapshot(ws, proj);
    await planProject({ workspaceDir: ws, client });

    const result = await dispatchAndPollSceneJobs({
      workspaceDir: ws,
      client,
      pollIntervalMs: 20,
      keyframes: false,
    });
    assert.equal(result.dispatchedJobIds.length, 1);
    assert.deepEqual(result.downloadedAssets, ["assets/scene-1/video.mp4"]);

    // Unknown CLI command returns structured JSON error with exitCode 1
    const badCmd = await runCliJson(["nonexistent-cmd", "--compact"]);
    assert.equal(badCmd.exitCode, 1);
    assert.equal(badCmd.json.ok, false);
    assert.equal((badCmd.json.error as { code: string }).code, "unknown_command");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("frame review queues four alternatives for one node and waits for selection before End", async () => {
  const tmp = await makeTempDir("desk-frame-review-");
  try {
    const workspaceDir = path.join(tmp, "project");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({ statePath, pollsToComplete: 1, useFfmpeg: true });
    await initWorkspace(workspaceDir, {
      title: "Frame Review",
      topic: "Lantern",
      summary: "16 seconds",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Frame Review", topic: "Lantern" });
    const { reconcileProjectSnapshot } = await import("../src/manifest.js");
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({ workspaceDir, client });

    const options = { workspaceDir, client, reviewCandidates: true, keyframesOnly: true, pollIntervalMs: 50 };
    const caps = await client.getCapabilities();
    await assert.rejects(
      dispatchAndPollSceneJobs({
        ...options, capabilities: { ...caps, supports_frame_candidate_review: false },
      }),
      /Update the Relay Gateway/,
    );
    assert.equal((await client.listJobs(project.id)).items.length, 0);
    const start = await dispatchAndPollSceneJobs(options);
    assert.equal(start.dispatchedJobIds.length, 1);
    assert.equal(start.manifest.scenes[0]?.startImagePath, undefined);
    const job = start.manifest.jobs[start.dispatchedJobIds[0]!]!;
    assert.equal(job.nodeType, "start");
    assert.equal(job.workerCount, 4);
    assert.equal(job.assetIds.length, 4);
    assert.equal(new Set(start.downloadedAssets).size, 4);
    assert.deepEqual((await dispatchAndPollSceneJobs(options)).dispatchedJobIds, []);

    const chosen = job.assetIds[2]!;
    const selected = await runCliJson([
      "select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--job", job.jobId, "--asset", chosen,
    ]);
    assert.equal(selected.exitCode, 0, JSON.stringify(selected.json));
    assert.equal(selected.json.path, start.manifest.assets[chosen]?.relativePath);

    const create = client.createJob.bind(client);
    client.createJob = (projectId, payload, key) => {
      assert.equal(payload.node_type, "end");
      assert.equal(payload.count, 4);
      assert.equal(payload.reference_asset_ids?.[0], chosen);
      return create(projectId, payload, key);
    };
    const end = await dispatchAndPollSceneJobs(options);
    assert.equal(end.dispatchedJobIds.length, 1);
    assert.equal(end.manifest.jobs[end.dispatchedJobIds[0]!]?.assetIds.length, 4);
    assert.equal(end.manifest.scenes[0]?.endImagePath, undefined);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
