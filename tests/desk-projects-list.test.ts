import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { MockDeskGatewayClient } from "../src/client/mockAdapter.js";

test("desk projects lists projects and init --takeover switches manual/cinema_manager project to desk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "desk-projects-test-"));
  const mockStatePath = path.join(dir, "mock-state.json");
  const wsDir = path.join(dir, "ws-takeover");
  const prevHome = process.env.HOME;
  process.env.HOME = dir;

  try {
    const adapter = new MockDeskGatewayClient({ statePath: mockStatePath });
    const manualProject = await adapter.createProject({
      name: "Manual Ingredients Project",
      topic: "Manual test",
      description: "Created manually",
      aspect_ratio: "16:9",
      studio_type: "ingredients",
      orchestrator: "cinema_manager",
    });

    const listCode = await runCli([
      "projects",
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--tool-id",
      "ingredients",
    ]);
    assert.equal(listCode, 0);

    const listed = await adapter.listProjects({ toolId: "ingredients" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, manualProject.id);
    assert.equal(listed[0]?.orchestrator, "cinema_manager");

    // 6000-char Vietnamese prompt accepted, 6001-char rejected in MockDeskAdapter
    await adapter.putStoryboard(manualProject.id, {
      expected_revision: manualProject.state_revision,
      topic: "Manual test",
      scenes: [
        {
          id: "S01",
          index: 0,
          name: "Scene 1",
          role: "hook",
          duration_seconds: 5,
          start_prompt: "á".repeat(6000),
          video_prompt: "Slow pan",
        },
      ],
    });
    const afterBoard = await adapter.getProject(manualProject.id);
    await assert.rejects(
      () =>
        adapter.reviseScene(manualProject.id, "S01", {
          expected_revision: afterBoard.state_revision,
          start_prompt: "á".repeat(6001),
        }),
      /max 6000 chars/,
    );

    const initCode = await runCli([
      "init",
      "--workspace",
      wsDir,
      "--gateway",
      "mock",
      "--mock-state",
      mockStatePath,
      "--project-id",
      manualProject.id,
      "--takeover",
    ]);
    assert.equal(initCode, 0);

    const updated = await adapter.getProject(manualProject.id);
    assert.equal(updated.orchestrator, "desk");
    assert.equal(updated.id, manualProject.id);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
