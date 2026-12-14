import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runCli } from "../src/cli.js";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { MockDeskGatewayClient, type MockAgent } from "../src/client/mockAdapter.js";
import { GatewayError } from "../src/client/types.js";
import { initWorkspace, readManifest, reconcileProjectSnapshot, updateManifest } from "../src/manifest.js";
import type { CreateJobRequest } from "../src/types.js";
import { buildCreateJobPayload, resolveEffectiveReviewCandidates } from "../src/workflow/payloads.js";
import { planProject } from "../src/workflow/planner.js";
import { resumeProject, retryScenes } from "../src/workflow/recovery.js";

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

async function planSingleScene(
  workspaceDir: string,
  client: MockDeskGatewayClient,
  tmpDir: string,
  tag: string,
) {
  const scenesFile = path.join(tmpDir, `scenes-${tag}.json`);
  await writeFile(
    scenesFile,
    JSON.stringify({
      scenes: [
        {
          id: "scene-1",
          name: "S1",
          role: "hook",
          duration_seconds: 4,
          start_prompt: "s",
          end_prompt: "e",
          video_prompt: "v",
        },
      ],
    }),
    "utf8",
  );
  return planProject({ workspaceDir, client, scenesFile });
}

async function captureCliInProcess(args: string[]): Promise<{ exitCode: number; json: Record<string, unknown> }> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const exitCode = await runCli(args);
    return { exitCode, json: JSON.parse(chunks.join("")) as Record<string, unknown> };
  } finally {
    process.stdout.write = origWrite;
  }
}

function makeRichAgents(): MockAgent[] {
  return [
    { id: "img-1", name: "Image 1", capabilities: ["chat", "image"], live: true, freeQuota: 100, email: "img1@example.com" },
    { id: "img-2", name: "Image 2", capabilities: ["chat", "image"], live: true, freeQuota: 90, email: "img2@example.com" },
    { id: "img-3", name: "Image 3", capabilities: ["chat", "image"], live: true, freeQuota: 80, email: "img3@example.com" },
    { id: "img-4", name: "Image 4", capabilities: ["chat", "image"], live: true, freeQuota: 70, email: "img4@example.com" },
    { id: "vid-1", name: "Video 1", capabilities: ["chat", "video"], live: true, freeQuota: 100, email: "vid1@example.com" },
    { id: "vid-2", name: "Video 2", capabilities: ["chat", "video"], live: true, freeQuota: 90, email: "vid2@example.com" },
    { id: "vid-3", name: "Video 3", capabilities: ["chat", "video"], live: true, freeQuota: 80, email: "vid3@example.com" },
  ];
}

test("capabilities exposes quality_presets (question_vi, worker_summary, fast/balanced/strict) in Mock and HTTP clients", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-qp-caps-"));
  try {
    const statePath = path.join(tmp, "mock.json");
    const mockClient = new MockDeskGatewayClient({
      statePath,
      useFfmpeg: false,
      agents: makeRichAgents(),
    });
    const mockCaps = await mockClient.getCapabilities();
    assert.equal(mockCaps.quality_presets?.question_vi, "anh muốn chất lượng đầu ra thế nào?");
    assert.deepEqual(mockCaps.quality_presets?.worker_summary, {
      capable_image_count: 4,
      live_image_count: 4,
      capable_video_count: 3,
      live_video_count: 3,
    });
    assert.equal(mockCaps.quality_presets?.tiers.length, 3);
    const fastTier = mockCaps.quality_presets?.tiers.find((t) => t.tier === "fast");
    const balancedTier = mockCaps.quality_presets?.tiers.find((t) => t.tier === "balanced");
    const strictTier = mockCaps.quality_presets?.tiers.find((t) => t.tier === "strict");
    assert.deepEqual(
      { image: fastTier?.image_count, video: fastTier?.video_count, qa: fastTier?.qa_mode, review: fastTier?.review_candidates },
      { image: 4, video: 1, qa: "none", review: false },
    );
    assert.deepEqual(
      { image: balancedTier?.image_count, video: balancedTier?.video_count, qa: balancedTier?.qa_mode, review: balancedTier?.review_candidates },
      { image: 8, video: 4, qa: "careful", review: true },
    );
    assert.deepEqual(
      {
        image: strictTier?.image_count,
        video: strictTier?.video_count,
        qa: strictTier?.qa_mode,
        review: strictTier?.review_candidates,
        minScore: strictTier?.min_qa_pass_score,
        imgReach: strictTier?.image_threshold_reachable,
        vidReach: strictTier?.video_threshold_reachable,
      },
      { image: 2, video: 2, qa: "strict", review: true, minScore: 85, imgReach: true, vidReach: true },
    );

    // CLI capabilities prints the same quality_presets
    const cliCaps = await runCliJson(["capabilities", "--gateway", "mock", "--mock-state", statePath]);
    assert.equal(cliCaps.exitCode, 0);
    const parsedCaps = cliCaps.json.capabilities as typeof mockCaps;
    assert.equal(parsedCaps.quality_presets?.question_vi, "anh muốn chất lượng đầu ra thế nào?");

    // HttpDeskGatewayClient forwards quality_presets from /capabilities
    const httpClient = new HttpDeskGatewayClient({
      baseUrl: "http://127.0.0.1:9999",
      token: "sk-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            can_create_projects: true,
            supports_frame_candidate_review: true,
            supports_character_reference: true,
            quality_presets: mockCaps.quality_presets,
            media: ["image", "video"],
            muses: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const httpCaps = await httpClient.getCapabilities();
    assert.deepEqual(httpCaps.quality_presets, mockCaps.quality_presets);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("project-config applies presets without dispatching jobs before confirmation and reconciles into project.json & status --sync", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-qp-config-"));
  try {
    const ws = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({
      statePath,
      useFfmpeg: false,
      pollsToComplete: 1,
      agents: makeRichAgents(),
    });
    await initWorkspace(ws, {
      title: "Preset Sync",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Preset Sync", topic: "Lantern" });
    await reconcileProjectSnapshot(ws, project);
    await planSingleScene(ws, client, tmp, "bal");

    // Sync-only resume & status --sync must not dispatch any job
    const syncOnlyRes = await runCliJson(["resume", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--sync-only"]);
    assert.equal(syncOnlyRes.exitCode, 0);
    assert.deepEqual(syncOnlyRes.json.dispatchedJobIds, []);
    assert.equal((await client.listJobs(project.id)).items.length, 0);

    // Apply balanced preset -> 8 / 4 / careful, 0 jobs dispatched
    const balRes = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "balanced",
    ]);
    assert.equal(balRes.exitCode, 0, JSON.stringify(balRes.json));
    assert.equal(balRes.json.quality_tier, "balanced");
    assert.equal(balRes.json.qa_mode, "careful");
    assert.equal(balRes.json.image_count, 8);
    assert.equal(balRes.json.video_count, 4);
    assert.equal(balRes.json.thresholdReachable, true);
    assert.equal((await client.listJobs(project.id)).items.length, 0);

    let manifest = await readManifest(ws);
    assert.equal(manifest.productionConfig?.qualityTier, "balanced");
    assert.equal(manifest.productionConfig?.qaMode, "careful");
    assert.equal(manifest.productionConfig?.imageCount, 8);
    assert.equal(manifest.productionConfig?.videoCount, 4);

    // Apply strict preset -> ceil(4/2)=2 image, ceil(3/2)=2 video, strict
    const strictRes = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "strict",
    ]);
    assert.equal(strictRes.exitCode, 0, JSON.stringify(strictRes.json));
    assert.equal(strictRes.json.quality_tier, "strict");
    assert.equal(strictRes.json.qa_mode, "strict");
    assert.equal(strictRes.json.image_count, 2);
    assert.equal(strictRes.json.video_count, 2);
    assert.equal(strictRes.json.thresholdReachable, true);

    // status --sync reflects strict config and dispatches 0 jobs
    const statusRes = await runCliJson(["status", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--sync"]);
    assert.equal(statusRes.exitCode, 0);
    const prodCfg = statusRes.json.productionConfig as Record<string, unknown>;
    assert.equal(prodCfg.qualityTier, "strict");
    assert.equal(prodCfg.qaMode, "strict");
    assert.equal(prodCfg.imageCount, 2);
    assert.equal(prodCfg.videoCount, 2);
    assert.equal((await client.listJobs(project.id)).items.length, 0);

    // Apply fast preset -> 4 / 1 / none
    const fastRes = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "fast",
    ]);
    assert.equal(fastRes.exitCode, 0);
    assert.equal(fastRes.json.quality_tier, "fast");
    assert.equal(fastRes.json.qa_mode, "none");
    assert.equal(fastRes.json.image_count, 4);
    assert.equal(fastRes.json.video_count, 1);

    manifest = await readManifest(ws);
    assert.equal(manifest.productionConfig?.qualityTier, "fast");
    assert.equal(manifest.productionConfig?.qaMode, "none");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("preset persists across resume/retry: balanced & strict keep QA without --review-candidates; fast ignores --review-candidates while supporting 4-image select-frame & auto video", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-qp-persist-"));
  try {
    // 1. Balanced preset persists QA even when --review-candidates is omitted
    const balWs = path.join(tmp, "bal-ws");
    const balState = path.join(tmp, "bal-mock.json");
    const balClient = new MockDeskGatewayClient({
      statePath: balState,
      useFfmpeg: false,
      pollsToComplete: 1,
      agents: makeRichAgents(),
    });
    const balPosted: CreateJobRequest[] = [];
    const trackedBalClient = new Proxy(balClient, {
      get(target, prop, receiver) {
        if (prop === "createJob") {
          return (projectId: string, req: CreateJobRequest, key: string) => {
            balPosted.push(req);
            return target.createJob(projectId, req, key);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await initWorkspace(balWs, {
      title: "Balanced Flow",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const balProj = await balClient.createProject({ name: "Balanced Flow", topic: "Lantern", quality_tier: "balanced" });
    await reconcileProjectSnapshot(balWs, balProj);
    await planSingleScene(balWs, balClient, tmp, "bal-flow");

    // Resume WITHOUT --review-candidates: must still dispatch 8 start candidates with review_candidates: true!
    const balStartResume = await resumeProject({ workspaceDir: balWs, client: trackedBalClient, pollIntervalMs: 20 });
    assert.equal(balPosted.length, 1);
    assert.equal(balPosted[0]?.count, 8);
    assert.equal(balPosted[0]?.review_candidates, true);
    const balStartJob = Object.values(balStartResume.manifest.jobs)[0]!;
    assert.equal(balStartJob.assetIds.length, 8);
    assert.equal(balStartResume.manifest.scenes[0]?.startImagePath, undefined);

    // Retry video later (after approving start/end) or verify buildCreateJobPayload for strict video count=1
    const strictManifest = {
      ...balStartResume.manifest,
      productionConfig: {
        ...balStartResume.manifest.productionConfig,
        qualityTier: "strict" as const,
        qaMode: "strict" as const,
        imageCount: 1,
        videoCount: 1,
      },
    };
    const strictWithBothFrames = {
      ...strictManifest,
      scenes: [{ ...strictManifest.scenes[0]!, startImagePath: "assets/scene-1/start.png", endImagePath: "assets/scene-1/end.png" }],
      assets: {
        ...strictManifest.assets,
        "a-start": {
          assetId: "a-start",
          projectId: balProj.id,
          sceneId: "scene-1",
          jobId: "j1",
          kind: "image" as const,
          relativePath: "assets/scene-1/start.png",
          contentType: "image/png",
          sizeBytes: 10,
          sha256: "abc",
          verified: true,
          downloadedAt: null,
          uploadedAt: null,
        },
        "a-end": {
          assetId: "a-end",
          projectId: balProj.id,
          sceneId: "scene-1",
          jobId: "j2",
          kind: "image" as const,
          relativePath: "assets/scene-1/end.png",
          contentType: "image/png",
          sizeBytes: 10,
          sha256: "def",
          verified: true,
          downloadedAt: null,
          uploadedAt: null,
        },
      },
    };
    assert.equal(resolveEffectiveReviewCandidates(strictWithBothFrames, undefined), true);
    const strictVidPayload = buildCreateJobPayload(
      strictWithBothFrames,
      strictWithBothFrames.scenes[0]!,
      "video",
      await balClient.getCapabilities(),
      resolveEffectiveReviewCandidates(strictWithBothFrames, undefined),
    );
    assert.equal(strictVidPayload.review_candidates, true, "strict video must retain review_candidates even when count === 1");

    // 2. Fast preset: --review-candidates flag NEVER forces review_candidates: true; 4 images selectable, 1 video auto-completes!
    const fastWs = path.join(tmp, "fast-ws");
    const fastState = path.join(tmp, "fast-mock.json");
    const fastClient = new MockDeskGatewayClient({
      statePath: fastState,
      useFfmpeg: false,
      pollsToComplete: 1,
      agents: makeRichAgents(),
    });
    await initWorkspace(fastWs, {
      title: "Fast Flow",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const fastProj = await fastClient.createProject({ name: "Fast Flow", topic: "Lantern" });
    await reconcileProjectSnapshot(fastWs, fastProj);
    await planSingleScene(fastWs, fastClient, tmp, "fast-flow");

    const cfgFast = await runCliJson([
      "project-config", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState, "--quality-tier", "fast",
    ]);
    assert.equal(cfgFast.exitCode, 0);

    // Run resume WITH --review-candidates: must NOT set review_candidates: true on jobs, yet surfaces 4 start candidates!
    const rStart = await runCliJson([
      "resume", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState, "--review-candidates", "--poll-interval-ms", "20",
    ]);
    assert.equal(rStart.exitCode, 0, JSON.stringify(rStart.json));
    assert.equal(rStart.json.qualityTier, "fast");
    assert.equal(rStart.json.qaMode, "none");
    const frameCands1 = rStart.json.frameCandidates as Array<{ jobId: string; nodeType: string; assets: Array<{ assetId: string }> }>;
    assert.equal(frameCands1.length, 1);
    assert.equal(frameCands1[0]?.nodeType, "start");
    assert.equal(frameCands1[0]?.assets.length, 4);
    const startJobRecord = (await readManifest(fastWs)).jobs[frameCands1[0]!.jobId]!;
    assert.equal(startJobRecord.reviewCandidates, undefined);

    // Select start candidate via select-frame
    const selStart = await runCliJson([
      "select-frame", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState,
      "--job", frameCands1[0]!.jobId, "--asset", frameCands1[0]!.assets[1]!.assetId,
    ]);
    assert.equal(selStart.exitCode, 0, JSON.stringify(selStart.json));

    // Resume for end -> 4 candidates, select one
    const rEnd = await runCliJson([
      "resume", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState, "--review-candidates", "--poll-interval-ms", "20",
    ]);
    assert.equal(rEnd.exitCode, 0, JSON.stringify(rEnd.json));
    const frameCands2 = rEnd.json.frameCandidates as Array<{ jobId: string; nodeType: string; assets: Array<{ assetId: string }> }>;
    assert.equal(frameCands2.length, 1);
    assert.equal(frameCands2[0]?.nodeType, "end");
    assert.equal(frameCands2[0]?.assets.length, 4);

    const selEnd = await runCliJson([
      "select-frame", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState,
      "--job", frameCands2[0]!.jobId, "--asset", frameCands2[0]!.assets[2]!.assetId,
    ]);
    assert.equal(selEnd.exitCode, 0, JSON.stringify(selEnd.json));

    // Resume for video WITH --review-candidates: 1 video auto-completes without candidate selection -> scene ready!
    const rVid = await runCliJson([
      "resume", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState, "--review-candidates", "--poll-interval-ms", "20",
    ]);
    assert.equal(rVid.exitCode, 0, JSON.stringify(rVid.json));
    assert.deepEqual(rVid.json.videoCandidates, []);
    const scenesOut = rVid.json.scenes as Array<{ id: string; status: string; videoPath: string | null }>;
    assert.equal(scenesOut[0]?.status, "ready");
    assert.ok(scenesOut[0]?.videoPath);

    // Guard intact: single auto-selected video job cannot be passed to select-frame!
    const vidJob = Object.values((await readManifest(fastWs)).jobs).find((j) => j.nodeType === "video")!;
    assert.equal(vidJob.reviewCandidates, undefined);
    assert.equal(vidJob.assetIds.length, 1);
    const badVidSel = await runCliJson([
      "select-frame", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState,
      "--job", vidJob.jobId, "--asset", vidJob.assetIds[0]!,
    ]);
    assert.equal(badVidSel.exitCode, 1);
    assert.equal((badVidSel.json.error as { code?: string }).code, "frame_candidate_not_found");

    // Retry on fast with --review-candidates must still NOT set review_candidates: true
    const fastRetry = await runCliJson([
      "retry", "--workspace", fastWs, "--gateway", "mock", "--mock-state", fastState,
      "--scene", "scene-1", "--node", "start", "--review-candidates", "--poll-interval-ms", "20",
    ]);
    assert.equal(fastRetry.exitCode, 0, JSON.stringify(fastRetry.json));
    const retriedJob = fastRetry.json.job as { review_candidates?: boolean; asset_ids: string[] };
    assert.equal(retriedJob.review_candidates, undefined);
    assert.equal(retriedJob.asset_ids.length, 4);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("HttpDeskGatewayClient.mapRelayProject avoids treating Gateway fallback config as explicit preset lock when state lacks deskQualityTier", async () => {
  const httpClient = new HttpDeskGatewayClient({
    baseUrl: "http://127.0.0.1:9999",
    token: "sk-test",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/projects/proj-legacy")) {
        return new Response(
          JSON.stringify({
            project: {
              id: "proj-legacy",
              name: "Legacy",
              orchestrator: "desk",
              state_revision: 1,
              state: { aspectRatio: "16:9", genCountPerNode: 1, videoGenCountPerNode: 1, scenes: [] },
              config: { aspect_ratio: "16:9", image_count: 1, video_count: 1, video_duration: 8, quality_tier: "fast", qa_mode: "none" },
              created_at: "2026-12-14T00:00:00.000Z",
              updated_at: "2026-12-14T00:00:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/projects/proj-explicit")) {
        return new Response(
          JSON.stringify({
            project: {
              id: "proj-explicit",
              name: "Explicit Fast",
              orchestrator: "desk",
              state_revision: 2,
              state: {
                aspectRatio: "16:9",
                genCountPerNode: 4,
                videoGenCountPerNode: 1,
                deskQualityTier: "fast",
                deskQaMode: "none",
                scenes: [],
              },
              config: { aspect_ratio: "16:9", image_count: 4, video_count: 1, video_duration: 8, quality_tier: "fast", qa_mode: "none" },
              created_at: "2026-12-14T00:00:00.000Z",
              updated_at: "2026-12-14T00:00:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected url: ${url}`);
    },
  });

  const legacyProj = await httpClient.getProject("proj-legacy");
  assert.equal(legacyProj.production_config?.quality_tier, undefined);
  assert.equal(legacyProj.production_config?.qa_mode, undefined);

  const explicitProj = await httpClient.getProject("proj-explicit");
  assert.equal(explicitProj.production_config?.quality_tier, "fast");
  assert.equal(explicitProj.production_config?.qa_mode, "none");
});

test("invalid preset and cinema_manager conflict fail cleanly without mutating project.json or dispatching jobs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-qp-errors-"));
  try {
    const ws = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    const client = new MockDeskGatewayClient({ statePath, useFfmpeg: false });

    await initWorkspace(ws, {
      title: "Error Guard",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Error Guard", topic: "Lantern", quality_tier: "balanced" });
    await reconcileProjectSnapshot(ws, project);
    await planSingleScene(ws, client, tmp, "err");
    const beforeManifest = await readManifest(ws);

    // 1. CLI rejects invalid --quality-tier and --qa-mode before touching manifest or Gateway
    const badTier = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "ultra",
    ]);
    assert.equal(badTier.exitCode, 1);
    assert.equal((badTier.json.error as { code?: string }).code, "invalid_arguments");
    assert.deepEqual(await readManifest(ws), beforeManifest);
    assert.equal((await client.listJobs(project.id)).items.length, 0);

    const badQa = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--qa-mode", "extreme",
    ]);
    assert.equal(badQa.exitCode, 1);
    assert.equal((badQa.json.error as { code?: string }).code, "invalid_arguments");
    assert.deepEqual(await readManifest(ws), beforeManifest);

    // 2. Mock client validates 400 invalid_quality_tier & 400 invalid_qa_mode
    await assert.rejects(
      () => client.updateConfig(project.id, { quality_tier: "ultra" as "fast" }),
      (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_quality_tier",
    );
    await assert.rejects(
      () => client.updateConfig(project.id, { qa_mode: "extreme" as "none" }),
      (err: unknown) => err instanceof GatewayError && err.status === 400 && err.code === "invalid_qa_mode",
    );

    // 3. Gateway HTTP 400 invalid_quality_tier leaves project.json completely untouched!
    const errSrv = http.createServer((_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "invalid_quality_tier", message: "Bad tier", retryable: false }));
    });
    await new Promise<void>((resolve) => errSrv.listen(0, "127.0.0.1", () => resolve()));
    const port = (errSrv.address() as net.AddressInfo).port;
    const envFile = path.join(tmp, ".env");
    await writeFile(envFile, "MUSE_DESK_TOKEN=sk-test\n", { mode: 0o600 });
    try {
      const gwErr = await captureCliInProcess([
        "project-config", "--workspace", ws, "--gateway", "http", "--relay-url", `http://127.0.0.1:${port}`,
        "--env-file", envFile, "--quality-tier", "strict",
      ]);
      assert.equal(gwErr.exitCode, 1);
      assert.equal((gwErr.json.error as { code?: string }).code, "invalid_quality_tier");
      assert.deepEqual(await readManifest(ws), beforeManifest);
    } finally {
      await new Promise<void>((resolve) => errSrv.close(() => resolve()));
    }

    // 4. cinema_manager rejects project-config --quality-tier with 409 without mutating manifest or dispatching
    const cmWs = path.join(tmp, "cm-ws");
    await initWorkspace(cmWs, {
      title: "CM Guard",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const cmProject = await client.createProject({ name: "CM Guard", topic: "Lantern", orchestrator: "cinema_manager" });
    await reconcileProjectSnapshot(cmWs, cmProject);
    const beforeCm = await readManifest(cmWs);

    const cmRes = await runCliJson([
      "project-config", "--workspace", cmWs, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "strict",
    ]);
    assert.equal(cmRes.exitCode, 1);
    assert.equal((cmRes.json.error as { code?: string }).code, "cinema_manager_controls_production");
    assert.deepEqual(await readManifest(cmWs), beforeCm);
    assert.equal((await client.listJobs(cmProject.id)).items.length, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("insufficient workers for strict surfaces thresholdReachable=false/thresholdWarning in project-config and qualityWarnings in retry/resume/status", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-qp-insufficient-"));
  try {
    const ws = path.join(tmp, "ws");
    const statePath = path.join(tmp, "mock.json");
    // 4 capable image workers, only 1 live -> strict needs ceil(4/2)=2 (unreachable!)
    // 3 capable video workers, only 1 live -> strict needs ceil(3/2)=2 (unreachable!)
    const sparseAgents: MockAgent[] = [
      { id: "img-1", name: "Image 1", capabilities: ["chat", "image"], live: true, freeQuota: 100 },
      { id: "img-2", name: "Image 2", capabilities: ["chat", "image"], live: false, freeQuota: 90 },
      { id: "img-3", name: "Image 3", capabilities: ["chat", "image"], live: false, freeQuota: 80 },
      { id: "img-4", name: "Image 4", capabilities: ["chat", "image"], live: false, freeQuota: 70 },
      { id: "vid-1", name: "Video 1", capabilities: ["chat", "video"], live: true, freeQuota: 100 },
      { id: "vid-2", name: "Video 2", capabilities: ["chat", "video"], live: false, freeQuota: 90 },
      { id: "vid-3", name: "Video 3", capabilities: ["chat", "video"], live: false, freeQuota: 80 },
    ];
    const client = new MockDeskGatewayClient({
      statePath,
      useFfmpeg: false,
      pollsToComplete: 1,
      agents: sparseAgents,
    });

    const caps = await client.getCapabilities();
    const strictCaps = caps.quality_presets?.tiers.find((t) => t.tier === "strict");
    assert.equal(strictCaps?.image_min_workers, 2);
    assert.equal(strictCaps?.video_min_workers, 2);
    assert.equal(strictCaps?.image_threshold_reachable, false);
    assert.equal(strictCaps?.video_threshold_reachable, false);

    await initWorkspace(ws, {
      title: "Sparse Strict",
      topic: "Lantern",
      summary: "4s",
      targetDurationSeconds: 4,
      aspectRatio: "16:9",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    });
    const project = await client.createProject({ name: "Sparse Strict", topic: "Lantern" });
    await reconcileProjectSnapshot(ws, project);
    await planSingleScene(ws, client, tmp, "sparse");

    // project-config --quality-tier strict reports thresholdReachable: false + thresholdWarning
    const cfgStrict = await runCliJson([
      "project-config", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--quality-tier", "strict",
    ]);
    assert.equal(cfgStrict.exitCode, 0, JSON.stringify(cfgStrict.json));
    assert.equal(cfgStrict.json.thresholdReachable, false);
    assert.match(String(cfgStrict.json.thresholdWarning), /image requires >= 2 live worker/i);
    assert.match(String(cfgStrict.json.thresholdWarning), /video requires >= 2 live worker/i);

    // Running retry / resume while only 1 distinct live worker executes surfaces qualityWarnings!
    const retryWarn = await runCliJson([
      "retry", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath,
      "--scene", "scene-1", "--node", "start", "--poll-interval-ms", "20",
    ]);
    assert.equal(retryWarn.exitCode, 0, JSON.stringify(retryWarn.json));
    assert.equal(retryWarn.json.qualityTier, "strict");
    const retryWarnings = retryWarn.json.qualityWarnings as Array<{ distinctWorkerCount: number; requiredMinWorkers: number; warning: string }>;
    assert.equal(retryWarnings.length, 1);
    assert.equal(retryWarnings[0]?.distinctWorkerCount, 1);
    assert.equal(retryWarnings[0]?.requiredMinWorkers, 2);
    assert.match(retryWarnings[0]?.warning ?? "", /requires at least 2 distinct worker/i);

    const statusWarn = await runCliJson([
      "status", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--sync",
    ]);
    assert.equal(statusWarn.exitCode, 0);
    const statusWarnings = statusWarn.json.qualityWarnings as Array<{ warning: string }>;
    assert.equal(statusWarnings.length, 1);

    const resumeWarn = await runCliJson([
      "resume", "--workspace", ws, "--gateway", "mock", "--mock-state", statePath, "--sync-only",
    ]);
    assert.equal(resumeWarn.exitCode, 0);
    assert.equal((resumeWarn.json.qualityWarnings as Array<unknown>).length, 1);

    // Also verify updateManifest + retryScenes preserves quality metadata
    const m = await readManifest(ws);
    const jobEntry = Object.values(m.jobs)[0]!;
    assert.equal(jobEntry.qualityTier, "strict");
    assert.equal(jobEntry.qaMode, "strict");
    assert.equal(jobEntry.distinctWorkerCount, 1);
    assert.equal(jobEntry.requiredMinWorkers, 2);
    assert.equal(jobEntry.qualityThresholdMet, false);
    assert.ok(jobEntry.qualityWarning);

    // Quick sanity check that retryScenes runs cleanly too
    await updateManifest(ws, (cur) => ({ ...cur }));
    const programmaticRetry = await retryScenes({
      workspaceDir: ws,
      client,
      sceneIds: ["scene-1"],
      nodeType: "start",
      pollIntervalMs: 20,
    });
    assert.equal(programmaticRetry.results[0]?.job?.quality_threshold_met, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
