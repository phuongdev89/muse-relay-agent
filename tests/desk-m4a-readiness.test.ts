import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { CliError } from "../src/commands/context.js";
import {
  GatewayError,
  HttpDeskGatewayClient,
  createGatewayClient,
  initWorkspace,
  planProject,
  reviseScene,
} from "../src/index.js";

test("createGatewayClient throws structured missing_token CliError when http token is absent", async () => {
  await assert.rejects(
    () =>
      createGatewayClient({
        gatewayMode: "http",
        relayUrl: "http://127.0.0.1:8787",
        credentialSource: "env",
        defaultWorkspaceDir: "/tmp/desk-ws",
        mockStatePath: "/tmp/desk-mock.json",
        configPath: "/tmp/desk-config.yaml",
      }),
    (err: unknown) =>
      err instanceof CliError &&
      err.code === "missing_token" &&
      err.status === 401 &&
      err.retryable === false,
  );
});

test("HttpDeskGatewayClient parses nested Relay error objects and respects capability limits", async () => {
  const client = new HttpDeskGatewayClient({
    baseUrl: "http://relay.local",
    token: "desk-token-test",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/api/desk/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            can_create_projects: true,
            groups_enabled: false,
            orchestrators: ["desk"],
            media: ["image", "video"],
            image: {
              enabled: true,
              max_reference_assets: 2,
            },
            video: {
              enabled: true,
              supports_start_end_frames: false,
              max_duration_seconds: 6,
              supported_durations_seconds: [4, 5, 6, 8],
              max_reference_assets: 3,
            },
            muses: [
              {
                recipient: "11111111-1111-4111-8111-111111111111",
                name: "Visual Agent",
                cap_image: true,
                cap_video: true,
                online: true,
                setup_done: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          error: {
            code: "muse4ai_not_configured",
            message: "Muse4AI connection is not configured for this workspace",
            retryable: false,
            details: { provider: "muse4ai" },
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const caps = await client.getCapabilities();
  assert.equal(caps.groups_enabled, false);
  assert.deepEqual(caps.orchestrators, ["desk"]);
  assert.equal(caps.image.max_reference_assets, 2);
  assert.equal(caps.video.supports_start_end_frames, false);
  assert.equal(caps.video.max_duration_seconds, 6);
  assert.deepEqual(caps.video.supported_durations_seconds, [4, 5, 6]);
  assert.equal(caps.video.max_reference_assets, 3);

  await assert.rejects(
    () =>
      client.createProject({
        name: "Test Project",
        description: "Test",
        orchestrator: "desk",
      }),
    (err: unknown) =>
      err instanceof GatewayError &&
      err.status === 503 &&
      err.code === "muse4ai_not_configured" &&
      err.retryable === false &&
      err.details?.provider === "muse4ai",
  );
});

test("desk init and plan emit start_end_frames_unsupported warning and enforce max_duration_seconds", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-m4a-readiness-"));
  const origMockPath = path.join(tmpDir, "mock-state.json");
  const wsDir = path.join(tmpDir, "ws");

  try {
    // Configure mock state with supports_start_end_frames: false & max_duration_seconds: 6
    const capsOverrideClient = new HttpDeskGatewayClient({
      baseUrl: "http://relay.local",
      token: "desk-token-test",
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target.endsWith("/api/desk/v1/capabilities")) {
          return new Response(
            JSON.stringify({
              can_create_projects: true,
              groups_enabled: false,
              media: ["image", "video"],
              video: {
                enabled: true,
                supports_start_end_frames: false,
                max_duration_seconds: 6,
                supported_durations_seconds: [4, 5, 6],
                max_reference_assets: 3,
              },
              muses: [
                {
                  recipient: "11111111-1111-4111-8111-111111111111",
                  name: "Visual Agent",
                  cap_image: true,
                  cap_video: true,
                  online: true,
                  setup_done: true,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (target.endsWith("/api/desk/v1/projects") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              project: {
                id: "proj-1",
                name: "Frames Warn",
                state_revision: 1,
                orchestrator: "desk",
                tool_id: "cinemaflow",
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (target.endsWith("/api/desk/v1/projects/proj-1/storyboard") && init?.method === "PUT") {
          return new Response(
            JSON.stringify({
              project: {
                id: "proj-1",
                name: "Frames Warn",
                state_revision: 2,
                orchestrator: "desk",
                tool_id: "cinemaflow",
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                state: {
                  storyboard: {
                    topic: "Test topic",
                    totalDurationSeconds: 6,
                    scenes: [
                      {
                        id: "scene-1",
                        name: "Scene 1",
                        role: "hook",
                        durationSeconds: 6,
                        startPrompt: "Start",
                        videoPrompt: "Video",
                        referenceAssetIds: [],
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      },
    });

    await initWorkspace(
      wsDir,
      {
        title: "Frames Warn",
        topic: "Test topic",
        summary: "Test summary",
        targetDurationSeconds: 6,
        aspectRatio: "16:9",
        studioType: "start_end_frames",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      },
      { orchestrator: "desk" },
    );
    // Attach remote projectId for planProject test
    const projJsonPath = path.join(wsDir, "project.json");
    const manifestRaw = JSON.parse(await (await import("node:fs/promises")).readFile(projJsonPath, "utf8")) as Record<string, unknown>;
    manifestRaw.projectId = "proj-1";
    manifestRaw.stateRevision = 1;
    await writeFile(projJsonPath, JSON.stringify(manifestRaw, null, 2));

    const planned = await planProject({
      workspaceDir: wsDir,
      client: capsOverrideClient,
    });
    assert.ok(planned.warnings && planned.warnings.length > 0);
    assert.equal(planned.warnings[0]?.code, "start_end_frames_unsupported");

    // Verify scenes-file exceeding max_duration_seconds is rejected
    const badScenesPath = path.join(tmpDir, "bad-scenes.json");
    await writeFile(
      badScenesPath,
      JSON.stringify({
        scenes: [
          {
            id: "scene-1",
            name: "Too long",
            role: "hook",
            duration_seconds: 8,
            start_prompt: "Start",
            video_prompt: "Video",
          },
        ],
      }),
    );

    await assert.rejects(
      () =>
        planProject({
          workspaceDir: wsDir,
          client: capsOverrideClient,
          scenesFile: badScenesPath,
          force: true,
        }),
      /max_duration_seconds=6s|not supported by Relay capabilities/,
    );

    // Verify reviseScene rejects duration exceeding max_duration_seconds
    await assert.rejects(
      () =>
        reviseScene({
          workspaceDir: wsDir,
          client: capsOverrideClient,
          sceneId: "scene-1",
          duration_seconds: 8,
        }),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === "invalid_arguments" &&
        /max_duration_seconds=6s/.test(err.message),
    );

    // Also check CLI missing_token error output via runCli
    const origOut = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    const prevToken = process.env.MUSE_DESK_TOKEN;
    delete process.env.MUSE_DESK_TOKEN;
    try {
      const code = await runCli([
        "capabilities",
        "--gateway",
        "http",
        "--relay-url",
        "http://127.0.0.1:8787",
        "--config",
        origMockPath,
        "--compact",
      ]);
      assert.equal(code, 1);
      const parsed = JSON.parse(captured.trim()) as { ok: boolean; error: { code: string } };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, "missing_token");
    } finally {
      if (prevToken !== undefined) process.env.MUSE_DESK_TOKEN = prevToken;
      process.stdout.write = origOut;
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Frames capability matrix: warns on reference-only vs missing frame references", async () => {
  const { getRequiredNodes } = await import("../src/workflow/orchestrator.js");
  const { buildVideoCapabilityWarnings, buildCreateJobPayload } = await import(
    "../src/workflow/payloads.js"
  );

  const refOnlyCaps = {
    api_version: "1.0.0",
    orchestrators: ["desk" as const],
    image: { enabled: true, supported_aspect_ratios: ["16:9"], max_reference_assets: 50, max_file_size_mb: 20 },
    video: {
      enabled: true,
      supported_durations_seconds: [4, 6, 8, 10],
      max_duration_seconds: 10,
      supported_aspect_ratios: ["16:9"],
      max_reference_assets: 5,
      max_file_size_mb: 20,
      supports_start_end_frames: false,
      supports_frame_references: true,
      supports_text: true,
    },
    groups_enabled: true,
    polling_interval_ms: 500,
    idempotency_ttl_seconds: 86400,
  };

  assert.deepEqual(
    getRequiredNodes(refOnlyCaps, undefined, false, "start_end_frames"),
    ["start", "end", "video"],
  );
  const refWarnings = buildVideoCapabilityWarnings(refOnlyCaps, {
    studioType: "start_end_frames",
  });
  assert.equal(refWarnings.some((w) => w.code === "start_end_frames_unsupported"), true);
  assert.equal(refWarnings.some((w) => w.code === "frame_references_unsupported"), false);

  const noRefCaps = {
    ...refOnlyCaps,
    video: {
      ...refOnlyCaps.video,
      max_reference_assets: 0,
      supports_frame_references: false,
    },
  };
  assert.deepEqual(
    getRequiredNodes(noRefCaps, undefined, false, "start_end_frames"),
    ["video"],
  );
  const noRefWarnings = buildVideoCapabilityWarnings(noRefCaps, {
    studioType: "start_end_frames",
  });
  assert.equal(noRefWarnings.some((w) => w.code === "frame_references_unsupported"), true);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-m4a-frames-matrix-"));
  try {
    const wsDir = path.join(tmpDir, "ws");
    const manifest = await initWorkspace(
      wsDir,
      {
        title: "No Ref Frames",
        topic: "Test",
        summary: "Test",
        targetDurationSeconds: 6,
        aspectRatio: "16:9",
        studioType: "start_end_frames",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      },
      { orchestrator: "desk" },
    );
    const scene = {
      id: "scene-1",
      name: "Scene 1",
      role: "hook" as const,
      durationSeconds: 6,
      startPrompt: "Start",
      endPrompt: "End",
      videoPrompt: "Video",
      referenceAssetIds: [],
      status: "planned" as const,
    };
    const payload = buildCreateJobPayload(manifest, scene, "video", noRefCaps);
    assert.equal(payload.video_mode, "frames");
    assert.equal(payload.reference_asset_ids, undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
