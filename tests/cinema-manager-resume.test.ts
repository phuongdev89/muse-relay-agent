import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { writeManifest } from "../src/manifest.js";
import { SCHEMA_VERSION } from "../src/types.js";
import { resumeProject } from "../src/workflow/recovery.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fixture(startStatus = 200, managerStatus = "running") {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "desk-manager-resume-"));
  await writeManifest(workspaceDir, {
    schemaVersion: SCHEMA_VERSION,
    projectId: "project-1",
    orchestrator: "cinema_manager",
    stateRevision: 1,
    storyboardRevision: 1,
    brief: {
      title: "LED duck",
      topic: "LED duck",
      summary: "Christmas LED duck",
      targetDurationSeconds: 5,
      aspectRatio: "9:16",
      referenceFiles: [],
      createdAt: new Date().toISOString(),
    },
    scenes: [],
    jobs: {},
    assets: {},
    pendingIntents: [],
    idempotency: {},
    groupMessages: [],
    exports: [],
    updatedAt: new Date().toISOString(),
  });
  const calls: string[] = [];
  const client = new HttpDeskGatewayClient({
    baseUrl: "http://relay.invalid",
    token: "test-token",
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname.endsWith("/capabilities")) {
        return jsonResponse({ media: ["image", "video"] });
      }
      if (url.pathname.endsWith("/manager")) {
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init.body)), { action: "start" });
        return startStatus === 200
          ? jsonResponse({ manager: { enabled: 1, status: "running" } })
          : jsonResponse({ code: "submit_frozen", message: "Production is frozen", retryable: false }, startStatus);
      }
      if (url.pathname.endsWith("/jobs") || url.pathname.endsWith("/assets")) {
        return jsonResponse({ jobs: [], items: [] });
      }
      assert.equal(url.pathname, "/api/desk/v1/projects/project-1");
      return jsonResponse({
        project: {
          id: "project-1",
          name: "LED duck",
          orchestrator: "cinema_manager",
          manager: { enabled: 1, status: managerStatus, last_error: managerStatus === "paused" ? "HTTP 422: input rejected by content safety screening" : undefined },
          state_revision: 1,
          state: {
            storyboard: {
              scenes: [{ id: "scene-1", durationSeconds: 5, startPrompt: "Duck", videoPrompt: "Duck glows" }],
            },
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
    },
  });
  return { workspaceDir, client, calls };
}

test("cinema_manager resume starts the shared manager before waiting for jobs", async () => {
  const setup = await fixture();
  try {
    const result = await resumeProject({ ...setup, timeoutMs: 0 });
    assert.equal(setup.calls.filter((call) => call === "POST /api/desk/v1/projects/project-1/manager").length, 1);
    assert.equal(result.timedOut, true);
    assert.equal(setup.calls.some((call) => call.startsWith("POST") && call.endsWith("/jobs")), false);
  } finally {
    await rm(setup.workspaceDir, { recursive: true, force: true });
  }
});

test("cinema_manager sync-only never starts production", async () => {
  const setup = await fixture();
  try {
    const result = await resumeProject({ ...setup, syncOnly: true });
    assert.equal(result.timedOut, false);
    assert.equal(setup.calls.some((call) => call.startsWith("POST")), false);
  } finally {
    await rm(setup.workspaceDir, { recursive: true, force: true });
  }
});

test("cinema_manager resume reports a rejected start instead of silently timing out", async () => {
  const setup = await fixture(503);
  try {
    await assert.rejects(resumeProject({ ...setup, timeoutMs: 0 }), /Production is frozen/);
  } finally {
    await rm(setup.workspaceDir, { recursive: true, force: true });
  }
});

test("cinema_manager resume reports a paused manager while polling", async () => {
  const setup = await fixture(200, "paused");
  try {
    await assert.rejects(resumeProject({ ...setup, timeoutMs: 100 }), /Cinema Manager stopped with status 'paused'.*content safety screening/);
  } finally {
    await rm(setup.workspaceDir, { recursive: true, force: true });
  }
});
