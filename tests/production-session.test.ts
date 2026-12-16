import assert from "node:assert/strict";
import test from "node:test";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import type {
  ProductionCommand,
  ProductionHeartbeat,
  ProductionHeartbeatRequest,
  ProductionOwnerMessage,
  ProductionStatus,
} from "../src/client/productionTypes.js";
import { GatewayError } from "../src/client/types.js";
import { watchProduction, type ProductionWatchEvent } from "../src/workflow/productionSession.js";

const message: ProductionOwnerMessage = {
  id: "owner-message",
  group_id: "group",
  text: "Tiến độ tới đâu rồi? Tạm dừng giúp anh nhé.",
  created_at: "2026-12-16T02:10:00Z",
  can_produce: false,
};

function pong(
  status: ProductionStatus,
  challenge: string | null,
  command?: ProductionCommand,
  messages: ProductionOwnerMessage[] = [],
): ProductionHeartbeat {
  return {
    session_id: "session",
    challenge,
    production: {
      status,
      connected: status !== "disconnected" && status !== "stopped",
      expires_at: null,
      command_sequence: command?.sequence ?? 0,
      group_id: "group",
    },
    commands: command ? [command] : [],
    messages,
  };
}

test("watch sends the revolving challenge, keeps a paused session connected, and exits after Stop", async () => {
  const requests: ProductionHeartbeatRequest[] = [];
  const events: ProductionWatchEvent[] = [];
  const script = [
    pong("paused", "c2", { sequence: 1, action: "pause" }, [message]),
    pong("paused", "c3", undefined, [message]),
    pong("resume_pending", "c4", { sequence: 2, action: "resume" }),
    pong("resume_pending", "c5", { sequence: 2, action: "resume" }),
    pong("active", "c6"),
    pong("stop_pending", "c7", { sequence: 3, action: "stop" }),
    pong("stopped", null),
  ];
  let synced = 0;
  const initial = pong("active", "c1");
  const result = await watchProduction({
    client: {
      startProduction: async () => initial,
      heartbeatProduction: async (_, request) => {
        requests.push(request);
        const reply = script.shift();
        assert.ok(reply, "heartbeat must stop after Stop is acknowledged");
        return reply;
      },
    },
    projectId: "project",
    sessionId: "session",
    initial,
    synchronize: async () => { synced++; return 42; },
    emit: (event) => events.push(event),
    intervalMs: 1,
  });
  assert.equal(synced, 1);
  assert.equal(result?.status, "stopped");
  assert.deepEqual(requests.map((request) => request.challenge), ["c1", "c2", "c3", "c4", "c5", "c6", "c7"]);
  assert.deepEqual(requests.filter((request) => request.ack_command), [
    { session_id: "session", challenge: "c2", ack_command: 1 },
    { session_id: "session", challenge: "c5", ack_command: 2, resume_revision: 42 },
    { session_id: "session", challenge: "c7", ack_command: 3 },
  ]);
  assert.deepEqual(events.filter((event) => event.event === "owner_message"), [
    { event: "owner_message", session_id: "session", message },
  ]);
});

test("a newer revision causes a fresh Canvas sync before a Resume acknowledgement", async () => {
  const pending: ProductionCommand = { action: "resume", sequence: 1 };
  const requests: ProductionHeartbeatRequest[] = [];
  let revision = 40;
  const result = await watchProduction({
    client: {
      startProduction: async () => pong("resume_pending", "c1", pending),
      heartbeatProduction: async (_, request) => {
        requests.push(request);
        if (request.resume_revision === 41) {
          throw new GatewayError(409, { code: "desk_resume_revision_changed", message: "newer edit" });
        }
        if (request.resume_revision === 42) {
          return pong("stop_pending", "c4", { action: "stop", sequence: 2 });
        }
        if (request.ack_command === 2) return pong("stopped", null);
        assert.ok(requests.length < 8);
        return pong("resume_pending", `c${requests.length + 1}`, pending);
      },
    },
    projectId: "project",
    sessionId: "session",
    initial: pong("resume_pending", "c1", pending),
    synchronize: async () => ++revision,
    emit: () => {},
    intervalMs: 1,
  });
  assert.equal(result?.status, "stopped");
  assert.deepEqual(requests.flatMap((request) => request.resume_revision ?? []), [41, 42]);
});

test("Stop wins while the Resume snapshot is still loading", async () => {
  const resume: ProductionCommand = { action: "resume", sequence: 7 };
  const stop: ProductionCommand = { action: "stop", sequence: 8 };
  let finishSync: (revision: number) => void = () => {};
  const syncStarted = new Promise<number>((resolve) => { finishSync = resolve; });
  const requests: ProductionHeartbeatRequest[] = [];
  const result = await watchProduction({
    client: {
      startProduction: async () => pong("resume_pending", "c1", resume),
      heartbeatProduction: async (_, request) => {
        requests.push(request);
        if (requests.length === 1) return pong("stop_pending", "c2", stop, [message]);
        assert.deepEqual(request, { session_id: "session", challenge: "c2", ack_command: 8 });
        return pong("stopped", null);
      },
    },
    projectId: "project",
    sessionId: "session",
    initial: pong("resume_pending", "c1", resume),
    synchronize: () => syncStarted,
    emit: (event) => { assert.notEqual(event.event, "owner_message"); },
    intervalMs: 1,
  });
  finishSync(42);
  assert.equal(result?.status, "stopped");
  assert.equal(requests.length, 2);
});

test("an old challenge is recovered without acknowledging a command", async () => {
  const requests: ProductionHeartbeatRequest[] = [];
  const stop: ProductionCommand = { action: "stop", sequence: 8 };
  const result = await watchProduction({
    client: {
      startProduction: async () => pong("active", "old"),
      heartbeatProduction: async (_, request) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new GatewayError(409, { code: "desk_challenge_invalid", message: "old challenge" });
        }
        if (requests.length === 2) return pong("stop_pending", "new", stop);
        assert.ok(requests.length < 4);
        return pong("stopped", null);
      },
    },
    projectId: "project",
    sessionId: "session",
    initial: pong("active", "old"),
    synchronize: async () => assert.fail("Stop requires no snapshot"),
    emit: () => {},
    intervalMs: 1,
  });
  assert.equal(result?.status, "stopped");
  assert.deepEqual(requests, [
    { session_id: "session", challenge: "old" },
    { session_id: "session" },
    { session_id: "session", challenge: "new", ack_command: 8 },
  ]);
});

test("HTTP requests fence project operations and claim and complete verified owner messages", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const client = new HttpDeskGatewayClient({
    baseUrl: "http://localhost:8787",
    token: "test-credential",
    agentName: "Desk Studio",
    productionSessionId: "test-session",
    ownerMessageId: "owner-message",
    fetchImpl: async (input, init) => {
      const url = String(input);
      requests.push({ url, init: init ?? {} });
      if (url.endsWith("/claim")) return Response.json({ message });
      if (url.endsWith("/complete")) return Response.json({ complete: true });
      if (url.endsWith("/production/start")) return Response.json(pong("active", "challenge"));
      return Response.json({
        group_id: "group",
        message_ids: ["reply"],
        status: "recorded",
        sender_name: "Desk Studio",
      });
    },
  });
  await client.startProduction("project", { launch_id: "launch", group_id: "group" });
  assert.deepEqual(await client.claimProductionMessage("project", message.id), message);
  await client.completeProductionMessage("project", message.id, "Em đã tạm dừng.");
  const sent = await client.postGroupMessage("project", "group", { content: "Đang kiểm tra." }, "key");
  assert.equal(sent.message.sender_kind, "agent");
  assert.equal(sent.message.sender_name, "Desk Studio");
  assert.deepEqual(requests.map(({ url }) => new URL(url).pathname), [
    "/api/desk/v1/projects/project/production/start",
    "/api/desk/v1/projects/project/production/messages/owner-message/claim",
    "/api/desk/v1/projects/project/production/messages/owner-message/complete",
    "/api/desk/v1/projects/project/groups/group/messages",
  ]);
  assert.equal(new Headers(requests[0]?.init.headers).get("X-Desk-Agent"), "Desk Studio");
  for (const request of requests) {
    const headers = new Headers(request.init.headers);
    assert.equal(headers.get("X-Desk-Session"), "test-session");
    assert.equal(headers.get("X-Desk-Owner-Message"), "owner-message");
  }
  assert.deepEqual(JSON.parse(String(requests[2]?.init.body)), { text: "Em đã tạm dừng." });
});
