import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import type { DeskGatewayClient } from "../src/client/types.js";
import { initWorkspace, readManifest, reconcileProjectSnapshot } from "../src/manifest.js";
import type { CreateJobRequest, GatewayAsset, GatewayJob } from "../src/types.js";
import { dispatchAndPollSceneJobs, isEarlyReviewReady } from "../src/workflow/orchestrator.js";
import { planProject } from "../src/workflow/planner.js";
import { resumeProject } from "../src/workflow/recovery.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), "dist/cli.js");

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

test("isEarlyReviewReady enforces strictly greater than 2/3 threshold", () => {
  assert.equal(isEarlyReviewReady(0, 4), false);
  assert.equal(isEarlyReviewReady(2, 4), false);
  assert.equal(isEarlyReviewReady(3, 4), true);
  assert.equal(isEarlyReviewReady(2, 3), false);
  assert.equal(isEarlyReviewReady(3, 3), true);
  assert.equal(isEarlyReviewReady(3, 5), false);
  assert.equal(isEarlyReviewReady(4, 5), true);
});

test("pipelined resume dispatches shot N video in parallel with shot N+1 start and yields when keyframe is ready", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-pipeline-parallel-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const baseClient = new MockDeskGatewayClient({ statePath, useFfmpeg: false, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Pipeline",
      topic: "Lantern",
      summary: "16s",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await baseClient.createProject({ name: "Pipeline", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({
      workspaceDir,
      client: baseClient,
      scenes: [
        { id: "scene-1", name: "S1", role: "hook", duration_seconds: 8, start_prompt: "S1 start", end_prompt: "S1 end", video_prompt: "S1 vid" },
        { id: "scene-2", name: "S2", role: "body", duration_seconds: 8, start_prompt: "S2 start", end_prompt: "S2 end", video_prompt: "S2 vid" },
      ],
    });

    // Approve scene-1 start and end
    const s1Start = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    const s1StartJob = s1Start.manifest.jobs[s1Start.dispatchedJobIds[0]!]!;
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", s1StartJob.jobId, "--asset", s1StartJob.assetIds[0]!]);

    const s1End = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    const s1EndJob = s1End.manifest.jobs[s1End.dispatchedJobIds[0]!]!;
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", s1EndJob.jobId, "--asset", s1EndJob.assetIds[0]!]);

    // Wrap getJob so scene-1 video stays running while scene-2 start finishes
    let videoPolls = 0;
    const client: DeskGatewayClient = {
      ...baseClient,
      getCapabilities: baseClient.getCapabilities.bind(baseClient),
      getProject: baseClient.getProject.bind(baseClient),
      createJob: baseClient.createJob.bind(baseClient),
      listJobs: baseClient.listJobs.bind(baseClient),
      listAssets: baseClient.listAssets.bind(baseClient),
      getAsset: baseClient.getAsset.bind(baseClient),
      downloadAssetContent: baseClient.downloadAssetContent.bind(baseClient),
      selectFrame: baseClient.selectFrame.bind(baseClient),
      getJob: async (projectId, jobId) => {
        const job = await baseClient.getJob(projectId, jobId);
        if (job.scene_id === "scene-1" && job.node_type === "video" && videoPolls < 5) {
          videoPolls += 1;
          return { ...job, status: "running", asset_ids: [] };
        }
        return job;
      },
    };

    const parallel = await dispatchAndPollSceneJobs({ workspaceDir, client, reviewCandidates: true, pollIntervalMs: 20 });
    const dispatchedNodes = parallel.dispatchedJobIds.map((id) => {
      const j = parallel.manifest.jobs[id]!;
      return `${j.sceneId}:${j.nodeType}`;
    });
    assert.ok(dispatchedNodes.includes("scene-1:video"), `expected scene-1:video in ${dispatchedNodes.join(",")}`);
    assert.ok(dispatchedNodes.includes("scene-2:start"), `expected scene-2:start in ${dispatchedNodes.join(",")}`);
    // Returned immediately for scene-2:start review even though scene-1:video was still running
    const s2StartJob = Object.values(parallel.manifest.jobs).find((j) => j.sceneId === "scene-2" && j.nodeType === "start")!;
    assert.equal(s2StartJob.status, "succeeded");
    assert.equal(s2StartJob.assetIds.length, 4);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("early review (>2/3) allows selecting while running OR waiting for remaining, and below-threshold completion is still selectable", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-early-review-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const baseClient = new MockDeskGatewayClient({ statePath, useFfmpeg: false, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Early Review",
      topic: "Lantern",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await baseClient.createProject({ name: "Early Review", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({
      workspaceDir,
      client: baseClient,
      scenes: [
        { id: "scene-1", name: "S1", role: "hook", duration_seconds: 8, start_prompt: "S1 start", end_prompt: "S1 end", video_prompt: "S1 vid" },
      ],
    });

    // Progressive mock: on poll 1, start job is running with 3/4 assets; on poll 2+, it succeeds with 4/4.
    // For end job: succeeds with only 2/4 assets (below 2/3 threshold).
    const pollCounts: Record<string, number> = {};
    const progressiveClient: DeskGatewayClient = {
      ...baseClient,
      getCapabilities: baseClient.getCapabilities.bind(baseClient),
      getProject: baseClient.getProject.bind(baseClient),
      createJob: baseClient.createJob.bind(baseClient),
      listJobs: baseClient.listJobs.bind(baseClient),
      listAssets: baseClient.listAssets.bind(baseClient),
      getAsset: baseClient.getAsset.bind(baseClient),
      downloadAssetContent: baseClient.downloadAssetContent.bind(baseClient),
      selectFrame: async (projectId, jobId, assetId) => {
        // Allow selecting on running job in progressiveClient
        const state = await baseClient.getJob(projectId, jobId);
        if (!state.asset_ids.includes(assetId)) throw new Error("asset missing");
      },
      getJob: async (projectId, jobId) => {
        const job = await baseClient.getJob(projectId, jobId);
        pollCounts[jobId] = (pollCounts[jobId] ?? 0) + 1;
        if (job.node_type === "start" && pollCounts[jobId] === 1 && job.asset_ids.length >= 3) {
          return { ...job, status: "running", asset_ids: job.asset_ids.slice(0, 3) };
        }
        if (job.node_type === "end" && job.status === "succeeded") {
          return { ...job, asset_ids: job.asset_ids.slice(0, 2) };
        }
        return job;
      },
    };

    // 1. Early review returns at 3/4 while running
    const early = await dispatchAndPollSceneJobs({ workspaceDir, client: progressiveClient, reviewCandidates: true, pollIntervalMs: 20 });
    const startJob = Object.values(early.manifest.jobs).find((j) => j.nodeType === "start")!;
    assert.equal(startJob.status, "running");
    assert.equal(startJob.assetIds.length, 3);
    assert.equal(startJob.earlyReviewSeenCount, 3);

    // 2. Waiting for more (calling resume again without selecting) waits for 4/4 completion
    const waited = await dispatchAndPollSceneJobs({ workspaceDir, client: progressiveClient, reviewCandidates: true, pollIntervalMs: 20 });
    const startJobDone = Object.values(waited.manifest.jobs).find((j) => j.nodeType === "start")!;
    assert.equal(startJobDone.status, "succeeded");
    assert.equal(startJobDone.assetIds.length, 4);

    // Select start winner
    await baseClient.selectFrame(project.id, startJobDone.jobId, startJobDone.assetIds[0]!);
    const { registerVerifiedAsset } = await import("../src/manifest.js");
    const chosenAsset = waited.manifest.assets[startJobDone.assetIds[0]!]!;
    await registerVerifiedAsset(workspaceDir, { ...chosenAsset, nodeType: "start", expectedSha256: chosenAsset.sha256 });

    // 3. End job finishes below threshold (2/4) -> still surfaced & selectable
    const endRun = await dispatchAndPollSceneJobs({ workspaceDir, client: progressiveClient, reviewCandidates: true, pollIntervalMs: 20 });
    const endJob = Object.values(endRun.manifest.jobs).find((j) => j.nodeType === "end")!;
    assert.equal(endJob.status, "succeeded");
    assert.equal(endJob.assetIds.length, 2);
    const endSelect = await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", endJob.jobId, "--asset", endJob.assetIds[0]!]);
    assert.equal(endSelect.exitCode, 0, JSON.stringify(endSelect.json));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("dynamic project-config applies mid-run changes: increases dispatch only missing count, decreases stop dispatch, resume never duplicates", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-dynamic-config-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const baseClient = new MockDeskGatewayClient({ statePath, useFfmpeg: true, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Dynamic Config",
      topic: "Lantern",
      summary: "16s",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await baseClient.createProject({ name: "Dynamic Config", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({ workspaceDir, client: baseClient });

    // Set from scene-2: 2 images per keyframe, 3 videos per shot
    const cfgRes = await runCliJson([
      "project-config", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--from-scene", "scene-2", "--image-count", "2", "--video-count", "3",
    ]);
    assert.equal(cfgRes.exitCode, 0, JSON.stringify(cfgRes.json));
    assert.deepEqual(cfgRes.json.appliedScenes, ["scene-2"]);

    // Dispatch scene-1 start (default 4) and approve scene-1 start & end
    const s1Start = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    assert.equal(s1Start.manifest.jobs[s1Start.dispatchedJobIds[0]!]?.workerCount, 4);
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", s1Start.dispatchedJobIds[0]!, "--asset", s1Start.manifest.jobs[s1Start.dispatchedJobIds[0]!]!.assetIds[0]!]);

    const s1End = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", s1End.dispatchedJobIds[0]!, "--asset", s1End.manifest.jobs[s1End.dispatchedJobIds[0]!]!.assetIds[0]!]);

    // Now scene-1 video (count 1) and scene-2 start (count 2!) dispatch
    const s2Start = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    const s2StartJob = Object.values(s2Start.manifest.jobs).find((j) => j.sceneId === "scene-2" && j.nodeType === "start")!;
    assert.equal(s2StartJob.workerCount, 2);

    // Owner increases scene-2 image-count from 2 -> 4 mid-run!
    const incRes = await runCliJson([
      "project-config", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--scene", "scene-2", "--image-count", "4",
    ]);
    assert.equal(incRes.exitCode, 0, JSON.stringify(incRes.json));
    const startEffect = (incRes.json.nodeEffects as Array<Record<string, unknown>>).find((e) => e.nodeType === "start");
    assert.equal(startEffect?.status, "will_top_up");
    assert.equal(startEffect?.missingCount, 2);

    // Track createJob payloads on resume: must dispatch ONLY top_up count: 2
    const payloads: CreateJobRequest[] = [];
    const trackedClient: DeskGatewayClient = {
      ...baseClient,
      getCapabilities: baseClient.getCapabilities.bind(baseClient),
      getProject: baseClient.getProject.bind(baseClient),
      getJob: baseClient.getJob.bind(baseClient),
      listJobs: baseClient.listJobs.bind(baseClient),
      listAssets: baseClient.listAssets.bind(baseClient),
      getAsset: baseClient.getAsset.bind(baseClient),
      downloadAssetContent: baseClient.downloadAssetContent.bind(baseClient),
      selectFrame: baseClient.selectFrame.bind(baseClient),
      createJob: (projectId, req, key) => {
        payloads.push(req);
        return baseClient.createJob(projectId, req, key);
      },
    };

    const topUpRes = await resumeProject({ workspaceDir, client: trackedClient, reviewCandidates: true, pollIntervalMs: 20 });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0]?.scene_id, "scene-2");
    assert.equal(payloads[0]?.node_type, "start");
    assert.equal(payloads[0]?.count, 2);
    assert.equal(payloads[0]?.top_up, true);

    // Resume again: must NOT duplicate!
    payloads.length = 0;
    await resumeProject({ workspaceDir, client: trackedClient, reviewCandidates: true, pollIntervalMs: 20 });
    assert.equal(payloads.length, 0);

    // Owner decreases scene-2 image-count from 4 -> 2: must stop sending more and report sentCount = 4
    const decRes = await runCliJson([
      "project-config", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--scene", "scene-2", "--image-count", "2",
    ]);
    assert.equal(decRes.exitCode, 0, JSON.stringify(decRes.json));
    const decStartEffect = (decRes.json.nodeEffects as Array<Record<string, unknown>>).find((e) => e.nodeType === "start");
    assert.equal(decStartEffect?.status, "already_dispatched");
    assert.equal(decStartEffect?.sentCount, 4);
    assert.equal(decStartEffect?.stoppedAdditionalDispatch, true);

    await resumeProject({ workspaceDir, client: trackedClient, reviewCandidates: true, pollIntervalMs: 20 });
    assert.equal(payloads.length, 0);
    assert.equal(topUpRes.manifest.scenes[1]?.imageCount, 4);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("video candidate review surfaces videoCandidates at >2/3 and allows early selection while running", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-video-review-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const baseClient = new MockDeskGatewayClient({ statePath, useFfmpeg: true, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Video Review",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await baseClient.createProject({ name: "Video Review", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({
      workspaceDir,
      client: baseClient,
      scenes: [
        { id: "scene-1", name: "S1", role: "hook", duration_seconds: 4, start_prompt: "S1 start", end_prompt: "S1 end", video_prompt: "S1 vid" },
      ],
    });
    await runCliJson([
      "project-config", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--image-count", "1", "--video-count", "4",
    ]);

    const s1Start = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    const startJob = s1Start.manifest.jobs[s1Start.dispatchedJobIds[0]!]!;
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", startJob.jobId, "--asset", startJob.assetIds[0]!]);

    const s1End = await dispatchAndPollSceneJobs({ workspaceDir, client: baseClient, reviewCandidates: true, pollIntervalMs: 20 });
    const endJob = s1End.manifest.jobs[s1End.dispatchedJobIds[0]!]!;
    await runCliJson(["select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--job", endJob.jobId, "--asset", endJob.assetIds[0]!]);

    // Video job has 3/4 candidates while still running
    const vidPollCounts: Record<string, number> = {};
    const videoEarlyClient: DeskGatewayClient = {
      ...baseClient,
      getCapabilities: baseClient.getCapabilities.bind(baseClient),
      getProject: baseClient.getProject.bind(baseClient),
      createJob: baseClient.createJob.bind(baseClient),
      listJobs: baseClient.listJobs.bind(baseClient),
      listAssets: baseClient.listAssets.bind(baseClient),
      getAsset: baseClient.getAsset.bind(baseClient),
      downloadAssetContent: baseClient.downloadAssetContent.bind(baseClient),
      selectFrame: baseClient.selectFrame.bind(baseClient),
      getJob: async (pId, jId) => {
        const job = await baseClient.getJob(pId, jId);
        vidPollCounts[jId] = (vidPollCounts[jId] ?? 0) + 1;
        if (job.node_type === "video" && vidPollCounts[jId] === 1 && job.asset_ids.length >= 3) {
          return { ...job, status: "running", asset_ids: job.asset_ids.slice(0, 3) };
        }
        return job;
      },
    };

    const vidRun = await dispatchAndPollSceneJobs({ workspaceDir, client: videoEarlyClient, reviewCandidates: true, pollIntervalMs: 20 });
    const vidJob = Object.values(vidRun.manifest.jobs).find((j) => j.nodeType === "video")!;
    assert.equal(vidJob.reviewCandidates, true, JSON.stringify(vidJob));
    assert.equal(vidJob.workerCount, 4, JSON.stringify(vidJob));
    assert.equal(vidJob.assetIds.length, 3, JSON.stringify(vidJob));
    assert.equal(vidJob.status, "running", JSON.stringify(vidJob));

    // Select video early while running via CLI
    const selVid = await runCliJson([
      "select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--job", vidJob.jobId, "--asset", vidJob.assetIds[1]!,
    ]);
    assert.equal(selVid.exitCode, 0, JSON.stringify(selVid.json));
    assert.equal(selVid.json.nodeType, "video");
    const finalManifest = await readManifest(workspaceDir);
    assert.equal(finalManifest.scenes[0]?.videoPath, finalManifest.assets[vidJob.assetIds[1]!]?.relativePath);
    assert.equal(finalManifest.jobs[vidJob.jobId]?.status, "succeeded");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("select-frame rejects active running job below 2/3 threshold", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-below-threshold-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({ statePath, useFfmpeg: false, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Threshold Reject",
      topic: "Lantern",
      summary: "8s",
      targetDurationSeconds: 8,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Threshold Reject", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({ workspaceDir, client });

    // Create a running job with 2/4 assets in manifest + mock state
    const { dispatchSingleNodeJob } = await import("../src/workflow/orchestrator.js");
    const { updateManifest } = await import("../src/manifest.js");
    const m0 = await readManifest(workspaceDir);
    const job = await dispatchSingleNodeJob({
      workspaceDir,
      client,
      projectId: project.id,
      manifest: m0,
      scene: m0.scenes[0]!,
      nodeType: "start",
      capabilities: await client.getCapabilities(),
      reviewCandidates: true,
    });
    const full = await client.getJob(project.id, job.id);
    const partialIds = full.asset_ids.slice(0, 2);
    const { downloadVerifyAndRegisterAsset } = await import("../src/workflow/mediaVerify.js");
    for (const aId of partialIds) {
      await downloadVerifyAndRegisterAsset({
        workspaceDir,
        client,
        projectId: project.id,
        assetId: aId,
        sceneId: "scene-1",
        jobId: job.id,
        nodeType: "start",
        candidate: true,
      });
    }
    await updateManifest(workspaceDir, (cur) => ({
      ...cur,
      jobs: {
        ...cur.jobs,
        [job.id]: { ...cur.jobs[job.id]!, status: "running", assetIds: partialIds, workerCount: 4 },
      },
    }));

    const res = await runCliJson([
      "select-frame", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
      "--job", job.id, "--asset", partialIds[0]!,
    ]);
    assert.equal(res.exitCode, 1);
    assert.equal((res.json.error as { code?: string })?.code, "early_selection_threshold_not_met");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("concurrent project-config and resume/reconcileJob preserve both config and job state without overwriting", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-concurrent-manifest-"));
  try {
    const workspaceDir = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({ statePath, useFfmpeg: false, pollsToComplete: 1 });
    await initWorkspace(workspaceDir, {
      title: "Concurrent Manifest",
      topic: "Lantern",
      summary: "16s",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Concurrent Manifest", topic: "Lantern" });
    await reconcileProjectSnapshot(workspaceDir, project);
    await planProject({ workspaceDir, client });

    const { reconcileJob } = await import("../src/manifest.js");
    const { syncSceneStatuses } = await import("../src/workflow/orchestrator.js");

    const now = new Date().toISOString();
    const fakeJob: GatewayJob = {
      id: "job_concurrent_1",
      project_id: project.id,
      scene_id: "scene-1",
      job_type: "image",
      node_type: "start",
      status: "running",
      idempotency_key: "key-1",
      asset_ids: [],
      review_candidates: true,
      worker_count: 4,
      error_code: null,
      error_message: null,
      retryable: false,
      cancel_requested: false,
      created_at: now,
      updated_at: now,
    };

    // Run project-config CLI (separate process) concurrently with in-process reconcileJob & syncSceneStatuses
    const [cfgOut] = await Promise.all([
      runCliJson([
        "project-config", "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath,
        "--from-scene", "scene-2", "--image-count", "2", "--video-count", "3",
      ]),
      reconcileJob(workspaceDir, fakeJob),
      syncSceneStatuses(workspaceDir, ["start", "end", "video"]),
    ]);
    assert.equal(cfgOut.exitCode, 0, JSON.stringify(cfgOut.json));

    const finalManifest = await readManifest(workspaceDir);
    assert.equal(finalManifest.jobs["job_concurrent_1"]?.status, "running");
    assert.equal(finalManifest.scenes[1]?.imageCount, 2);
    assert.equal(finalManifest.scenes[1]?.videoCount, 3);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
