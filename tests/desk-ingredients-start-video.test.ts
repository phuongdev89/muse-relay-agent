import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import { runAttachAssetCommand } from "../src/commands/attachAsset.js";
import { runInitCommand } from "../src/commands/init.js";
import { runSelectFrameCommand } from "../src/commands/selectFrame.js";
import { readManifest, reconcileProjectSnapshot } from "../src/manifest.js";
import type { CreateJobRequest, GatewayCapabilities, GatewayJob } from "../src/types.js";
import { dispatchAndPollSceneJobs, getRequiredNodes } from "../src/workflow/orchestrator.js";
import { buildCreateJobPayload, buildCreateProjectPayload } from "../src/workflow/payloads.js";
import { planProject } from "../src/workflow/planner.js";
import { resumeProject, retryScenes } from "../src/workflow/recovery.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function makeIngredientsCaps(overrides?: Partial<GatewayCapabilities["video"]> & { imageEnabled?: boolean; supportsReview?: boolean }): GatewayCapabilities {
  return {
    api_version: "1.0.0",
    orchestrators: ["desk"],
    image: {
      enabled: overrides?.imageEnabled ?? true,
      supported_aspect_ratios: ["16:9"],
      max_reference_assets: 4,
      max_file_size_mb: 50,
    },
    video: {
      enabled: true,
      supported_durations_seconds: [5, 8],
      max_duration_seconds: 10,
      supported_aspect_ratios: ["16:9"],
      max_reference_assets: overrides?.max_reference_assets ?? 5,
      max_file_size_mb: 50,
      supports_start_end_frames: overrides?.supports_start_end_frames ?? false,
      supports_frame_references: overrides?.supports_frame_references ?? true,
    },
    supports_frame_candidate_review: overrides?.supportsReview ?? true,
    groups_enabled: false,
    polling_interval_ms: 50,
    idempotency_ttl_seconds: 3600,
  };
}

async function setupTwoSceneIngredientsWorkspace(
  prefix: string,
  caps: GatewayCapabilities,
  options?: { refCount?: number; qaMode?: "none" | "careful" | "strict" },
) {
  const ws = await mkdtemp(path.join(os.tmpdir(), prefix));
  const statePath = path.join(ws, "mock-state.json");
  const client = new MockDeskGatewayClient({ statePath, jobPollsToComplete: 1, useFfmpeg: true });
  client.getCapabilities = async () => caps;

  const refCount = options?.refCount ?? 2;
  const refArgs: string[] = [];
  for (let i = 1; i <= refCount; i += 1) {
    const refPath = path.join(ws, `ref-${i}.png`);
    await writeFile(refPath, Buffer.concat([PNG_1X1, Buffer.from(`ref-${i}`)]));
    refArgs.push("--ref", refPath);
  }

  await runInitCommand([
    "--workspace",
    ws,
    "--title",
    "Ingredients Start Video",
    "--topic",
    "Cat walks by lantern",
    "--duration",
    "10",
    "--no-remote",
    ...refArgs,
  ]);
  const initManifest = await readManifest(ws);
  const remote = await client.createProject(
    buildCreateProjectPayload(
      initManifest.brief,
      "desk",
      options?.qaMode ? { qaMode: options.qaMode } : undefined,
    ),
  );
  await reconcileProjectSnapshot(ws, remote);

  const scenesFile = path.join(ws, "two-scenes.json");
  await writeFile(
    scenesFile,
    JSON.stringify({
      scenes: [
        {
          id: "scene-1",
          name: "Scene 1",
          role: "hook",
          duration_seconds: 5,
          start_prompt: "Scene 1 opening anchor frame",
          end_prompt: "",
          video_prompt: "Scene 1 motion to lantern",
        },
        {
          id: "scene-2",
          name: "Scene 2",
          role: "reward",
          duration_seconds: 5,
          start_prompt: "Scene 2 opening anchor frame",
          end_prompt: "",
          video_prompt: "Scene 2 motion away from lantern",
        },
      ],
    }),
  );

  await planProject({ workspaceDir: ws, client, scenesFile, capabilities: caps });
  return { ws, client, projectId: remote.id };
}

test("Ingredients pipelined start -> video dispatches scene-1 video while scene-2 start is still running", async () => {
  const caps = makeIngredientsCaps();
  assert.deepEqual(getRequiredNodes(caps, undefined, false, "ingredients"), ["start", "video"]);

  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-pipe-", caps, {
    qaMode: "none",
  });
  try {
    const createdJobs: CreateJobRequest[] = [];
    let scene2StartJobId: string | null = null;
    let scene2StartSnapshot: GatewayJob | null = null;
    let scene1VideoDispatchedWhileScene2StartRunning = false;
    let releaseScene2Start = false;

    const origCreateJob = client.createJob.bind(client);
    const origGetJob = client.getJob.bind(client);

    client.createJob = async (projectId, body, idempotencyKey) => {
      createdJobs.push(body);
      if (body.scene_id === "scene-1" && body.node_type === "video" && scene2StartJobId && !releaseScene2Start) {
        scene1VideoDispatchedWhileScene2StartRunning = true;
        releaseScene2Start = true;
      }
      const created = await origCreateJob(projectId, body, idempotencyKey);
      if (body.scene_id === "scene-2" && body.node_type === "start") {
        scene2StartJobId = created.id;
        scene2StartSnapshot = created;
      }
      return created;
    };

    client.getJob = async (projectId, jobId) => {
      if (jobId === scene2StartJobId && !releaseScene2Start && scene2StartSnapshot) {
        return { ...scene2StartSnapshot, status: "running", updated_at: new Date().toISOString() };
      }
      return origGetJob(projectId, jobId);
    };

    const res = await dispatchAndPollSceneJobs({
      workspaceDir: ws,
      client,
      capabilities: caps,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });

    assert.equal(res.timedOut, false);
    assert.equal(res.failedJobs.length, 0);
    assert.equal(scene1VideoDispatchedWhileScene2StartRunning, true);

    const nodeSequence = createdJobs.map((j) => `${j.scene_id}:${j.node_type}`);
    assert.equal(nodeSequence.filter((n) => n.endsWith(":end")).length, 0);
    assert.equal(nodeSequence.filter((n) => n.endsWith(":start")).length, 2);
    assert.equal(nodeSequence.filter((n) => n.endsWith(":video")).length, 2);

    const scene1StartJob = Object.values(res.manifest.jobs).find(
      (j) => j.sceneId === "scene-1" && j.nodeType === "start",
    )!;
    const scene1VideoPayload = createdJobs.find(
      (j) => j.scene_id === "scene-1" && j.node_type === "video",
    )!;
    assert.equal(scene1VideoPayload.video_mode, "ingredients");
    assert.equal(scene1VideoPayload.reference_asset_ids?.[0], scene1StartJob.assetIds[0]);

    // Repeated resume does not create duplicate jobs
    const repeated = await resumeProject({
      workspaceDir: ws,
      client,
      pollIntervalMs: 50,
      timeoutMs: 5000,
      quiet: true,
    });
    assert.equal(repeated.dispatchedJobIds.length, 0);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients supports --review-candidates + desk select-frame to unlock video", async () => {
  const caps = makeIngredientsCaps();
  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-review-", caps, {
    qaMode: "careful",
  });
  const origEnv = {
    url: process.env.MUSE_DESK_RELAY_URL,
    token: process.env.MUSE_DESK_TOKEN,
  };
  try {
    const firstPause = await resumeProject({
      workspaceDir: ws,
      client,
      reviewCandidates: true,
      noEarlyReview: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });

    // Only scene-1/start should be dispatched and paused for candidate review
    const jobsAfterPause = Object.values(firstPause.manifest.jobs);
    assert.equal(jobsAfterPause.length, 1);
    assert.equal(jobsAfterPause[0]!.sceneId, "scene-1");
    assert.equal(jobsAfterPause[0]!.nodeType, "start");
    assert.equal(jobsAfterPause[0]!.reviewCandidates, true);
    assert.ok(jobsAfterPause[0]!.assetIds.length >= 2);

    // Approve scene-1/start via desk select-frame (mock gateway with same statePath)
    const startJob = jobsAfterPause[0]!;
    const chosenAssetId = startJob.assetIds[0]!;
    const mockStatePath = path.join(ws, "mock-state.json");
    const selectRes = await runSelectFrameCommand([
      "--workspace",
      ws,
      "--job",
      startJob.jobId,
      "--asset",
      chosenAssetId,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
    ]);
    assert.equal(selectRes.sceneId, "scene-1");
    assert.equal(selectRes.nodeType, "start");

    const mAfterSelect = await readManifest(ws);
    assert.ok(mAfterSelect.scenes[0]!.startImagePath);

    // Next resume unlocks scene-1/video in parallel with scene-2/start
    const secondResume = await resumeProject({
      workspaceDir: ws,
      client,
      reviewCandidates: true,
      noEarlyReview: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    const dispatchedSceneNodes = secondResume.dispatchedJobIds.map((id) => {
      const j = secondResume.manifest.jobs[id]!;
      return `${j.sceneId}:${j.nodeType}`;
    });
    assert.ok(dispatchedSceneNodes.includes("scene-1:video"));
    assert.ok(dispatchedSceneNodes.includes("scene-2:start"));
  } finally {
    process.env.MUSE_DESK_RELAY_URL = origEnv.url;
    process.env.MUSE_DESK_TOKEN = origEnv.token;
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients pre-attached start image skips start job and dispatches video directly", async () => {
  const caps = makeIngredientsCaps();
  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-attached-", caps, {
    qaMode: "none",
  });
  try {
    const startFile = path.join(ws, "attached-start.png");
    await writeFile(startFile, Buffer.concat([PNG_1X1, Buffer.from("attached-start")]));

    // Attach start image to scene-1 using desk attach-asset --node start
    const mockStatePath = path.join(ws, "mock-state.json");
    const attachRes = await runAttachAssetCommand([
      "--workspace",
      ws,
      "--scene",
      "scene-1",
      "--node",
      "start",
      "--file",
      startFile,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
    ]);
    const attachedAssetId = String(attachRes.assetId);

    const createdJobs: CreateJobRequest[] = [];
    const origCreateJob = client.createJob.bind(client);
    client.createJob = async (projectId, body, idempotencyKey) => {
      createdJobs.push(body);
      return origCreateJob(projectId, body, idempotencyKey);
    };

    const res = await dispatchAndPollSceneJobs({
      workspaceDir: ws,
      client,
      capabilities: caps,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    assert.equal(res.failedJobs.length, 0);

    // scene-1 must NOT dispatch a start job; scene-2 MUST dispatch start + video
    const scene1Jobs = createdJobs.filter((j) => j.scene_id === "scene-1");
    assert.deepEqual(scene1Jobs.map((j) => j.node_type), ["video"]);
    assert.equal(scene1Jobs[0]!.reference_asset_ids?.[0], attachedAssetId);

    const scene2Jobs = createdJobs.filter((j) => j.scene_id === "scene-2");
    assert.deepEqual(scene2Jobs.map((j) => j.node_type), ["start", "video"]);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients --keyframes-only generates start for all scenes without video", async () => {
  const caps = makeIngredientsCaps();
  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-kfonly-", caps, {
    qaMode: "none",
  });
  try {
    const createdJobs: CreateJobRequest[] = [];
    const origCreateJob = client.createJob.bind(client);
    client.createJob = async (projectId, body, idempotencyKey) => {
      createdJobs.push(body);
      return origCreateJob(projectId, body, idempotencyKey);
    };

    const res = await resumeProject({
      workspaceDir: ws,
      client,
      keyframesOnly: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    assert.equal(res.failedJobs.length, 0);
    assert.deepEqual(
      createdJobs.map((j) => `${j.scene_id}:${j.node_type}`).sort(),
      ["scene-1:start", "scene-2:start"],
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients refs deduplication, max_reference_assets cap, and error when start cannot be attached", async () => {
  const capsMax2 = makeIngredientsCaps({ max_reference_assets: 2 });
  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-refs-", capsMax2, {
    refCount: 3,
    qaMode: "none",
  });
  try {
    const m = await readManifest(ws);
    const { registerVerifiedAsset, updateManifest } = await import("../src/manifest.js");
    const startPath = "assets/scenes/scene-1/start.png";
    const absStart = path.join(ws, startPath);
    await import("node:fs/promises").then((fs) => fs.mkdir(path.dirname(absStart), { recursive: true }));
    await writeFile(absStart, PNG_1X1);
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(PNG_1X1).digest("hex");

    await registerVerifiedAsset(ws, {
      assetId: "start-anchor-1",
      projectId: m.projectId!,
      sceneId: "scene-1",
      jobId: "j-s1",
      kind: "image",
      nodeType: "start",
      relativePath: startPath,
      contentType: "image/png",
      expectedSha256: sha,
      uploadedAt: null,
    });
    const r0 = m.scenes[0]!.referenceAssetIds[0]!;
    const r1 = m.scenes[0]!.referenceAssetIds[1]!;
    await updateManifest(ws, (cur) => ({
      ...cur,
      scenes: cur.scenes.map((s) =>
        s.id === "scene-1"
          ? {
              ...s,
              startImagePath: startPath,
              // Duplicate start-anchor-1 and r0 in scene refs
              referenceAssetIds: [r0, "start-anchor-1", r0, r1],
            }
          : s,
      ),
    }));

    const updated = await readManifest(ws);
    const payload = buildCreateJobPayload(updated, updated.scenes[0]!, "video", capsMax2);
    assert.equal(payload.video_mode, "ingredients");
    // Prioritizes start-anchor-1, deduplicates r0, and respects max_reference_assets=2
    assert.deepEqual(payload.reference_asset_ids, ["start-anchor-1", r0]);

    // When supports_frame_references=false, attaching start to video throws a clear error
    const noRefCaps = makeIngredientsCaps({ supports_frame_references: false, max_reference_assets: 0 });
    assert.throws(
      () => buildCreateJobPayload(updated, updated.scenes[0]!, "video", noRefCaps),
      /do not allow frame references/i,
    );

    // When image.enabled=false and no start image attached, orchestrator throws clearly before video
    const noImgCaps = makeIngredientsCaps({ imageEnabled: false, supports_frame_references: true });
    const noImgSetup = await setupTwoSceneIngredientsWorkspace("desk-ing-noimg-", noImgCaps, {
      qaMode: "none",
    });
    try {
      await assert.rejects(
        () =>
          dispatchAndPollSceneJobs({
            workspaceDir: noImgSetup.ws,
            client: noImgSetup.client,
            capabilities: noImgCaps,
            pollIntervalMs: 50,
            timeoutMs: 5000,
            quiet: true,
          }),
        /image\.enabled=false/i,
      );
    } finally {
      await rm(noImgSetup.ws, { recursive: true, force: true });
    }
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients text-to-video (--no-keyframes) and Start-End Frames preserve existing behavior", async () => {
  const ingCaps = makeIngredientsCaps();
  assert.deepEqual(getRequiredNodes(ingCaps, false, false, "ingredients"), ["video"]);

  const t2vCaps = makeIngredientsCaps({ imageEnabled: false, supports_frame_references: false });
  assert.deepEqual(getRequiredNodes(t2vCaps, undefined, false, "ingredients"), ["video"]);

  const seCaps = makeIngredientsCaps({ supports_start_end_frames: true, supports_frame_references: true });
  assert.deepEqual(getRequiredNodes(seCaps, undefined, false, "start_end_frames"), ["start", "end", "video"]);

  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-t2v-", ingCaps, {
    qaMode: "none",
  });
  try {
    const createdJobs: CreateJobRequest[] = [];
    const origCreateJob = client.createJob.bind(client);
    client.createJob = async (projectId, body, idempotencyKey) => {
      createdJobs.push(body);
      return origCreateJob(projectId, body, idempotencyKey);
    };

    const res = await dispatchAndPollSceneJobs({
      workspaceDir: ws,
      client,
      capabilities: ingCaps,
      keyframes: false,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    assert.equal(res.failedJobs.length, 0);
    assert.deepEqual(
      createdJobs.map((j) => `${j.scene_id}:${j.node_type}`).sort(),
      ["scene-1:video", "scene-2:video"],
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Ingredients select-frame A -> dispatch video -> select-frame B -> resume replaces A with B and keeps original refs within limit", async () => {
  const caps = makeIngredientsCaps({ max_reference_assets: 5 });
  const { ws, client } = await setupTwoSceneIngredientsWorkspace("desk-ing-replace-ab-", caps, {
    refCount: 2,
    qaMode: "careful",
  });
  try {
    const initialManifest = await readManifest(ws);
    const origRefs = [...initialManifest.scenes[0]!.referenceAssetIds];
    assert.equal(origRefs.length, 2);

    // 1. Pause on scene-1/start candidate review
    const firstPause = await resumeProject({
      workspaceDir: ws,
      client,
      reviewCandidates: true,
      noEarlyReview: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    const startJob = Object.values(firstPause.manifest.jobs).find(
      (j) => j.sceneId === "scene-1" && j.nodeType === "start",
    )!;
    assert.ok(startJob.assetIds.length >= 2);
    const assetA = startJob.assetIds[0]!;

    const mockStatePath = path.join(ws, "mock-state.json");

    // 2. Select A
    await runSelectFrameCommand([
      "--workspace",
      ws,
      "--job",
      startJob.jobId,
      "--asset",
      assetA,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
    ]);

    // 3. Dispatch video for scene-1 using A (and scene-2/start in parallel, pausing on scene-2/start)
    const videoPayloads: CreateJobRequest[] = [];
    const origCreateJob = client.createJob.bind(client);
    client.createJob = async (projectId, body, idempotencyKey) => {
      if (body.scene_id === "scene-1" && body.node_type === "video") {
        videoPayloads.push(body);
      }
      return origCreateJob(projectId, body, idempotencyKey);
    };

    await resumeProject({
      workspaceDir: ws,
      client,
      reviewCandidates: true,
      noEarlyReview: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    assert.equal(videoPayloads.length, 1);
    assert.deepEqual(videoPayloads[0]!.reference_asset_ids, [assetA, ...origRefs]);

    // 4. Retry scene-1/start in a new round, select B -> resets video and removes A from referenceAssetIds
    const retryStartRes = await retryScenes({
      workspaceDir: ws,
      client,
      sceneIds: ["scene-1"],
      nodeType: "start",
      reviewCandidates: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
    });
    const newStartJob = retryStartRes.results[0]!.job!;
    const assetB = newStartJob.asset_ids[0]!;
    assert.notEqual(assetA, assetB);

    const selectBRes = await runSelectFrameCommand([
      "--workspace",
      ws,
      "--job",
      newStartJob.id,
      "--asset",
      assetB,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
    ]);
    assert.equal(selectBRes.replaced, true);
    assert.deepEqual(selectBRes.resetNodes, ["video"]);

    const afterSelectB = await readManifest(ws);
    const scene1AfterB = afterSelectB.scenes.find((s) => s.id === "scene-1")!;
    assert.equal(scene1AfterB.videoPath, undefined);
    assert.equal(scene1AfterB.referenceAssetIds.includes(assetA), false);

    // 5. Resume again -> dispatches new video for scene-1 prioritizing B, excluding A, and keeping origRefs
    await resumeProject({
      workspaceDir: ws,
      client,
      reviewCandidates: true,
      noEarlyReview: true,
      pollIntervalMs: 50,
      timeoutMs: 10_000,
      quiet: true,
    });
    assert.equal(videoPayloads.length, 2);
    const secondPayload = videoPayloads[1]!;
    assert.equal(secondPayload.reference_asset_ids?.[0], assetB);
    assert.equal(secondPayload.reference_asset_ids?.includes(assetA), false);
    assert.deepEqual(secondPayload.reference_asset_ids, [assetB, ...origRefs]);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});
