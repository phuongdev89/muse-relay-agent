import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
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
import type { GroupMessageCursor } from "../src/types.js";

const RELAY_ROOT = path.resolve(import.meta.dirname, "../../muse-relay");
const RELAY_SERVER_ENTRY = path.join(RELAY_ROOT, "server/dist/index.js");
const RELAY_SERVER_PKG = path.join(RELAY_ROOT, "server/package.json");

interface SqliteDatabase {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}
type SqliteConstructor = new (filename: string, options?: { readonly?: boolean }) => SqliteDatabase;

interface ClaimedMessage {
  id: string;
  claim_id: string;
  action: "chat" | "image" | "video" | "command";
  params: {
    prompt?: string;
    duration_seconds?: number;
    reference_file_paths?: string[];
    [key: string]: unknown;
  };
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

async function claimAgentMessage(
  baseUrl: string,
  agentToken: string,
  waitSeconds = 0,
): Promise<ClaimedMessage | null> {
  const res = await fetch(`${baseUrl}/functions/v1/claim_message`, {
    method: "POST",
    headers: {
      "X-Relay-Token": agentToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wait_seconds: waitSeconds }),
    signal: AbortSignal.timeout(Math.max(5_000, (waitSeconds + 5) * 1000)),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `claim_message returned ${res.status}: ${text}`);
  const parsed = JSON.parse(text) as { message: ClaimedMessage | null };
  return parsed.message;
}

async function uploadAgentResultFile(
  baseUrl: string,
  agentToken: string,
  msg: ClaimedMessage,
  filename: string,
  contentType: string,
  bytes: Buffer,
): Promise<{ gw_path: string; sha256: string }> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const res = await fetch(`${baseUrl}/functions/v1/upload`, {
    method: "POST",
    headers: {
      "X-Relay-Token": agentToken,
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(filename),
      "X-Mime-Type": contentType,
      "X-Message-Id": msg.id,
      "X-Claim-Id": msg.claim_id,
      "X-Content-Sha256": sha256,
    },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  assert.ok(
    res.status === 200 || res.status === 201,
    `agent /upload returned ${res.status}: ${text}`,
  );
  const parsed = JSON.parse(text) as { gw_path: string; sha256: string };
  return parsed;
}

async function submitAgentResult(
  baseUrl: string,
  agentToken: string,
  payload: {
    message_id: string;
    claim_id: string;
    status: "done" | "failed";
    output?: Record<string, unknown>;
    error?: string;
    error_code?: string;
  },
): Promise<void> {
  const res = await fetch(`${baseUrl}/functions/v1/submit_result`, {
    method: "POST",
    headers: {
      "X-Relay-Token": agentToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `submit_result returned ${res.status}: ${text}`);
}

test(
  "Live Relay HTTP integration: capabilities, project, storyboard 409, idempotent job replay & conflict, server restart, retry, groups pagination, and FFmpeg export round-trip",
  { timeout: 120_000 },
  async (t) => {
    if (!existsSync(RELAY_SERVER_ENTRY)) {
      t.skip(`Built Relay server not found at ${RELAY_SERVER_ENTRY}`);
      return;
    }

    const Database = createRequire(RELAY_SERVER_PKG)(
      "better-sqlite3",
    ) as SqliteConstructor;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "desk-relay-e2e-"));
    const dbPath = path.join(tempDir, "relay.db");
    const ws = path.join(tempDir, "workspace");
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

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
          RELAY_OWNER_ID: owner.id,
          OWNER_EMAIL: owner.email,
          OWNER_PASSWORD: owner.password,
          OWNER_PASSWORD_HASH: "",
          RELAY_SIGNING_SECRET: "desk-live-http-integration-secret",
          PATCH_PRIVATE_KEY: "",
          PATCH_PUBLIC_KEY: "",
          PATCH_PRIVATE_KEY_PATH: path.join(tempDir, "unused-patch.pem"),
          FREEZE_SUBMIT: "false",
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

      // Seed simulated agent row in relay_muses
      const recipient = randomUUID();
      const agentToken = randomUUID();
      const agentName = "StudioAgent";
      const db = new Database(dbPath);
      try {
        db.prepare(
          `INSERT INTO relay_muses (
             id, owner_id, recipient, name, token_hash,
             cap_chat, cap_image, cap_video, setup_done, last_claim_at
           ) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?)`,
        ).run(
          randomUUID(),
          owner.id,
          recipient,
          agentName,
          createHash("sha256").update(agentToken).digest("hex"),
          new Date().toISOString(),
        );
      } finally {
        db.close();
      }

      const client = new HttpDeskGatewayClient({
        baseUrl,
        token: deskToken,
        timeoutMs: 15_000,
        agentName: "Antigravity",
        agentModel: "Gemini Hydrogen 4 Low",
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

      // Prepare local workspace with a real FFmpeg-generated PNG reference
      const refPng = await synthesizeMockPng({
        width: 320,
        height: 180,
        color: "#b45309",
        useFfmpeg: true,
      });
      let manifest = await initWorkspace(ws, {
        title: "Relay HTTP E2E",
        topic: "Warm lantern walk through bamboo mist",
        summary: "8s single-scene live HTTP integration test",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        style: "stylized 3D animation",
        museRecipients: [recipient],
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
      assert.equal(createdProject.desk_operator?.model, "Gemini Hydrogen 4 Low");
      const updatedOperator = await new HttpDeskGatewayClient({
        baseUrl,
        token: deskToken,
        agentName: "Codex",
        agentModel: "GPT",
      }).updateProject(createdProject.id, {});
      assert.equal(updatedOperator.state_revision, createdProject.state_revision);
      assert.equal(updatedOperator.desk_operator?.agent_name, "Codex");
      assert.equal(updatedOperator.desk_operator?.model, "GPT");
      assert.deepEqual(createdProject.muse_recipients, [recipient]);
      assert.equal(createdProject.state_revision, 0);

      await updateIntentStatus(ws, createProjIntent.intentId, "committed", {
        resolvedId: createdProject.id,
      });
      manifest = await reconcileProjectSnapshot(ws, createdProject);
      assert.equal(manifest.projectId, createdProject.id);
      assert.equal(manifest.stateRevision, 0);

      // -----------------------------------------------------------------------
      // 2. Storyboard & 409 revision_conflict
      // -----------------------------------------------------------------------
      const planRes = await planProject({ workspaceDir: ws, client });
      assert.equal(planRes.uploadedReferenceAssetIds.length, 1);
      assert.equal(planRes.storyboard.storyboard_revision, 1);
      assert.equal(planRes.manifest.storyboardRevision, 1);
      assert.equal(planRes.manifest.stateRevision, 2);
      assert.equal(planRes.manifest.scenes.length, 1);
      assert.equal(planRes.manifest.scenes[0]?.durationSeconds, 8);

      const uploadedRefAssetId = planRes.uploadedReferenceAssetIds[0]!;
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.script)), true);
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.characters)), true);
      assert.equal(existsSync(path.join(ws, planRes.storyboardFiles.storyboard)), true);

      // Sending stale expected_revision: 0 must raise 409 revision_conflict without overwriting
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
                end_prompt: "stale",
                video_prompt: "stale",
              },
            ],
          }),
        (err: unknown) =>
          err instanceof GatewayError &&
          err.status === 409 &&
          err.code === "revision_conflict",
      );

      const remoteAfterConflict = await client.getProject(createdProject.id);
      assert.equal(remoteAfterConflict.state_revision, planRes.manifest.stateRevision);
      assert.equal(remoteAfterConflict.scenes[0]?.id, "scene-1");

      // -----------------------------------------------------------------------
      // 3. Job Creation (202 { job_id }), Idempotent Replay & Conflict
      // -----------------------------------------------------------------------
      await client.updateConfig(createdProject.id, { image_count: 1 });
      manifest = await readManifest(ws);
      const scene1 = manifest.scenes[0]!;
      const startJobPayload = buildCreateJobPayload(manifest, scene1, "start", caps);
      const startIdemKey = createIdempotencyKey("job-scene-1-start");

      // Record pending intent BEFORE calling createJob
      await recordIntent(ws, {
        kind: "create_job",
        idempotencyKey: startIdemKey,
        sceneId: scene1.id,
        nodeType: "start",
        payload: startJobPayload,
      });

      // Call createJob (202 { job_id }) and simulate Desk crash BEFORE saving job_id locally
      const acceptedStartJob = await client.createJob(
        createdProject.id,
        startJobPayload,
        startIdemKey,
      );
      assert.ok(acceptedStartJob.id);
      assert.equal(acceptedStartJob.status, "queued");

      const manifestBeforeRecovery = await readManifest(ws);
      assert.equal(manifestBeforeRecovery.jobs[acceptedStartJob.id], undefined);
      assert.equal(
        manifestBeforeRecovery.pendingIntents.some(
          (i) => i.idempotencyKey === startIdemKey && i.status === "pending",
        ),
        true,
      );

      // Different payload with SAME Idempotency-Key must return 409 idempotency_conflict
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

      // Run resumeProject (syncOnly) to replay with SAME Idempotency-Key & recover EXACT SAME job_id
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
      assert.ok(recovered.manifest.jobs[acceptedStartJob.id]);

      // -----------------------------------------------------------------------
      // 4. Relay Server Restart Mid-Job + Poll + Download
      // -----------------------------------------------------------------------
      // Agent claims the active start image job (now `running`), holds claim across restart
      let startClaim: ClaimedMessage | null = null;
      for (let i = 0; i < 10 && !startClaim; i += 1) {
        startClaim = await claimAgentMessage(baseUrl, agentToken, 1);
      }
      assert.ok(startClaim, "Simulated agent should claim start image job");
      assert.equal(startClaim.action, "image");

      const runningBeforeRestart = await client.getJob(
        createdProject.id,
        acceptedStartJob.id,
      );
      assert.equal(runningBeforeRestart.status, "running");

      // Stop Relay (SIGTERM) and restart against the SAME SQLite DB
      await stopRelay();
      await startRelay();

      const runningAfterRestart = await client.getJob(
        createdProject.id,
        acceptedStartJob.id,
      );
      assert.equal(runningAfterRestart.status, "running");

      // Agent uploads real FFmpeg PNG and completes the claimed job
      const startPng = await synthesizeMockPng({
        width: 320,
        height: 180,
        color: "#0f766e",
        useFfmpeg: true,
      });
      const startPngSha = createHash("sha256").update(startPng).digest("hex");
      const uploadedStart = await uploadAgentResultFile(
        baseUrl,
        agentToken,
        startClaim,
        "start.png",
        "image/png",
        startPng,
      );
      await submitAgentResult(baseUrl, agentToken, {
        message_id: startClaim.id,
        claim_id: startClaim.claim_id,
        status: "done",
        output: { file_paths: [uploadedStart.gw_path] },
      });

      // Poll until Relay finalizes job as succeeded
      let polledStart = await client.getJob(createdProject.id, acceptedStartJob.id);
      for (let i = 0; i < 40 && polledStart.status === "running"; i += 1) {
        await delay(50);
        polledStart = await client.getJob(createdProject.id, acceptedStartJob.id);
      }
      assert.equal(polledStart.status, "succeeded");
      assert.equal(polledStart.asset_ids.length, 1);

      // Reconcile & download verified output via resumeProject(syncOnly)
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
      assert.equal(localStartAsset?.sha256, startPngSha);
      await verifyMediaFile(
        path.join(ws, "assets/scene-1/start.png"),
        "image/png",
        startPngSha,
      );

      // -----------------------------------------------------------------------
      // 5. Intentional Retry After Failure (with background agent worker)
      // -----------------------------------------------------------------------
      let endReferencePaths: string[] | undefined;
      let failNextVideo = true;
      let workerRunning = true;
      const workerLoop = (async () => {
        while (workerRunning) {
          let claimed: ClaimedMessage | null = null;
          try {
            claimed = await claimAgentMessage(baseUrl, agentToken, 1);
          } catch {
            if (!workerRunning) break;
            await delay(100);
            continue;
          }
          if (!claimed) continue;

          if (claimed.action === "image") {
            endReferencePaths = claimed.params.reference_file_paths;
            const img = await synthesizeMockPng({
              width: 320,
              height: 180,
              color: "#1d4ed8",
              useFfmpeg: true,
            });
            const up = await uploadAgentResultFile(
              baseUrl,
              agentToken,
              claimed,
              "end.png",
              "image/png",
              img,
            );
            await submitAgentResult(baseUrl, agentToken, {
              message_id: claimed.id,
              claim_id: claimed.claim_id,
              status: "done",
              output: { file_paths: [up.gw_path] },
            });
          } else if (claimed.action === "video") {
            if (failNextVideo) {
              failNextVideo = false;
              await submitAgentResult(baseUrl, agentToken, {
                message_id: claimed.id,
                claim_id: claimed.claim_id,
                status: "failed",
                error: "muse_job_failed",
              });
            } else {
              const mp4 = await synthesizeMockMp4({
                durationSeconds: claimed.params.duration_seconds ?? 8,
                width: 320,
                height: 180,
                color: "#0f3460",
                useFfmpeg: true,
              });
              const up = await uploadAgentResultFile(
                baseUrl,
                agentToken,
                claimed,
                "scene-1.mp4",
                "video/mp4",
                mp4,
              );
              await submitAgentResult(baseUrl, agentToken, {
                message_id: claimed.id,
                claim_id: claimed.claim_id,
                status: "done",
                output: { file_paths: [up.gw_path] },
              });
            }
          } else if (claimed.action === "chat") {
            await submitAgentResult(baseUrl, agentToken, {
              message_id: claimed.id,
              claim_id: claimed.claim_id,
              status: "done",
              output: {
                text: `${agentName} ACK: ${claimed.params.prompt ?? ""}`.slice(0, 200),
              },
            });
          }
        }
      })();

      try {
        // resumeProject dispatches `end` (succeeds) -> `video` (first attempt fails)
        const afterFailure = await resumeProject({
          workspaceDir: ws,
          client,
          pollIntervalMs: 100,
          timeoutMs: 30_000,
        });
        assert.equal(endReferencePaths?.[0], uploadedStart.gw_path);
        assert.equal(afterFailure.failedJobs.length, 1);
        const failedVideoJob = afterFailure.failedJobs[0]!;
        assert.equal(failedVideoJob.nodeType, "video");
        assert.equal(failedVideoJob.status, "failed");
        assert.equal(afterFailure.manifest.scenes[0]?.status, "failed");

        // retryScene allocates a BRAND NEW idempotencyKey and succeeds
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
      } finally {
        workerRunning = false;
        await workerLoop;
      }

      // -----------------------------------------------------------------------
      // 6. Group Chat, Mentions & `before` + `before_id` Cursor Pagination
      // -----------------------------------------------------------------------
      const group = await client.createGroup(createdProject.id, {
        name: "Live HTTP Review Room",
        system_prompt: "Use neutral agent terminology and @Name for single-agent handoffs.",
        members: [{ id: recipient, name: agentName, kind: "agent" }],
      });
      assert.ok(group.id);
      assert.equal(group.members.length, 1);
      assert.equal(group.members[0]?.id, recipient);

      // Non-mention message -> recorded immediately ('done' or 'recorded'), agent gets nothing
      const nonMention = await client.postGroupMessage(createdProject.id, group.id, {
        content: "Note 1: checking scene continuity without mention",
      });
      assert.ok(
        nonMention.status === "done" || nonMention.status === "recorded",
        `Expected non-mention status to be 'done' or 'recorded', got '${nonMention.status}'`,
      );
      assert.equal(await claimAgentMessage(baseUrl, agentToken, 0), null);

      // @Agent mention -> status: "pending", agent claims chat with ref & submits reply
      const mention = await client.postGroupMessage(createdProject.id, group.id, {
        content: `@${agentName} inspect reference frame lighting`,
        reference_asset_ids: [uploadedRefAssetId],
      });
      assert.equal(mention.status, "pending");
      assert.equal(mention.message_ids?.length, 1);

      const chatClaim = await claimAgentMessage(baseUrl, agentToken, 2);
      assert.ok(chatClaim);
      assert.equal(chatClaim.action, "chat");
      assert.equal(chatClaim.id, mention.message_ids?.[0]);
      assert.equal(chatClaim.params.reference_file_paths?.length, 1);

      await submitAgentResult(baseUrl, agentToken, {
        message_id: chatClaim.id,
        claim_id: chatClaim.claim_id,
        status: "done",
        output: { text: `${agentName} confirmed warm amber lighting.` },
      });

      // Post additional notes to test multi-page `before` + `before_id` cursor pagination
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
      assert.ok(
        page1.next_cursor && typeof page1.next_cursor === "object",
        "Relay next_cursor should be { before, before_id }",
      );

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
      assert.ok(
        allContent.some((c) => c.includes("Note 1: checking scene continuity")),
      );
      assert.ok(
        allContent.some((c) => c.includes(`@${agentName} inspect reference frame`)),
      );

      // -----------------------------------------------------------------------
      // 7. FFmpeg Export & Raw-Byte Upload + Download SHA-256 Round-Trip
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

      // Verify video_mode (frames 2 refs, ingredients 5 refs) & invalid_params propagation
      const refIds5: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const up = await client.uploadAsset(
          createdProject.id,
          {
            filename: `vmode-ref-${i}.png`,
            kind: "reference",
            content_type: "image/png",
            sha256: createHash("sha256").update(`vmode-ref-${i}`).digest("hex"),
            content_base64: Buffer.from(`vmode-ref-${i}`).toString("base64"),
          },
          `upload-vmode-e2e-${i}`,
        );
        refIds5.push(up.id);
      }
      const framesJob = await client.createJob(
        createdProject.id,
        {
          scene_id: "scene-1",
          job_type: "video",
          node_type: "video",
          prompt: "frames e2e",
          duration_seconds: 5,
          video_mode: "frames",
          aspect_ratio: "16:9",
          reference_asset_ids: [refIds5[0]!, refIds5[1]!],
        },
        "job-vmode-frames-e2e",
      );
      const claimedFrames = await claimAgentMessage(baseUrl, agentToken);
      assert.equal(claimedFrames.params.video_mode, "frames");
      const framePaths = claimedFrames.params.reference_file_paths as string[];
      assert.equal(framePaths.length, 2);
      assert.ok(framePaths[0]!.includes("vmode-ref-1.png"));
      assert.ok(framePaths[1]!.includes("vmode-ref-2.png"));

      await submitAgentResult(baseUrl, agentToken, {
        message_id: claimedFrames.id,
        claim_id: claimedFrames.claim_id,
        nonce: claimedFrames.nonce,
        status: "failed",
        error: "invalid_params: reference_file_paths max 2 for video",
      });
      const polledFrames = await client.getJob(createdProject.id, framesJob.id);
      assert.equal(polledFrames.status, "failed");
      assert.ok(
        polledFrames.error_code === "invalid_input" || polledFrames.error_code === "invalid_params",
        `Expected invalid_input or invalid_params, got ${polledFrames.error_code}`,
      );
      assert.ok(polledFrames.error_message?.includes("reference_file_paths max 2 for video"));

      await assert.rejects(
        () =>
          client.createJob(
            createdProject.id,
            {
              scene_id: "scene-1",
              job_type: "video",
              node_type: "video",
              prompt: "ingredients e2e",
              duration_seconds: 5,
              video_mode: "ingredients",
              aspect_ratio: "16:9",
              reference_asset_ids: refIds5,
            },
            "job-vmode-ing-e2e",
          ),
        /video_mode_mismatch_tool/,
      );

      // Verify Ingredients 4/10 ordered refs + prompt update via PUT /storyboard with expected_revision, then POST job WITHOUT reference_asset_ids
      const ingProject = await client.createProject(
        { name: "Ingredients E2E", topic: "Test", studio_type: "ingredients" },
        "proj-ing-e2e-1",
      );
      assert.equal(ingProject.studio_type, "ingredients");
      const ingRefIds: string[] = [];
      for (let i = 1; i <= 10; i += 1) {
        const up = await client.uploadAsset(
          ingProject.id,
          {
            filename: `vmode-ref-${i}.png`,
            kind: "reference",
            content_type: "image/png",
            sha256: createHash("sha256").update(`ing-ref-${i}`).digest("hex"),
            content_base64: Buffer.from(`ing-ref-${i}`).toString("base64"),
          },
          `upload-ing-e2e-${i}`,
        );
        ingRefIds.push(up.id);
      }
      const selected4 = [ingRefIds[3]!, ingRefIds[0]!, ingRefIds[9]!, ingRefIds[2]!];
      const updatedSb = await client.putStoryboard(ingProject.id, {
        expected_revision: ingProject.state_revision,
        topic: ingProject.topic,
        scenes: [
          {
            id: "scene-1",
            index: 0,
            name: "S1",
            role: "hook",
            duration_seconds: 5,
            start_prompt: "s1",
            end_prompt: "e1",
            video_prompt: "updated after visual QA",
            reference_asset_ids: selected4,
          },
        ],
      });
      assert.equal(updatedSb.scenes[0]?.video_prompt, "updated after visual QA");
      assert.deepEqual(updatedSb.scenes[0]?.reference_asset_ids, selected4);
      const readBackIng = await client.getProject(ingProject.id);
      assert.equal(readBackIng.scenes[0]?.video_prompt, "updated after visual QA");
      assert.deepEqual(readBackIng.scenes[0]?.reference_asset_ids, selected4);

      await client.createJob(
        ingProject.id,
        {
          scene_id: "scene-1",
          job_type: "video",
          node_type: "video",
          prompt: "updated after visual QA",
          duration_seconds: 5,
          video_mode: "ingredients",
          aspect_ratio: "16:9",
        },
        "job-vmode-ing-4of10-e2e",
      );
      const claimedIng4 = await claimAgentMessage(baseUrl, agentToken);
      assert.equal(claimedIng4.params.video_mode, "ingredients");
      const ing4Paths = claimedIng4.params.reference_file_paths as string[];
      assert.equal(ing4Paths.length, 4);
      assert.ok(ing4Paths[0]!.includes("vmode-ref-4.png"));
      assert.ok(ing4Paths[1]!.includes("vmode-ref-1.png"));
      assert.ok(ing4Paths[2]!.includes("vmode-ref-10.png"));
      assert.ok(ing4Paths[3]!.includes("vmode-ref-3.png"));

      // Four distinct workers receive the same keyframe prompt. Selection waits for explicit QA.
      const reviewAgents = [{ token: agentToken, recipient }];
      const reviewDb = new Database(dbPath);
      try {
        const insertAgent = reviewDb.prepare(
          `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash,
             cap_image, setup_done, last_claim_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
        );
        for (let index = 1; index < 4; index += 1) {
          const token = randomUUID();
          const worker = { token, recipient: randomUUID() };
          insertAgent.run(
            randomUUID(), owner.id, worker.recipient, `Visual worker ${index}`,
            createHash("sha256").update(token).digest("hex"), new Date().toISOString(),
          );
          reviewAgents.push(worker);
        }
      } finally {
        reviewDb.close();
      }
      const reviewProject = await client.createProject({
        name: "Parallel Review Test",
        studio_type: "start_end_frames",
        muse_recipients: reviewAgents.map((worker) => worker.recipient),
      }, "parallel-review-project");
      const reviewStoryboard = {
        expected_revision: reviewProject.state_revision,
        scenes: [{
          id: "scene-1", index: 0, name: "Review One", role: "hook" as const, duration_seconds: 5,
          start_prompt: "Same keyframe for every worker", end_prompt: "End", video_prompt: "Video",
        }],
      };
      const initialReviewPlan = await client.putStoryboard(reviewProject.id, reviewStoryboard);
      const readReviewEdges = async () => {
        const response = await fetch(`${baseUrl}/api/desk/v1/projects/${reviewProject.id}`, {
          headers: { Authorization: `Bearer ${deskToken}` },
        });
        assert.equal(response.status, 200);
        const { project } = await response.json();
        return [project.state.imageEdges, project.state.storyboard.imageEdges].map(
          (edges: Array<{ from: string; to: string }>) => edges.map(({ from, to }) => [from, to]),
        );
      };
      const expectedReviewEdges = [[["start_0", "end_0"]], [["start_0", "end_0"]]];
      assert.deepEqual(await readReviewEdges(), expectedReviewEdges);
      const legacyDb = new Database(dbPath);
      try {
        legacyDb.prepare(`UPDATE relay_tool_projects
          SET state_json = json_set(state_json, '$.imageEdges', json('[]'), '$.storyboard.imageEdges', json('[]'))
          WHERE id = ?`).run(reviewProject.id);
      } finally {
        legacyDb.close();
      }
      await client.putStoryboard(reviewProject.id, {
        ...reviewStoryboard,
        expected_revision: initialReviewPlan.storyboard_revision,
      });
      assert.deepEqual(await readReviewEdges(), expectedReviewEdges);
      const reviewJob = await client.createJob(reviewProject.id, {
        scene_id: "scene-1", job_type: "image", node_type: "start",
        prompt: "Same keyframe for every worker", count: 4, review_candidates: true,
      }, "parallel-review-job");
      const claims = await Promise.all(reviewAgents.map((worker) => claimAgentMessage(baseUrl, worker.token)));
      assert.equal(new Set(claims.map((claim) => claim.id)).size, 4);
      assert.equal(new Set(claims.map((claim) => claim.params.prompt)).size, 1);
      for (const [index, claim] of claims.entries()) {
        assert.equal(claim.action, "image");
        const token = reviewAgents[index]!.token;
        const image = await synthesizeMockPng({
          width: 320, height: 180, useFfmpeg: true,
          color: ["#0f766e", "#1d4ed8", "#b45309", "#6d28d9"][index],
        });
        const uploaded = await uploadAgentResultFile(
          baseUrl, token, claim, `candidate-${index}.png`, "image/png", image,
        );
        await submitAgentResult(baseUrl, token, {
          message_id: claim.id, claim_id: claim.claim_id,
          status: "done", output: { file_paths: [uploaded.gw_path] },
        });
      }
      let completeReview = await client.getJob(reviewProject.id, reviewJob.id);
      for (let i = 0; i < 35 && completeReview.status !== "succeeded"; i += 1) {
        await delay(100);
        completeReview = await client.getJob(reviewProject.id, reviewJob.id);
      }
      assert.equal(completeReview.status, "succeeded");
      assert.equal(completeReview.worker_count, 4);
      assert.equal(completeReview.asset_ids.length, 4);
      const assetToSelect = completeReview.asset_ids[1]!;
      await client.selectFrame(reviewProject.id, reviewJob.id, assetToSelect);
      await client.selectFrame(reviewProject.id, reviewJob.id, assetToSelect);
      await assert.rejects(
        client.selectFrame(reviewProject.id, reviewJob.id, completeReview.asset_ids[0]!),
        /frame_already_selected/,
      );

      // A new reference is attached to the same project and remains available to Desk.
      const referenceWs = path.join(tempDir, "reference-workspace");
      const envFile = path.join(tempDir, ".desk-test-env");
      await writeFile(envFile, `MUSE_DESK_TOKEN=${deskToken}\n`, { mode: 0o600 });
      const referenceProject = await client.createProject({
        name: "Reference and revision test",
        studio_type: "start_end_frames",
        muse_recipients: [recipient],
      }, "desk-reference-test");
      await initWorkspace(referenceWs, {
        title: "Reference Test", summary: "Two scenes", topic: "A paper lantern",
        targetDurationSeconds: 16, aspectRatio: "16:9", referenceFiles: [], createdAt: new Date().toISOString(),
      });
      await reconcileProjectSnapshot(referenceWs, referenceProject);
      const deskArgs = ["--workspace", referenceWs, "--relay-url", baseUrl, "--env-file", envFile, "--gateway", "http"];
      const attachedReference = await runCharacterReferenceCommand([...deskArgs, "--file", path.join(ws, "refs/hero.png")]);
      assert.equal(attachedReference.projectId, referenceProject.id);
      assert.equal((await readManifest(referenceWs)).storyboardRevision, 0);

      const referencePrompt = "Character reference sheet with front and side views of a paper lantern";
      await Promise.all([
        runCharacterReferenceCommand([...deskArgs, "--prompt", referencePrompt, "--timeout-ms", "15000"]).then(async (generated) => {
          assert.notEqual(generated.assetId, attachedReference.assetId);
          assert.equal(generated.projectId, referenceProject.id);
          assert.equal(existsSync(path.resolve(referenceWs, String(generated.relativePath))), true);
          const getResponse = await fetch(`${baseUrl}/api/desk/v1/projects/${referenceProject.id}`, {
            headers: { Authorization: `Bearer ${deskToken}` },
          });
          assert.equal(getResponse.status, 200);
          const { project } = await getResponse.json();
          assert.equal(project.state.characterImages.length, 2);
          assert.equal(project.state.characterPrompt, referencePrompt);
        }),
        (async () => {
          const claim = await claimAgentMessage(baseUrl, agentToken, 10);
          assert.ok(claim, "image worker should receive the reference prompt");
          assert.equal(claim.action, "image");
          assert.ok(claim.params.prompt?.includes(referencePrompt));
          const bytes = await synthesizeMockPng({ width: 320, height: 180, color: "#6a3dcc", useFfmpeg: true });
          const uploaded = await uploadAgentResultFile(baseUrl, agentToken, claim, "character.png", "image/png", bytes);
          await submitAgentResult(baseUrl, agentToken, {
            message_id: claim.id, claim_id: claim.claim_id, status: "done", output: { file_paths: [uploaded.gw_path] },
          });
        })(),
      ]);
      const referenceRevision = (await client.getProject(referenceProject.id)).state_revision;
      const repeated = await runCharacterReferenceCommand([...deskArgs, "--asset", String(attachedReference.assetId)]);
      assert.equal(repeated.assetId, attachedReference.assetId);
      assert.equal(repeated.stateRevision, referenceRevision);
      const referencePlan = await planProject({ workspaceDir: referenceWs, client });
      assert.equal(referencePlan.manifest.scenes.length, 2);
      const originalReferenceScenes = (await client.getProject(referenceProject.id)).scenes;
      const revised = await runReviseCommand([...deskArgs, "--scene", "scene-2", "--end-prompt", "Lantern resting on moss"]);
      assert.equal(revised.projectId, referenceProject.id);
      assert.deepEqual((await client.getProject(referenceProject.id)).scenes, [
        originalReferenceScenes[0],
        { ...originalReferenceScenes[1], end_prompt: "Lantern resting on moss" },
      ]);

      // Also verify raw-byte uploadAsset directly with explicit Idempotency-Key & X-Asset-Kind: export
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

      // Download back both the exportProject asset and directUploaded asset and verify exact SHA-256 + bytes
      for (const assetId of [exported.assetId!, directUploaded.id]) {
        const downloaded = await client.downloadAssetContent(createdProject.id, assetId);
        const downloadedSha = createHash("sha256").update(downloaded.data).digest("hex");
        assert.equal(downloadedSha, localFinalSha);
        assert.equal(Buffer.compare(downloaded.data, localFinalBytes), 0);
      }
    } catch (err) {
      console.error("--- RELAY SERVER LOGS ---\n" + relayLogs);
      throw err;
    } finally {
      await stopRelay();
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
