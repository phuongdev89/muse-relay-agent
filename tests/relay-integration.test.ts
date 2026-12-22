import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  GatewayError,
  HttpDeskGatewayClient,
  buildCreateJobPayload,
  buildCreateProjectPayload,
  createIdempotencyKey,
  exportProject,
  initWorkspace,
  planProject,
  readManifest,
  reconcileProjectSnapshot,
  recordIntent,
  resumeProject,
  retryScene,
  runFfprobe,
  synthesizeMockMp4,
  synthesizeMockPng,
  updateIntentStatus,
  verifyMediaFile,
} from "../src/index.js";
import { runCharacterReferenceCommand } from "../src/commands/characterReference.js";
import { runReviseCommand } from "../src/commands/plan.js";
import { getRequiredNodes } from "../src/workflow/orchestrator.js";
import { syncProjectSnapshot } from "../src/workflow/recovery.js";
import type { GroupMessageCursor } from "../src/types.js";

const RELAY_ROOT = path.resolve(import.meta.dirname, "../../muse-relay");
const RELAY_SERVER_ENTRY = path.join(RELAY_ROOT, "server/dist/index.js");

interface FakeSubmission {
  kind: "image" | "video" | "chat";
  account: string;
  prompt: string;
  reference_ids?: string[];
}

interface FakeUpstreamJob extends FakeSubmission {
  id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  bytes?: Buffer;
  sha256?: string;
}

async function allocateFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

async function rawRelayJson<T>(
  baseUrl: string,
  method: string,
  route: string,
  options: { token?: string; expectedStatus?: number; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  const expected = options.expectedStatus ?? 200;
  assert.equal(res.status, expected, `${method} ${route} returned ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

test(
  "Live Relay HTTP integration (Muse4AI): capabilities, project, storyboard 409, idempotent job replay & conflict, server restart, retry, groups pagination, and FFmpeg export round-trip",
  { timeout: 120_000 },
  async (t) => {
    if (!existsSync(RELAY_SERVER_ENTRY)) {
      t.skip(`Built Relay server not found at ${RELAY_SERVER_ENTRY}`);
      return;
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "desk-relay-m4a-e2e-"));
    const dbPath = path.join(tempDir, "relay.db");
    const ws = path.join(tempDir, "workspace");
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const providerKey = randomUUID();

    const accounts = [
      { id: randomUUID(), alias: "studio-a@example.test", used: 10 },
      { id: randomUUID(), alias: "studio-b@example.test", used: 20 },
      { id: randomUUID(), alias: "studio-c@example.test", used: 30 },
      { id: randomUUID(), alias: "studio-d@example.test", used: 40 },
    ];

    const submissions: FakeUpstreamJob[] = [];
    const accepted = new Map<string, { input: FakeSubmission; job: FakeUpstreamJob }>();
    const referenceUploads: Array<{ id: string; bytes: Buffer }> = [];
    let holdNextImage = false;
    let holdNextVideo = false;
    let failVideoRemaining = 0;
    let seq = 0;
    const colors = ["#0f766e", "#1d4ed8", "#b45309", "#6d28d9", "#be123c", "#15803d"];

    const fakeMuse4ai: Server = createServer(async (req, res) => {
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${providerKey}`) {
        json(401, { code: "invalid_api_key" });
        return;
      }

      const publicJob = (job: FakeUpstreamJob) => ({
        id: job.id,
        kind: job.kind,
        account: job.account,
        status: job.status,
        ...(job.status === "failed"
          ? { error: { code: "PROVIDER_ERROR", message: "Synthetic provider failure" } }
          : {}),
        ...(job.kind === "chat"
          ? { result: { text: `StudioAgent confirmed: ${job.prompt.slice(0, 60)}` }, conversation_id: `chat-${job.account}` }
          : {}),
        outputs:
          job.status === "succeeded" && job.kind !== "chat" && job.bytes
            ? [
                {
                  asset_id: job.id,
                  available: true,
                  filename: job.kind === "image" ? "frame.png" : "clip.mp4",
                  mime: job.kind === "image" ? "image/png" : "video/mp4",
                  bytes: job.bytes.length,
                },
              ]
            : [],
      });

      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/v1/status") {
        json(200, {
          service: "muse4ai",
          version: "4.0.0",
          key: { scope: "staff" },
          capabilities: {
            image_from_text: true,
            image_edit: true,
            video_from_text: true,
            video_from_image: true,
            chat: true,
          },
          accounts: {
            items: accounts.map(({ alias, used }) => ({
              alias,
              group: "ready",
              quota: { weekly_used_percent: used, stale: false, tier: "ok" },
            })),
          },
        });
        return;
      }
      if (pathname === "/v1/accounts") {
        json(200, {
          accounts: accounts.map(({ id, alias }) => ({
            id,
            alias,
            group: "ready",
            media_rotation: true,
            available: true,
            max_concurrent: 2,
          })),
        });
        return;
      }
      if (pathname === "/v1/references" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const refId = `fake-ref-${referenceUploads.length + 1}`;
        referenceUploads.push({ id: refId, bytes: Buffer.concat(chunks) });
        json(201, { reference_id: refId });
        return;
      }
      if (pathname === "/v1/jobs" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FakeSubmission;
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || key.length === 0) {
          json(400, { code: "invalid_request" });
          return;
        }
        const prev = accepted.get(key);
        if (prev) {
          if (JSON.stringify(input) !== JSON.stringify(prev.input)) {
            json(422, { code: "idempotency_conflict" });
            return;
          }
          json(202, { jobs: [publicJob(prev.job)] });
          return;
        }

        seq += 1;
        const color = colors[(seq - 1) % colors.length]!;
        let status: FakeUpstreamJob["status"] = "succeeded";
        if (input.kind === "image" && holdNextImage) {
          holdNextImage = false;
          status = "running";
        } else if (input.kind === "video" && holdNextVideo) {
          holdNextVideo = false;
          status = "running";
        } else if (input.kind === "video" && failVideoRemaining > 0) {
          failVideoRemaining -= 1;
          status = "failed";
        }

        let bytes: Buffer | undefined;
        let sha256: string | undefined;
        if (input.kind === "image") {
          bytes = await synthesizeMockPng({ width: 320, height: 180, color, useFfmpeg: true });
          sha256 = createHash("sha256").update(bytes).digest("hex");
        } else if (input.kind === "video" && status !== "failed") {
          bytes = await synthesizeMockMp4({
            durationSeconds: 8,
            width: 320,
            height: 180,
            color,
            useFfmpeg: true,
          });
          sha256 = createHash("sha256").update(bytes).digest("hex");
        }

        const job: FakeUpstreamJob = {
          ...input,
          id: `fake-m4a-${submissions.length + 1}`,
          status,
          bytes,
          sha256,
        };
        submissions.push(job);
        accepted.set(key, { input, job });
        json(202, { jobs: [publicJob(job)] });
        return;
      }

      const jobMatch = /^\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(pathname);
      if (jobMatch) {
        const job = submissions.find(({ id }) => id === jobMatch[1]);
        if (!job) {
          json(404, { code: "not_found" });
          return;
        }
        if (jobMatch[2] && req.method === "POST") {
          job.status = "cancelled";
        }
        json(200, publicJob(job));
        return;
      }

      const assetMatch = /^\/v1\/assets\/([^/]+)\/content$/.exec(pathname);
      if (assetMatch) {
        const job = submissions.find(({ id, status }) => id === assetMatch[1] && status === "succeeded");
        if (!job || !job.bytes) {
          json(404, { code: "not_found" });
          return;
        }
        res
          .writeHead(200, { "Content-Type": job.kind === "image" ? "image/png" : "video/mp4" })
          .end(job.bytes);
        return;
      }

      json(404, { code: "not_found" });
    });

    await new Promise<void>((resolve) => fakeMuse4ai.listen(0, "127.0.0.1", resolve));
    const providerUrl = `http://127.0.0.1:${(fakeMuse4ai.address() as net.AddressInfo).port}`;

    const owner = {
      id: randomUUID(),
      email: "desk-e2e-owner@relay.invalid",
      password: "Desk-Relay-Integration-Password-2026!",
    };

    let relayChild: ChildProcess | undefined;
    let relayLogs = "";

    const startRelay = async (): Promise<void> => {
      relayChild = spawn(process.execPath, [RELAY_SERVER_ENTRY], {
        cwd: RELAY_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          RELAY_DB_PATH: dbPath,
          RELAY_FILES_DIR: path.join(tempDir, "relay-files"),
          RELAY_OWNER_ID: owner.id,
          OWNER_EMAIL: owner.email,
          OWNER_PASSWORD: owner.password,
          OWNER_PASSWORD_HASH: "",
          RELAY_SIGNING_SECRET: "desk-live-http-integration-secret",
          MUSE4AI_API_KEY: providerKey,
          MUSE4AI_BASE_URL: providerUrl,
          SHUTDOWN_GRACE_MS: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      relayChild.stdout?.on("data", (chunk) => {
        relayLogs += String(chunk);
      });
      relayChild.stderr?.on("data", (chunk) => {
        relayLogs += String(chunk);
      });

      for (let i = 0; i < 200 && relayChild.exitCode === null; i += 1) {
        const healthy = await fetch(`${baseUrl}/api/health`)
          .then((r) => r.ok)
          .catch(() => false);
        if (healthy) return;
        await delay(100);
      }
      throw new Error(`Relay failed to start on port ${port}\n${relayLogs}`);
    };

    const stopRelay = async (): Promise<void> => {
      if (!relayChild || relayChild.exitCode !== null || relayChild.signalCode !== null) {
        return;
      }
      const exited = new Promise<void>((resolve) => {
        relayChild?.once("exit", () => resolve());
      });
      relayChild.kill("SIGTERM");
      await exited;
    };

    try {
      await startRelay();

      // Bootstrap owner session + Desk credential
      const login = await rawRelayJson<{ token: string }>(
        baseUrl,
        "POST",
        "/api/auth/login",
        { body: { email: owner.email, password: owner.password } },
      );
      const adminToken = login.token;

      const cred = await rawRelayJson<{ id: string; token: string }>(
        baseUrl,
        "POST",
        "/api/desk/credentials",
        {
          token: adminToken,
          expectedStatus: 201,
          body: { name: "Desk HTTP Integration", can_create_projects: true },
        },
      );
      const deskToken = cred.token;

      const client = new HttpDeskGatewayClient({
        baseUrl,
        token: deskToken,
        timeoutMs: 15_000,
        agentName: "Antigravity",
        agentModel: "Gemini Hydrogen 4 Medium",
      });

      // -----------------------------------------------------------------------
      // 1. Capabilities & Project Creation
      // -----------------------------------------------------------------------
      const caps = await client.getCapabilities();
      assert.equal(caps.can_create_projects, true);
      assert.equal(caps.supports_frame_candidate_review, true);
      assert.equal(caps.supports_character_reference, true);
      assert.equal(caps.image.enabled, true);
      assert.equal(caps.video.enabled, true);
      assert.equal(caps.groups_enabled, true);
      assert.equal(caps.video.supports_start_end_frames, false);
      assert.ok((caps.available_agents?.length ?? 0) >= 4);

      const refPng = await synthesizeMockPng({
        width: 320,
        height: 180,
        color: "#b45309",
        useFfmpeg: true,
      });
      let manifest = await initWorkspace(ws, {
        title: "Relay HTTP M4A E2E",
        topic: "Warm lantern walk through bamboo mist",
        summary: "8s single-scene live HTTP integration test",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        style: "stylized 3D animation",
        studioType: "ingredients",
        referenceFiles: ["refs/hero.png"],
        createdAt: new Date().toISOString(),
      });
      await writeFile(path.join(ws, "refs/hero.png"), refPng);

      const createPayload = buildCreateProjectPayload(manifest.brief, "desk");
      const createProjKey = createIdempotencyKey("proj-e2e");
      const { intent: createProjIntent } = await recordIntent(ws, {
        kind: "create_project",
        idempotencyKey: createProjKey,
        payload: createPayload,
      });
      const createdProject = await client.createProject(createPayload, createProjKey);
      assert.ok(createdProject.id);
      assert.equal(createdProject.orchestrator, "desk");
      assert.equal(createdProject.desk_operator?.agent_name, "Antigravity");
      assert.equal(createdProject.desk_operator?.model, "Gemini Hydrogen 4 Medium");

      await updateIntentStatus(ws, createProjIntent.intentId, "committed", {
        resolvedId: createdProject.id,
      });
      manifest = await reconcileProjectSnapshot(ws, createdProject);

      // -----------------------------------------------------------------------
      // 2. Storyboard & 409 revision_conflict
      // -----------------------------------------------------------------------
      const planRes = await planProject({ workspaceDir: ws, client });
      assert.equal(planRes.uploadedReferenceAssetIds.length, 1);
      assert.equal(planRes.storyboard.storyboard_revision, 1);
      assert.equal(planRes.manifest.storyboardRevision, 1);
      assert.equal(planRes.manifest.scenes.length, 1);
      assert.equal(planRes.manifest.scenes[0]?.durationSeconds, 8);

      const uploadedRefAssetId = planRes.uploadedReferenceAssetIds[0]!;
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.script)), true);
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.characters)), true);
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.storyboard)), true);

      await assert.rejects(
        () =>
          client.putStoryboard(createdProject.id, {
            expected_revision: 0,
            topic: "Stale overwrite should fail",
            total_duration_seconds: 8,
            scenes: [
              {
                id: "scene-stale",
                name: "Stale Scene",
                role: "hook",
                duration_seconds: 8,
                start_prompt: "stale",
                video_prompt: "stale",
              },
            ],
          }),
        (err: unknown) =>
          err instanceof GatewayError &&
          err.status === 409 &&
          err.code === "revision_conflict",
      );

      // -----------------------------------------------------------------------
      // 3. Job Creation (202 { job_id }), Idempotent Replay & Conflict + Restart Mid-Job
      // -----------------------------------------------------------------------
      await client.updateConfig(createdProject.id, { image_count: 1, video_count: 1 });
      manifest = await readManifest(ws);
      const scene1 = manifest.scenes[0]!;
      const startJobPayload = buildCreateJobPayload(manifest, scene1, "start", caps);
      const startIdemKey = createIdempotencyKey("job-scene-1-start");

      await recordIntent(ws, {
        kind: "create_job",
        idempotencyKey: startIdemKey,
        sceneId: scene1.id,
        nodeType: "start",
        payload: startJobPayload,
      });

      holdNextImage = true;
      const acceptedStartJob = await client.createJob(
        createdProject.id,
        startJobPayload,
        startIdemKey,
      );
      assert.ok(acceptedStartJob.id);

      await assert.rejects(
        () =>
          client.createJob(
            createdProject.id,
            { ...startJobPayload, node_type: "end" },
            startIdemKey,
          ),
        (err: unknown) =>
          err instanceof GatewayError &&
          err.status === 409 &&
          err.code === "idempotency_conflict",
      );

      const recovered = await resumeProject({
        workspaceDir: ws,
        client,
        syncOnly: true,
      });
      assert.equal(
        recovered.recoveredIntents.some(
          (r) =>
            r.idempotencyKey === startIdemKey &&
            r.resolvedId === acceptedStartJob.id &&
            r.action === "replayed",
        ),
        true,
      );

      // Wait until Muse4AI has accepted the held `start` job as `running`
      let upstreamStart: FakeUpstreamJob | undefined;
      for (let i = 0; i < 40 && !upstreamStart; i += 1) {
        upstreamStart = submissions.find((s) => s.kind === "image" && s.status === "running");
        if (!upstreamStart) await delay(50);
      }
      assert.ok(upstreamStart, "Fake Muse4AI should accept held start image job");

      // Stop Relay (SIGTERM) and restart against the SAME SQLite DB
      await stopRelay();
      upstreamStart.status = "succeeded";
      await startRelay();

      let polledStart = await client.getJob(createdProject.id, acceptedStartJob.id);
      for (let i = 0; i < 40 && (polledStart.status === "queued" || polledStart.status === "running"); i += 1) {
        await delay(50);
        polledStart = await client.getJob(createdProject.id, acceptedStartJob.id);
      }
      assert.equal(polledStart.status, "succeeded");
      assert.equal(polledStart.asset_ids.length, 1);

      const afterStartDownload = await resumeProject({
        workspaceDir: ws,
        client,
        syncOnly: true,
      });
      assert.ok(
        afterStartDownload.downloadedAssets.includes("assets/scene-1/start.png"),
      );
      const startAssetId = polledStart.asset_ids[0]!;
      const localStartAsset = afterStartDownload.manifest.assets[startAssetId];
      assert.equal(localStartAsset?.verified, true);
      assert.equal(localStartAsset?.sha256, upstreamStart.sha256);
      await verifyMediaFile(
        path.join(ws, "assets/scene-1/start.png"),
        "image/png",
        upstreamStart.sha256,
      );

      // Step 4 below dispatches `video` for scene-1 and forwards its reference asset to Muse4AI

      // -----------------------------------------------------------------------
      // 4. Intentional Retry After Failure (Muse4AI video failure -> retry)
      // -----------------------------------------------------------------------
      failVideoRemaining = 4;
      const afterFailure = await resumeProject({
        workspaceDir: ws,
        client,
        pollIntervalMs: 100,
        timeoutMs: 15_000,
      });
      assert.equal(afterFailure.failedJobs.length, 1);
      const failedVideoJob = afterFailure.failedJobs[0]!;
      assert.equal(failedVideoJob.nodeType, "video");
      assert.equal(failedVideoJob.status, "failed");
      assert.equal(afterFailure.manifest.scenes[0]?.status, "failed");

      const retried = await retryScene({
        workspaceDir: ws,
        client,
        sceneId: "scene-1",
        nodeType: "video",
        pollIntervalMs: 100,
        timeoutMs: 30_000,
      });
      assert.notEqual(retried.idempotencyKey, failedVideoJob.idempotencyKey);
      assert.notEqual(retried.job.id, failedVideoJob.id);
      assert.equal(retried.job.status, "succeeded");
      assert.ok(retried.downloadedAssets.includes("assets/scene-1/video.mp4"));
      assert.equal(retried.manifest.scenes[0]?.status, "ready");

      const clipProbe = await runFfprobe(path.join(ws, "assets/scene-1/video.mp4"));
      assert.ok(clipProbe.videoStream);
      assert.ok(
        referenceUploads.some((u) => Buffer.compare(u.bytes, refPng) === 0),
        "Muse4AI /v1/references should receive scene-1 reference bytes",
      );
      const retriedVideoUpstream = submissions.find((s) => s.kind === "video" && s.status === "succeeded");
      assert.ok(retriedVideoUpstream?.reference_ids && retriedVideoUpstream.reference_ids.length >= 1);

      // -----------------------------------------------------------------------
      // 5. Group Chat, Mentions & `before` + `before_id` Cursor Pagination
      // -----------------------------------------------------------------------
      const group = await client.createGroup(createdProject.id, {
        name: "Live HTTP Review Room",
        system_prompt: "Use neutral agent terminology and @Name for single-agent handoffs.",
        members: [{ id: accounts[0]!.id, name: accounts[0]!.alias, kind: "agent" }],
      });
      assert.ok(group.id);
      assert.equal(group.members.length, 1);

      const nonMention = await client.postGroupMessage(createdProject.id, group.id, {
        content: "Note 1: checking scene continuity without mention",
      });
      assert.ok(
        nonMention.status === "done" || nonMention.status === "recorded",
        `Expected non-mention status to be 'done' or 'recorded', got '${nonMention.status}'`,
      );

      const mention = await client.postGroupMessage(createdProject.id, group.id, {
        content: `@${accounts[0]!.alias} inspect reference frame lighting`,
        reference_asset_ids: [uploadedRefAssetId],
      });
      assert.equal(mention.status, "pending");
      assert.equal(mention.message_ids?.length, 1);

      // Wait for Muse4AI chat job to complete
      let chatUpstream: FakeUpstreamJob | undefined;
      for (let i = 0; i < 40 && !chatUpstream; i += 1) {
        chatUpstream = submissions.find((s) => s.kind === "chat");
        if (!chatUpstream) await delay(50);
      }
      assert.ok(chatUpstream, "Muse4AI should receive @mention chat job");

      for (let idx = 2; idx <= 6; idx += 1) {
        const note = await client.postGroupMessage(createdProject.id, group.id, {
          content: `Note ${idx}: production checkpoint`,
        });
        assert.ok(note.status === "done" || note.status === "recorded");
      }

      const page1 = await client.listGroupMessages(createdProject.id, group.id, {
        limit: 3,
      });
      assert.equal(page1.items.length, 3);
      assert.equal(page1.has_more, true);
      assert.ok(page1.next_cursor && typeof page1.next_cursor === "object");

      const collectedIds = [...page1.items.map((m) => m.id)];
      const allContent: string[] = [...page1.items.map((m) => m.content)];
      let cursor = page1.next_cursor as GroupMessageCursor | null;
      let pages = 1;

      while (cursor) {
        const nextPage = await client.listGroupMessages(createdProject.id, group.id, {
          limit: 3,
          before: cursor.before,
          before_id: cursor.before_id,
        });
        pages += 1;
        assert.ok(nextPage.items.length >= 1);
        for (const item of nextPage.items) {
          assert.equal(collectedIds.includes(item.id), false, "Pages must not overlap");
          collectedIds.push(item.id);
          allContent.push(item.content);
        }
        cursor = nextPage.has_more
          ? ((nextPage.next_cursor as GroupMessageCursor | null) ?? null)
          : null;
      }

      assert.ok(pages >= 3, `Expected at least 3 pages with limit=3, got ${pages}`);
      assert.ok(collectedIds.length >= 7);
      assert.ok(allContent.some((c) => c.includes("Note 1: checking scene continuity")));

      // -----------------------------------------------------------------------
      // 6. FFmpeg Export & Raw-Byte Upload + Download SHA-256 Round-Trip
      // -----------------------------------------------------------------------
      const exported = await exportProject({ workspaceDir: ws, client });
      assert.equal(exported.localPath, "exports/final.mp4");
      assert.equal(exported.qaReport.passed, true);
      assert.ok(exported.assetId, "exportProject must upload final.mp4 and return assetId");

      const finalProbe = await runFfprobe(exported.absolutePath);
      assert.ok(finalProbe.videoStream);
      assert.ok(finalProbe.audioStream);
      assert.ok(
        Math.abs(finalProbe.durationSeconds - 8) <= 1 / 24,
        `Expected ~8s final export, got ${finalProbe.durationSeconds}s`,
      );

      const localFinalBytes = await readFile(exported.absolutePath);
      const localFinalSha = createHash("sha256").update(localFinalBytes).digest("hex");

      const directKey = createIdempotencyKey("direct-export-check");
      const directUploaded = await client.uploadAsset(
        createdProject.id,
        {
          kind: "export",
          is_export: true,
          filename: "final.mp4",
          content_type: "video/mp4",
          sha256: localFinalSha,
          content_base64: localFinalBytes.toString("base64"),
        },
        directKey,
      );
      assert.equal(directUploaded.kind, "export");
      assert.equal(directUploaded.is_export, true);
      assert.equal(directUploaded.sha256, localFinalSha);

      for (const assetId of [exported.assetId!, directUploaded.id]) {
        const downloaded = await client.downloadAssetContent(createdProject.id, assetId);
        const downloadedSha = createHash("sha256").update(downloaded.data).digest("hex");
        assert.equal(downloadedSha, localFinalSha);
        assert.equal(Buffer.compare(downloaded.data, localFinalBytes), 0);
      }

      // -----------------------------------------------------------------------
      // 7. 4-Candidate Parallel Review + selectFrame + character-reference + revise
      // -----------------------------------------------------------------------
      const reviewProject = await client.createProject(
        { name: "Parallel Review Test", studio_type: "ingredients" },
        "parallel-review-project",
      );
      await client.putStoryboard(reviewProject.id, {
        expected_revision: reviewProject.state_revision,
        scenes: [
          {
            id: "scene-1",
            index: 0,
            name: "Review One",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "Same keyframe for every worker",
            video_prompt: "Video",
          },
        ],
      });
      const reviewJob = await client.createJob(
        reviewProject.id,
        {
          scene_id: "scene-1",
          job_type: "image",
          node_type: "start",
          prompt: "Same keyframe for every worker",
          count: 4,
          review_candidates: true,
        },
        "parallel-review-job",
      );
      let completeReview = await client.getJob(reviewProject.id, reviewJob.id);
      for (let i = 0; i < 40 && completeReview.status !== "succeeded"; i += 1) {
        await delay(50);
        completeReview = await client.getJob(reviewProject.id, reviewJob.id);
      }
      assert.equal(completeReview.status, "succeeded");
      assert.equal(completeReview.asset_ids.length, 4);
      const assetToSelect = completeReview.asset_ids[1]!;
      await client.selectFrame(reviewProject.id, reviewJob.id, assetToSelect);
      await client.selectFrame(reviewProject.id, reviewJob.id, assetToSelect);
      await assert.rejects(
        client.selectFrame(reviewProject.id, reviewJob.id, completeReview.asset_ids[0]!),
        /frame_already_selected/,
      );

      // Character reference attach + prompt generation + revise
      const referenceWs = path.join(tempDir, "reference-workspace");
      const envFile = path.join(tempDir, ".desk-test-env");
      await writeFile(envFile, `MUSE_DESK_TOKEN=${deskToken}\n`, { mode: 0o600 });
      const referenceProject = await client.createProject(
        { name: "Reference and revision test", studio_type: "ingredients" },
        "desk-reference-test",
      );
      await initWorkspace(referenceWs, {
        title: "Reference Test",
        summary: "Two scenes",
        topic: "A paper lantern",
        targetDurationSeconds: 16,
        aspectRatio: "16:9",
        studioType: "ingredients",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      });
      await reconcileProjectSnapshot(referenceWs, referenceProject);
      const deskArgs = ["--workspace", referenceWs, "--relay-url", baseUrl, "--env-file", envFile, "--gateway", "http"];
      const attachedReference = await runCharacterReferenceCommand([...deskArgs, "--file", path.join(ws, "refs/hero.png")]);
      assert.equal(attachedReference.projectId, referenceProject.id);

      const referencePrompt = "Character reference sheet with front and side views of a paper lantern";
      const generated = await runCharacterReferenceCommand([
        ...deskArgs,
        "--prompt",
        referencePrompt,
        "--timeout-ms",
        "15000",
      ]);
      assert.notEqual(generated.assetId, attachedReference.assetId);
      assert.equal(generated.projectId, referenceProject.id);
      assert.equal(existsSync(path.resolve(referenceWs, String(generated.relativePath))), true);

      const referencePlan = await planProject({ workspaceDir: referenceWs, client });
      assert.equal(referencePlan.manifest.scenes.length, 2);
      const revised = await runReviseCommand([
        ...deskArgs,
        "--scene",
        "scene-2",
        "--video-prompt",
        "Lantern resting on moss",
      ]);
      assert.equal(revised.projectId, referenceProject.id);
      const remoteAfterRevise = await client.getProject(referenceProject.id);
      assert.equal(remoteAfterRevise.scenes[1]?.video_prompt, "Lantern resting on moss");

      // -----------------------------------------------------------------------
      // 8. Frames (`start_end_frames`) Parity Over Live Relay HTTP
      // -----------------------------------------------------------------------
      assert.equal(caps.video.supports_start_end_frames, false);
      assert.equal(caps.video.supports_frame_references, true);
      assert.deepEqual(getRequiredNodes(caps, undefined, true, "start_end_frames"), ["start", "end"]);
      assert.deepEqual(getRequiredNodes(caps, undefined, false, "start_end_frames"), ["start", "end", "video"]);

      const framesWs = path.join(tempDir, "frames-workspace");
      await initWorkspace(framesWs, {
        title: "Frames Parity Test",
        topic: "Lantern glow transition",
        summary: "8s single-scene Frames parity test",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        studioType: "start_end_frames",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      });
      const framesCreatePayload = buildCreateProjectPayload(
        (await readManifest(framesWs)).brief,
        "desk",
      );
      const framesProject = await client.createProject(framesCreatePayload, createIdempotencyKey("proj-frames"));
      await reconcileProjectSnapshot(framesWs, framesProject);
      const framesPlan = await planProject({ workspaceDir: framesWs, client });
      await client.updateConfig(framesProject.id, { image_count: 1, video_count: 1 });
      assert.equal(
        framesPlan.warnings?.some((w) => w.code === "start_end_frames_unsupported"),
        true,
        "planProject should warn when supports_start_end_frames=false",
      );

      const framesSubmissionsStart = submissions.length;
      const framesRun = await resumeProject({
        workspaceDir: framesWs,
        client,
        pollIntervalMs: 100,
        timeoutMs: 30_000,
      });
      assert.equal(
        framesRun.warnings?.some((w) => w.code === "start_end_frames_unsupported"),
        true,
        "resumeProject should warn that Start -> End are sent as reference_asset_ids only",
      );
      assert.equal(framesRun.failedJobs.length, 0);
      assert.ok(framesRun.downloadedAssets.includes("assets/scene-1/start.png"));
      assert.ok(framesRun.downloadedAssets.includes("assets/scene-1/end.png"));
      assert.ok(framesRun.downloadedAssets.includes("assets/scene-1/video.mp4"));

      const framesJobsAfterRun = await client.listJobs(framesProject.id);
      const framesStartJob = framesJobsAfterRun.items.find((j) => j.node_type === "start");
      const framesEndJob = framesJobsAfterRun.items.find((j) => j.node_type === "end");
      const framesVideoJob = framesJobsAfterRun.items.find((j) => j.node_type === "video");
      assert.ok(framesStartJob && framesEndJob && framesVideoJob);
      const framesManifestAfterRun = await readManifest(framesWs);
      const framesBuiltPayload = buildCreateJobPayload(
        framesManifestAfterRun,
        framesManifestAfterRun.scenes[0]!,
        "video",
        caps,
      );
      assert.equal(framesBuiltPayload.video_mode, "frames");
      assert.deepEqual(
        framesBuiltPayload.reference_asset_ids,
        [framesStartJob.asset_ids[0]!, framesEndJob.asset_ids[0]!],
        "Frames video job must preserve [start, end] order in reference_asset_ids",
      );

      const framesVideoUpstream = submissions
        .slice(framesSubmissionsStart)
        .find((s) => s.kind === "video" && s.status === "succeeded");
      assert.equal(
        framesVideoUpstream?.reference_ids?.length,
        2,
        "Muse4AI /v1/jobs should receive [start, end] reference_ids",
      );
      const startUploadIdx = referenceUploads.findIndex(
        (u) => Buffer.compare(u.bytes, submissions.slice(framesSubmissionsStart).find((s) => s.kind === "image")?.bytes ?? Buffer.alloc(0)) === 0,
      );
      assert.ok(startUploadIdx >= 0);

      // Retry video node in Frames mode and verify [start, end] order is preserved
      const framesRetry = await retryScene({
        workspaceDir: framesWs,
        client,
        sceneId: "scene-1",
        nodeType: "video",
        pollIntervalMs: 100,
        timeoutMs: 30_000,
      });
      assert.equal(framesRetry.job.status, "succeeded");
      const framesRetryUpstream = submissions
        .slice(framesSubmissionsStart)
        .filter((s) => s.kind === "video" && s.status === "succeeded")[1];
      assert.equal(framesRetryUpstream?.reference_ids?.length, 2);
      const retryRef0 = referenceUploads.find((u) => u.id === framesRetryUpstream?.reference_ids?.[0]);
      const retryRef1 = referenceUploads.find((u) => u.id === framesRetryUpstream?.reference_ids?.[1]);
      const origRef0 = referenceUploads.find((u) => u.id === framesVideoUpstream?.reference_ids?.[0]);
      const origRef1 = referenceUploads.find((u) => u.id === framesVideoUpstream?.reference_ids?.[1]);
      assert.ok(retryRef0 && retryRef1 && origRef0 && origRef1);
      assert.equal(
        Buffer.compare(retryRef0.bytes, origRef0.bytes),
        0,
        "Retried Frames video job must keep Start frame first",
      );
      assert.equal(
        Buffer.compare(retryRef1.bytes, origRef1.bytes),
        0,
        "Retried Frames video job must keep End frame second",
      );

      // -----------------------------------------------------------------------
      // 9. Existing Project Takeover, Grants, Heartbeat, Pause/Resume/Stop & Restart Dedup
      // -----------------------------------------------------------------------
      const cred2 = await rawRelayJson<{ id: string; token: string }>(
        baseUrl,
        "POST",
        "/api/desk/credentials",
        {
          token: adminToken,
          expectedStatus: 201,
          body: { name: "takeover-agent", can_create_projects: false },
        },
      );
      const client2 = new HttpDeskGatewayClient({
        baseUrl,
        token: cred2.token,
        agentName: "Codex",
        agentModel: "GPT-6.2 Sol",
      });

      // Un-granted credential cannot read project
      await assert.rejects(
        () => client2.getProject(framesProject.id),
        (err: unknown) => err instanceof GatewayError && (err.status === 403 || err.status === 404),
      );

      // Read-only grant allows read but blocks write
      await rawRelayJson(
        baseUrl,
        "PUT",
        `/api/desk/credentials/${encodeURIComponent(cred2.id)}/projects/${encodeURIComponent(framesProject.id)}`,
        { token: adminToken, body: { scope: "read" } },
      );
      const readOnlyProj = await client2.getProject(framesProject.id);
      assert.equal(readOnlyProj.id, framesProject.id);
      await assert.rejects(
        () =>
          client2.reviseScene(framesProject.id, "scene-1", {
            expected_revision: readOnlyProj.state_revision,
            video_prompt: "Blocked read-only write",
          }),
        (err: unknown) => err instanceof GatewayError && err.status === 403,
      );

      // Write grant allows full takeover & sync into a fresh workspace
      await rawRelayJson(
        baseUrl,
        "PUT",
        `/api/desk/credentials/${encodeURIComponent(cred2.id)}/projects/${encodeURIComponent(framesProject.id)}`,
        { token: adminToken, body: { scope: "write" } },
      );
      const takeoverWs = path.join(tempDir, "takeover-workspace");
      await initWorkspace(takeoverWs, {
        title: "Takeover Workspace",
        topic: "Lantern glow transition",
        summary: "Takeover sync",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        studioType: "start_end_frames",
        referenceFiles: [],
        createdAt: new Date().toISOString(),
      });
      await reconcileProjectSnapshot(takeoverWs, await client2.getProject(framesProject.id));
      const syncedTakeover = await syncProjectSnapshot({
        workspaceDir: takeoverWs,
        client: client2,
        downloadSucceededAssets: true,
      });
      assert.equal(syncedTakeover.manifest.scenes.length, 1);
      assert.ok(syncedTakeover.manifest.scenes[0]?.startImagePath);
      assert.ok(syncedTakeover.manifest.scenes[0]?.endImagePath);
      assert.ok(syncedTakeover.manifest.scenes[0]?.videoPath);

      // Production start, heartbeat, pause/resume/stop control
      const prodStart = await client2.startProduction(framesProject.id, {
        launch_id: randomUUID(),
      });
      assert.equal(prodStart.production.status, "active");
      const sessionId = prodStart.production.session_id!;
      assert.ok(sessionId);

      const hb1 = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: prodStart.challenge ?? undefined,
      });
      assert.equal(hb1.production.connected, true);

      await rawRelayJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${encodeURIComponent(framesProject.id)}/production`,
        {
          token: adminToken,
          body: {
            session_id: sessionId,
            command_sequence: hb1.production.command_sequence,
            action: "pause",
          },
        },
      );
      const hbPaused = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hb1.challenge ?? undefined,
      });
      const pauseCmd = hbPaused.commands.find((c) => c.action === "pause");
      assert.ok(pauseCmd, "Heartbeat should deliver pause command");

      const hbAckPause = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hbPaused.challenge ?? undefined,
        ack_command: pauseCmd.sequence,
      });
      assert.equal(hbAckPause.production.status, "paused");

      await rawRelayJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${encodeURIComponent(framesProject.id)}/production`,
        {
          token: adminToken,
          body: {
            session_id: sessionId,
            command_sequence: hbAckPause.production.command_sequence,
            action: "resume",
          },
        },
      );
      const hbResumeCmd = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hbAckPause.challenge ?? undefined,
      });
      const resumeCmd = hbResumeCmd.commands.find((c) => c.action === "resume");
      assert.ok(resumeCmd, "Heartbeat should deliver resume command");
      const hbResume = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hbResumeCmd.challenge ?? undefined,
        ack_command: resumeCmd.sequence,
        resume_revision: (await client2.getProject(framesProject.id)).state_revision,
      });
      assert.equal(hbResume.production.status, "active");

      await rawRelayJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${encodeURIComponent(framesProject.id)}/production`,
        {
          token: adminToken,
          body: {
            session_id: sessionId,
            command_sequence: hbResume.production.command_sequence,
            action: "stop",
          },
        },
      );
      const hbStopCmd = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hbResume.challenge ?? undefined,
      });
      const stopCmd = hbStopCmd.commands.find((c) => c.action === "stop");
      assert.ok(stopCmd, "Heartbeat should deliver stop command");
      const hbStop = await client2.heartbeatProduction(framesProject.id, {
        session_id: sessionId,
        challenge: hbStopCmd.challenge ?? undefined,
        ack_command: stopCmd.sequence,
      });
      assert.equal(hbStop.production.status, "stopped");

      // Restart mid-job on takeover workspace without duplicating upstream Muse4AI submission
      const prodRestart = await client2.startProduction(framesProject.id, {
        launch_id: randomUUID(),
      });
      const client2Active = new HttpDeskGatewayClient({
        baseUrl,
        token: cred2.token,
        agentName: "Codex",
        agentModel: "GPT-6.2 Sol",
        productionSessionId: prodRestart.session_id,
      });
      const takeoverManifest = await readManifest(takeoverWs);
      const takeoverScene = takeoverManifest.scenes[0]!;
      const takeoverVideoPayload = buildCreateJobPayload(takeoverManifest, takeoverScene, "video", caps);
      const takeoverIdemKey = createIdempotencyKey("takeover-video-restart");
      await recordIntent(takeoverWs, {
        kind: "create_job",
        idempotencyKey: takeoverIdemKey,
        sceneId: takeoverScene.id,
        nodeType: "video",
        payload: takeoverVideoPayload,
      });

      const videoCountBeforeHold = submissions.filter((s) => s.kind === "video").length;
      holdNextVideo = true;
      const heldTakeoverJob = await client2Active.createJob(
        framesProject.id,
        takeoverVideoPayload,
        takeoverIdemKey,
      );

      let upstreamHeldVideo: FakeUpstreamJob | undefined;
      for (let i = 0; i < 40 && !upstreamHeldVideo; i += 1) {
        upstreamHeldVideo = submissions.find((s) => s.kind === "video" && s.status === "running");
        if (!upstreamHeldVideo) await delay(50);
      }
      assert.ok(upstreamHeldVideo, "Muse4AI should hold takeover video job");

      await stopRelay();
      upstreamHeldVideo.status = "succeeded";
      await startRelay();

      const takeoverResumed = await resumeProject({
        workspaceDir: takeoverWs,
        client: client2Active,
        syncOnly: true,
      });
      assert.equal(
        takeoverResumed.recoveredIntents.some(
          (r) =>
            r.idempotencyKey === takeoverIdemKey &&
            r.resolvedId === heldTakeoverJob.id &&
            r.action === "replayed",
        ),
        true,
      );
      const videoCountAfterRestart = submissions.filter((s) => s.kind === "video").length;
      assert.equal(
        videoCountAfterRestart,
        videoCountBeforeHold + 1,
        "Restart recovery must not dispatch a duplicate Muse4AI video job",
      );
    } catch (err) {
      console.error("--- RELAY SERVER LOGS ---\n" + relayLogs);
      throw err;
    } finally {
      await stopRelay();
      await new Promise<void>((resolve) => fakeMuse4ai.close(() => resolve()));
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
