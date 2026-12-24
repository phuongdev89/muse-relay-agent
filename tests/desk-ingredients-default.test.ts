import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInitCommand } from "../src/commands/init.js";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";
import { readManifest, reconcileProjectSnapshot, writeManifest } from "../src/manifest.js";
import { dispatchAndPollSceneJobs, getRequiredNodes } from "../src/workflow/orchestrator.js";
import { buildCreateJobPayload, buildCreateProjectPayload } from "../src/workflow/payloads.js";
import { planProject, reviseScene } from "../src/workflow/planner.js";
import type { GatewayCapabilities, ProjectManifest } from "../src/types.js";

test("desk init defaults to ingredients and honors explicit --studio-type start_end_frames", async () => {
  const wsDefault = await mkdtemp(path.join(os.tmpdir(), "desk-ing-init-default-"));
  const wsExplicit = await mkdtemp(path.join(os.tmpdir(), "desk-ing-init-se-"));
  try {
    const resDefault = await runInitCommand([
      "--workspace",
      wsDefault,
      "--title",
      "Default Ingredients",
      "--no-remote",
    ]);
    assert.equal(resDefault.remoteCreated, false);
    const manifestDefault = await readManifest(wsDefault);
    assert.equal(manifestDefault.brief.studioType, "ingredients");

    const resExplicit = await runInitCommand([
      "--workspace",
      wsExplicit,
      "--title",
      "Explicit StartEnd",
      "--studio-type",
      "start_end_frames",
      "--no-remote",
    ]);
    assert.equal(resExplicit.remoteCreated, false);
    const manifestExplicit = await readManifest(wsExplicit);
    assert.equal(manifestExplicit.brief.studioType, "start_end_frames");
  } finally {
    await rm(wsDefault, { recursive: true, force: true });
    await rm(wsExplicit, { recursive: true, force: true });
  }
});

test("ingredients workflow never requires end node and never sends end-frame asset to video", async () => {
  const caps: GatewayCapabilities = {
    api_version: "1.0.0",
    orchestrators: ["desk"],
    image: { enabled: true, supported_aspect_ratios: ["16:9"], max_reference_assets: 4, max_file_size_mb: 50 },
    video: {
      enabled: true,
      supported_durations_seconds: [5, 8],
      max_duration_seconds: 10,
      supported_aspect_ratios: ["16:9"],
      max_reference_assets: 5,
      max_file_size_mb: 50,
      supports_start_end_frames: true,
    },
    groups_enabled: false,
    polling_interval_ms: 100,
    idempotency_ttl_seconds: 3600,
  };

  assert.deepEqual(getRequiredNodes(caps, undefined, false, "ingredients"), ["start", "video"]);
  assert.deepEqual(getRequiredNodes(caps, undefined, true, "ingredients"), ["start"]);
  assert.deepEqual(getRequiredNodes(caps, false, false, "ingredients"), ["video"]);
  assert.deepEqual(getRequiredNodes(caps, undefined, false, "start_end_frames"), ["start", "end", "video"]);

  const manifest: ProjectManifest = {
    schemaVersion: 1,
    projectId: "proj-ing",
    webUrl: "http://relay.local/studio/projects/proj-ing",
    orchestrator: "desk",
    stateRevision: 1,
    storyboardRevision: 1,
    groupId: null,
    brief: {
      title: "Ing Payload",
      topic: "Cat walks to window",
      summary: "Single start + 2 identity refs",
      targetDurationSeconds: 5,
      aspectRatio: "16:9",
      studioType: "ingredients",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    },
    scenes: [
      {
        id: "scene-1",
        index: 0,
        name: "S1",
        role: "hook",
        durationSeconds: 5,
        startPrompt: "Opening frame",
        endPrompt: "",
        videoPrompt: "Cat walks across rug and sits facing sunlit window at the end",
        referenceAssetIds: ["char-angle-1", "char-angle-2", "end-id"],
        startImagePath: "assets/scene-1/start.png",
        endImagePath: "assets/scene-1/end.png",
        status: "planned",
      },
    ],
    pendingIntents: [],
    idempotencyKeys: {},
    jobs: {},
    assets: {
      "start-id": {
        assetId: "start-id",
        projectId: "proj-ing",
        sceneId: "scene-1",
        jobId: "j-start",
        kind: "image",
        relativePath: "assets/scene-1/start.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "a",
        verified: true,
        downloadedAt: new Date().toISOString(),
        uploadedAt: null,
      },
      "end-id": {
        assetId: "end-id",
        projectId: "proj-ing",
        sceneId: "scene-1",
        jobId: "j-end",
        kind: "image",
        relativePath: "assets/scene-1/end.png",
        contentType: "image/png",
        sizeBytes: 10,
        sha256: "b",
        verified: true,
        downloadedAt: new Date().toISOString(),
        uploadedAt: null,
      },
    },
    exports: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const payload = buildCreateJobPayload(manifest, manifest.scenes[0]!, "video", caps);
  assert.equal(payload.video_mode, "ingredients");
  assert.deepEqual(payload.reference_asset_ids, ["start-id", "char-angle-1", "char-angle-2"]);
});

test("planProject in ingredients mode uses gateway video.max_reference_assets (up to 5) and renders external first/last frame warning", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "desk-ing-plan-"));
  const statePath = path.join(ws, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({ statePath, jobPollsToComplete: 1 });
    const origCaps = client.getCapabilities.bind(client);
    client.getCapabilities = async () => {
      const caps = await origCaps();
      return { ...caps, video: { ...caps.video, max_reference_assets: 5 } };
    };
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );

    const refPaths: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const p = path.join(ws, `input-${i}.png`);
      await writeFile(p, Buffer.concat([png, Buffer.from(`ref-${i}`)]));
      refPaths.push(p);
    }

    await runInitCommand([
      "--workspace",
      ws,
      "--title",
      "Ingredients Plan",
      "--topic",
      "Hero pours tea",
      "--duration",
      "8",
      "--no-remote",
      "--ref",
      refPaths[0]!,
      "--ref",
      refPaths[1]!,
      "--ref",
      refPaths[2]!,
      "--ref",
      refPaths[3]!,
    ]);
    const initManifest = await readManifest(ws);
    assert.equal(initManifest.brief.studioType, "ingredients");
    const remote = await client.createProject(buildCreateProjectPayload(initManifest.brief, "desk"));
    await reconcileProjectSnapshot(ws, remote);

    const planned = await planProject({ workspaceDir: ws, client });
    assert.equal(planned.manifest.scenes[0]!.referenceAssetIds.length, 4);
    assert.equal(planned.manifest.scenes[0]!.endPrompt, "");
    assert.match(planned.manifest.scenes[0]!.videoPrompt, /end state:/i);

    // Lower gateway cap (3) and zero cap (0) are respected in planProject
    client.getCapabilities = async () => {
      const caps = await origCaps();
      return { ...caps, video: { ...caps.video, max_reference_assets: 3 } };
    };
    const plannedCap3 = await planProject({ workspaceDir: ws, client, force: true, confirmPrompt: true });
    assert.equal(plannedCap3.manifest.scenes[0]!.referenceAssetIds.length, 3);

    client.getCapabilities = async () => {
      const caps = await origCaps();
      return { ...caps, video: { ...caps.video, max_reference_assets: 0 } };
    };
    const plannedCap0 = await planProject({ workspaceDir: ws, client, force: true, confirmPrompt: true });
    assert.equal(plannedCap0.manifest.scenes[0]!.referenceAssetIds.length, 0);

    client.getCapabilities = async () => {
      const caps = await origCaps();
      return { ...caps, video: { ...caps.video, max_reference_assets: 5 } };
    };

    const customScenesPath = path.join(ws, "custom-scenes.json");
    await writeFile(
      customScenesPath,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Exact End Match",
            role: "reward",
            duration_seconds: 8,
            start_prompt: "Opening frame of teacup on table",
            end_prompt: "",
            video_prompt: "Pour hot tea until cup is full and steam rises steadily",
            requires_external_first_last_frame: true,
            external_service_note: "Cần dịch vụ ngoài có first/last frame để khớp khung cuối chính xác",
          },
        ],
      }),
    );

    await planProject({ workspaceDir: ws, client, scenesFile: customScenesPath, force: true, confirmPrompt: true });
    const scriptMd = await readFile(path.join(ws, "storyboard/script.md"), "utf8");
    assert.match(scriptMd, /External First\/Last Frame Required/);
    assert.match(scriptMd, /dịch vụ ngoài/i);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("Desk ingredients payload allows up to 5 refs (start + 4 refs) per gateway capability and enforces lower/zero caps", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "desk-ing-cap-"));
  const statePath = path.join(ws, "mock-state.json");
  try {
    const caps: GatewayCapabilities = {
      api_version: "1.0.0",
      orchestrators: ["desk", "cinema_manager"],
      image: { enabled: true, supported_aspect_ratios: ["16:9"], max_reference_assets: 4, max_file_size_mb: 50 },
      video: {
        enabled: true,
        supported_durations_seconds: [5, 8],
        max_duration_seconds: 10,
        supported_aspect_ratios: ["16:9"],
        max_reference_assets: 5,
        max_file_size_mb: 50,
        supports_start_end_frames: true,
      },
      groups_enabled: false,
      polling_interval_ms: 100,
      idempotency_ttl_seconds: 3600,
    };

    const client = new MockDeskGatewayClient({ statePath, jobPollsToComplete: 1 });
    await runInitCommand(["--workspace", ws, "--title", "Desk Cap 3", "--topic", "Cap refs test", "--no-remote"]);
    const initManifest = await readManifest(ws);
    const remote = await client.createProject(buildCreateProjectPayload(initManifest.brief, "desk"));
    await reconcileProjectSnapshot(ws, remote);

    const uploadedIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const a = await client.uploadAsset(remote.id, {
        kind: "reference",
        filename: `char-${i}.png`,
        content_type: "image/png",
        content_base64: Buffer.from(`char-${i}`).toString("base64"),
      });
      uploadedIds.push(a.id);
    }

    // Manual custom scenes input with 4 refs
    const scenesFile = path.join(ws, "excess-scenes.json");
    await writeFile(
      scenesFile,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Manual 4 Refs",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "Opening shot",
            end_prompt: "",
            video_prompt: "Motion to final foreground stop",
            reference_asset_ids: uploadedIds.slice(0, 4),
          },
        ],
      }),
    );
    await planProject({ workspaceDir: ws, client, scenesFile, capabilities: caps });

    // Revise scene to 5 refs (provider/gateway general cap stays 5)
    const revised = await reviseScene({
      workspaceDir: ws,
      client,
      sceneId: "scene-1",
      reference_asset_ids: uploadedIds,
    });
    assert.equal(revised.manifest.scenes[0]!.referenceAssetIds.length, 5);

    // Desk payload preserves up to 5 refs when gateway advertises max_reference_assets=5
    const deskNoStart = buildCreateJobPayload(revised.manifest, revised.manifest.scenes[0]!, "video", caps);
    assert.equal(deskNoStart.video_mode, "ingredients");
    assert.deepEqual(deskNoStart.reference_asset_ids, uploadedIds.slice(0, 5));

    // Lower gateway cap (3) clamps Desk payload to 3
    const caps3 = { ...caps, video: { ...caps.video, max_reference_assets: 3 } };
    const deskCap3 = buildCreateJobPayload(revised.manifest, revised.manifest.scenes[0]!, "video", caps3);
    assert.deepEqual(deskCap3.reference_asset_ids, uploadedIds.slice(0, 3));

    // Zero gateway cap (0) clamps Desk payload to []/undefined when no start frame
    const caps0 = { ...caps, video: { ...caps.video, max_reference_assets: 0 } };
    const deskCap0 = buildCreateJobPayload(revised.manifest, revised.manifest.scenes[0]!, "video", caps0);
    assert.deepEqual(deskCap0.reference_asset_ids ?? [], []);

    // Non-desk provider payload preserves general cap 5
    const managerNoStart = buildCreateJobPayload(
      { ...revised.manifest, orchestrator: "cinema_manager" },
      revised.manifest.scenes[0]!,
      "video",
      caps,
    );
    assert.deepEqual(managerNoStart.reference_asset_ids, uploadedIds);

    // Verified start image + 4 explicit identity refs -> Desk payload emits [start, r1, r2, r3, r4] (5 total)
    const manifestWithStart: ProjectManifest = {
      ...revised.manifest,
      scenes: [
        {
          ...revised.manifest.scenes[0]!,
          referenceAssetIds: uploadedIds.slice(0, 5),
          startImagePath: "assets/scene-1/start.png",
        },
      ],
      assets: {
        ...revised.manifest.assets,
        "start-verified-id": {
          assetId: "start-verified-id",
          projectId: remote.id,
          sceneId: "scene-1",
          jobId: "job-start-1",
          kind: "image",
          relativePath: "assets/scene-1/start.png",
          contentType: "image/png",
          sizeBytes: 12,
          sha256: "abc",
          verified: true,
          downloadedAt: new Date().toISOString(),
          uploadedAt: null,
        },
      },
    };
    const deskWithStartAnd4 = buildCreateJobPayload(manifestWithStart, manifestWithStart.scenes[0]!, "video", caps);
    assert.deepEqual(deskWithStartAnd4.reference_asset_ids, ["start-verified-id", ...uploadedIds.slice(0, 4)]);
    const deskWithStartCap3 = buildCreateJobPayload(manifestWithStart, manifestWithStart.scenes[0]!, "video", caps3);
    assert.deepEqual(deskWithStartCap3.reference_asset_ids, ["start-verified-id", uploadedIds[0]!, uploadedIds[1]!]);
    assert.throws(
      () => buildCreateJobPayload(manifestWithStart, manifestWithStart.scenes[0]!, "video", caps0),
      /do not allow frame references/,
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("planProject default ingredients scenes produce distinct concrete end-state descriptions per beat", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "desk-ing-beats-"));
  const statePath = path.join(ws, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({ statePath, jobPollsToComplete: 1 });
    await runInitCommand([
      "--workspace",
      ws,
      "--title",
      "Multi Scene Ingredients",
      "--topic",
      "Craftsman carves wooden flute",
      "--duration",
      "36",
      "--no-remote",
    ]);
    const initManifest = await readManifest(ws);
    const remote = await client.createProject(buildCreateProjectPayload(initManifest.brief, "desk"));
    await reconcileProjectSnapshot(ws, remote);

    const planned = await planProject({ workspaceDir: ws, client });
    assert.ok(planned.manifest.scenes.length >= 5, "expected at least 5 scenes (hook, setup, 2x body, reward) for 36s duration");

    const prompts = planned.manifest.scenes.map((s) => s.videoPrompt);
    assert.equal(new Set(prompts).size, prompts.length, "each scene must have a distinct videoPrompt");

    for (const scene of planned.manifest.scenes) {
      assert.equal(scene.endPrompt, "");
      assert.doesNotMatch(scene.videoPrompt, /clearly defined ending pose, prop placement, and lighting state/i);
      assert.match(scene.videoPrompt, /End state/i);
      assert.match(scene.videoPrompt, /Craftsman carves wooden flute/);
    }
    assert.match(planned.manifest.scenes[0]!.videoPrompt, /three-quarter profile/i);
    assert.match(planned.manifest.scenes.at(-1)!.videoPrompt, /warm golden hero lighting/i);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("dispatchAndPollSceneJobs propagates reviseScene failure and creates zero video jobs in ingredients mode", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "desk-ing-revise-err-"));
  const statePath = path.join(ws, "mock-state.json");
  try {
    const client = new MockDeskGatewayClient({ statePath, jobPollsToComplete: 1 });
    await runInitCommand([
      "--workspace",
      ws,
      "--title",
      "Revise Sync Failure",
      "--topic",
      "Robot opens glowing box",
      "--duration",
      "5",
      "--no-remote",
    ]);
    const initManifest = await readManifest(ws);
    const remote = await client.createProject(buildCreateProjectPayload(initManifest.brief, "desk"));
    await reconcileProjectSnapshot(ws, remote);
    const planned = await planProject({ workspaceDir: ws, client });

    // Simulate start image already verified locally while scene.referenceAssetIds does not yet include start-asset-id
    const m = planned.manifest;
    const withVerifiedStart: ProjectManifest = {
      ...m,
      scenes: m.scenes.map((s, idx) =>
        idx === 0 ? { ...s, startImagePath: "assets/scene-1/start.png" } : s,
      ),
      assets: {
        ...m.assets,
        "start-asset-id": {
          assetId: "start-asset-id",
          projectId: m.projectId!,
          sceneId: "scene-1",
          jobId: "job-start-verified",
          kind: "image",
          relativePath: "assets/scene-1/start.png",
          contentType: "image/png",
          sizeBytes: 20,
          sha256: "deadbeef",
          verified: true,
          downloadedAt: new Date().toISOString(),
          uploadedAt: null,
        },
      },
    };
    await writeManifest(ws, withVerifiedStart);

    const createdNodeTypes: string[] = [];
    const origCreateJob = client.createJob.bind(client);
    client.createJob = async (projectId, body, opts) => {
      createdNodeTypes.push(body.node_type);
      return origCreateJob(projectId, body, opts);
    };
    client.reviseScene = async () => {
      throw new Error("409 revision_conflict: simulated stale revision");
    };

    await assert.rejects(
      () =>
        dispatchAndPollSceneJobs({
          workspaceDir: ws,
          client,
          pollIntervalMs: 50,
          timeoutMs: 5000,
        }),
      /revision_conflict/,
    );
    assert.deepEqual(createdNodeTypes, []);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});
