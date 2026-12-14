import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GatewayError,
  HttpDeskGatewayClient,
  MockDeskGatewayClient,
  initWorkspace,
  planProject,
  readManifest,
  reconcileProjectSnapshot,
  resumeProject,
  reviseScene,
  reviseScenePrompts,
  syncProjectSnapshot,
  updateManifest,
} from "../src/index.js";
import { CliError } from "../src/commands/context.js";
import { runReviseCommand } from "../src/commands/plan.js";
import { runStatusCommand } from "../src/commands/status.js";

const CLI_DIST = path.resolve(import.meta.dirname, "../dist/cli.js");

async function runCliJson(args: string[]): Promise<{
  exitCode: number;
  json: Record<string, unknown>;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({
          exitCode: code ?? 1,
          json: JSON.parse(stdout) as Record<string, unknown>,
          stdout,
          stderr,
        });
      } catch (err) {
        reject(new Error(`Invalid CLI JSON output (${(err as Error).message}): stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

async function setupPlannedWorkspace(
  tmpDir: string,
  options?: {
    name?: string;
    studioType?: "start_end_frames" | "ingredients";
    withRefFiles?: number;
  },
) {
  const name = options?.name ?? "ws";
  const workspaceDir = path.join(tmpDir, name);
  const statePath = path.join(tmpDir, "mock-state.json");
  const client = new MockDeskGatewayClient({
    statePath,
    useFfmpeg: false,
    pollsToComplete: 1,
  });

  const refFiles: string[] = [];
  if (options?.withRefFiles) {
    await mkdir(path.join(workspaceDir, "refs"), { recursive: true });
    for (let i = 0; i < options.withRefFiles; i += 1) {
      const rel = `refs/ref-${i + 1}.png`;
      await writeFile(path.join(workspaceDir, rel), Buffer.from(`fake-png-${i + 1}`));
      refFiles.push(rel);
    }
  }

  await initWorkspace(workspaceDir, {
    title: "Lantern Valley",
    topic: "Lantern spirit guiding a fox",
    summary: "Two-scene production test",
    targetDurationSeconds: 16,
    aspectRatio: "16:9",
    ...(options?.studioType ? { studioType: options.studioType } : {}),
    referenceFiles: refFiles,
    createdAt: new Date().toISOString(),
  });

  const project = await client.createProject({
    name: "Lantern Valley",
    topic: "Lantern spirit guiding a fox",
    ...(options?.studioType ? { studio_type: options.studioType } : {}),
  });
  await reconcileProjectSnapshot(workspaceDir, project);

  const scenesFile = path.join(tmpDir, `${name}-scenes.json`);
  await writeFile(
    scenesFile,
    JSON.stringify({
      assets: [
        {
          id: "char-fox",
          name: "Red Fox",
          kind: "character",
          prompt: "Small red fox with emerald scarf",
          uses_character_ref: true,
        },
      ],
      dependency_explanation: "Two sequential 8s scenes preserving fox scale and lighting.",
      scenes: [
        {
          id: "scene-1",
          name: "Misty Awakening",
          role: "hook",
          duration_seconds: 8,
          editorial_trim_notes: "Initial scene-1 continuity note",
          start_prompt: "S1 start prompt v1",
          end_prompt: "S1 end prompt v1",
          video_prompt: "S1 video prompt v1",
          scale_anchor_desc: "Fox is knee-high to lantern",
          state_change: "Cool dusk to warm amber",
        },
        {
          id: "scene-2",
          name: "Stepping Stones",
          role: "reward",
          duration_seconds: 8,
          editorial_trim_notes: "Initial scene-2 continuity note",
          start_prompt: "S2 start prompt v1",
          end_prompt: "S2 end prompt v1",
          video_prompt: "S2 video prompt v1",
          scale_anchor_desc: "Stepping stones span creek",
          state_change: "Fox crosses creek safely",
        },
      ],
    }),
  );

  const plan = await planProject({
    workspaceDir,
    client,
    scenesFile,
  });

  return { workspaceDir, statePath, client, project, plan };
}

test("desk revise preserves legacy prompt flags, reviseScenePrompts compatibility, and computes exact nodesToRetry", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-legacy-"));
  try {
    const { workspaceDir, statePath, client } = await setupPlannedWorkspace(tmp);
    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    // Legacy programmatic alias `reviseScenePrompts`
    const aliasRes = await reviseScenePrompts(workspaceDir, client, "scene-1", {
      start_prompt: "S1 start prompt v2",
    });
    assert.equal(aliasRes.scene.start_prompt, "S1 start prompt v2");
    assert.equal(aliasRes.manifest.scenes[0]?.startPrompt, "S1 start prompt v2");
    assert.equal(aliasRes.manifest.scenes[1]?.startPrompt, "S2 start prompt v1");

    // CLI `--end-prompt` -> nodesToRetry = ["end", "video"]
    const endRes = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--end-prompt", "S1 end prompt v2"]);
    assert.equal(endRes.exitCode, 0, JSON.stringify(endRes.json));
    assert.equal(endRes.json.sceneId, "scene-1");
    assert.deepEqual(endRes.json.changedFields, ["end_prompt"]);
    assert.deepEqual(endRes.json.nodesToRetry, ["end", "video"]);
    assert.equal(endRes.json.noop, false);

    // CLI `--video-prompt` -> nodesToRetry = ["video"]
    const vidRes = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--video-prompt", "S1 video prompt v2"]);
    assert.equal(vidRes.exitCode, 0, JSON.stringify(vidRes.json));
    assert.deepEqual(vidRes.json.changedFields, ["video_prompt"]);
    assert.deepEqual(vidRes.json.nodesToRetry, ["video"]);

    // CLI `--start-prompt` -> nodesToRetry = ["start", "end", "video"]
    const startRes = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--start-prompt", "S1 start prompt v3"]);
    assert.equal(startRes.exitCode, 0, JSON.stringify(startRes.json));
    assert.deepEqual(startRes.json.changedFields, ["start_prompt"]);
    assert.deepEqual(startRes.json.nodesToRetry, ["start", "end", "video"]);

    // Verify empty/whitespace prompts, add-ref, remove-ref, and missing edit flags fail with invalid_arguments
    for (const badArgs of [
      ["revise", ...cliBase, "--scene", "scene-1"],
      ["revise", ...cliBase, "--scene", "scene-1", "--expected-revision", "1"],
      ["revise", ...cliBase, "--scene", "scene-1", "--start-prompt", ""],
      ["revise", ...cliBase, "--scene", "scene-1", "--end-prompt", "   "],
      ["revise", ...cliBase, "--scene", "scene-1", "--video-prompt", ""],
      ["revise", ...cliBase, "--scene", "scene-1", "--add-ref", ""],
      ["revise", ...cliBase, "--scene", "scene-1", "--remove-ref", "  "],
    ]) {
      const bad = await runCliJson(badArgs);
      assert.equal(bad.exitCode, 1, `Expected error for ${badArgs.join(" ")}`);
      assert.equal((bad.json.error as { code?: string }).code, "invalid_arguments");
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise supports --reference-asset-ids (replace, dedupe, clear ''), --add-ref, --remove-ref, --clear-refs, and conflict checks", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-refs-"));
  try {
    const { workspaceDir, statePath, client, project } = await setupPlannedWorkspace(tmp, {
      withRefFiles: 2,
    });
    const uploadedExtra = await client.uploadAsset(project.id, {
      kind: "reference",
      filename: "extra.png",
      content_type: "image/png",
      content_base64: Buffer.from("extra-png").toString("base64"),
    });
    const manifestBefore = await readManifest(workspaceDir);
    const [ref1, ref2] = manifestBefore.scenes[0]!.referenceAssetIds;
    assert.ok(ref1 && ref2);
    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    // Conflicting CLI flag combinations fail early
    for (const conflictArgs of [
      ["revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", ref1, "--clear-refs"],
      ["revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", ref1, "--add-ref", ref2],
      ["revise", ...cliBase, "--scene", "scene-1", "--clear-refs", "--remove-ref", ref1],
      ["revise", ...cliBase, "--scene", "scene-1", "--add-ref", ref1, "--remove-ref", ref1],
      ["revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", `${ref1},,${ref2}`],
      ["revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", `,${ref1}`],
    ]) {
      const res = await runCliJson(conflictArgs);
      assert.equal(res.exitCode, 1, `Expected conflict error for ${conflictArgs.join(" ")}`);
      assert.equal((res.json.error as { code?: string }).code, "invalid_arguments");
    }

    // Replace with reversed order + duplicate -> preserves order and deduplicates
    const replaceRes = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1",
      "--reference-asset-ids", `${uploadedExtra.id},${ref1},${uploadedExtra.id}`,
    ]);
    assert.equal(replaceRes.exitCode, 0, JSON.stringify(replaceRes.json));
    assert.deepEqual((replaceRes.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, [
      uploadedExtra.id,
      ref1,
    ]);
    assert.deepEqual(replaceRes.json.changedFields, ["reference_asset_ids"]);
    assert.deepEqual(replaceRes.json.nodesToRetry, ["start", "end", "video"]);

    // Clear with --reference-asset-ids ""
    const clearCsvRes = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", "",
    ]);
    assert.equal(clearCsvRes.exitCode, 0, JSON.stringify(clearCsvRes.json));
    assert.deepEqual((clearCsvRes.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, []);
    assert.deepEqual((await readManifest(workspaceDir)).scenes[0]?.referenceAssetIds, []);

    // Repeatable --add-ref preserves order and deduplicates
    const addRes = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1",
      "--add-ref", ref2, "--add-ref", ref1, "--add-ref", ref2,
    ]);
    assert.equal(addRes.exitCode, 0, JSON.stringify(addRes.json));
    assert.deepEqual((addRes.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, [ref2, ref1]);

    // No-op when adding already present ref -> stateRevision unchanged, noop=true
    const revBeforeNoop = addRes.json.stateRevision;
    const noopAdd = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--add-ref", ref1,
    ]);
    assert.equal(noopAdd.exitCode, 0, JSON.stringify(noopAdd.json));
    assert.equal(noopAdd.json.noop, true);
    assert.deepEqual(noopAdd.json.changedFields, []);
    assert.deepEqual(noopAdd.json.nodesToRetry, []);
    assert.equal(noopAdd.json.stateRevision, revBeforeNoop);

    // Exceeding start_end_frames ref limit (2) fails with 400 reference_asset_limit_exceeded
    const limitFail = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--add-ref", uploadedExtra.id,
    ]);
    assert.equal(limitFail.exitCode, 1);
    assert.equal((limitFail.json.error as { code?: string }).code, "reference_asset_limit_exceeded");

    // --remove-ref removes ref2, keeps ref1
    const removeRes = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--remove-ref", ref2,
    ]);
    assert.equal(removeRes.exitCode, 0, JSON.stringify(removeRes.json));
    assert.deepEqual((removeRes.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, [ref1]);

    // Removing non-present valid asset is a no-op
    const noopRemove = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--remove-ref", uploadedExtra.id,
    ]);
    assert.equal(noopRemove.exitCode, 0);
    assert.equal(noopRemove.json.noop, true);
    assert.equal(noopRemove.json.stateRevision, removeRes.json.stateRevision);

    // --clear-refs clears remaining refs; second --clear-refs is a no-op
    const clearBoolRes = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--clear-refs"]);
    assert.equal(clearBoolRes.exitCode, 0);
    assert.deepEqual((clearBoolRes.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, []);

    const clearBoolNoop = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--clear-refs"]);
    assert.equal(clearBoolNoop.exitCode, 0);
    assert.equal(clearBoolNoop.json.noop, true);

    // scene-2 kept its original references untouched
    assert.deepEqual((await readManifest(workspaceDir)).scenes[1]?.referenceAssetIds, [ref1, ref2]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ingredients studio_type allows up to 5 refs and sets nodesToRetry=['video'] on reference changes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-ing-"));
  try {
    const { workspaceDir, statePath, client, project } = await setupPlannedWorkspace(tmp, {
      studioType: "ingredients",
    });
    const uploadedIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const a = await client.uploadAsset(project.id, {
        kind: "reference",
        filename: `ing-${i}.png`,
        content_type: "image/png",
        content_base64: Buffer.from(`ing-${i}`).toString("base64"),
      });
      uploadedIds.push(a.id);
    }
    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    // 5 refs succeed and nodesToRetry is ["video"] (not start/end)
    const ok5 = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--reference-asset-ids", uploadedIds.slice(0, 5).join(","),
    ]);
    assert.equal(ok5.exitCode, 0, JSON.stringify(ok5.json));
    assert.deepEqual(ok5.json.nodesToRetry, ["video"]);

    // 6 refs rejected with reference_asset_limit_exceeded
    const fail6 = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--add-ref", uploadedIds[5]!,
    ]);
    assert.equal(fail6.exitCode, 1);
    assert.equal((fail6.json.error as { code?: string }).code, "reference_asset_limit_exceeded");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise validates --duration-seconds and --continuity-notes (set & clear '')", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-dur-notes-"));
  try {
    const { workspaceDir, statePath } = await setupPlannedWorkspace(tmp);
    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    // Valid supported duration (6s in mock [4,5,6,8])
    const durOk = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--duration-seconds", "6"]);
    assert.equal(durOk.exitCode, 0, JSON.stringify(durOk.json));
    assert.equal((durOk.json.scene as { duration_seconds: number }).duration_seconds, 6);
    assert.equal(durOk.json.totalDurationSeconds, 14);
    assert.deepEqual(durOk.json.changedFields, ["duration_seconds"]);
    assert.deepEqual(durOk.json.nodesToRetry, ["video"]);

    const scriptAfterDur = await readFile(path.join(workspaceDir, "storyboard/script.md"), "utf8");
    assert.match(scriptAfterDur, /0s-6s \/ 6s/);
    assert.match(scriptAfterDur, /6s-14s \/ 8s/);

    // Invalid durations: non-integer, out of 4..10, and 10 (unsupported by mock capabilities [4,5,6,8])
    for (const badDur of ["6.5", "abc", "3", "11", "10"]) {
      const badRes = await runCliJson(["revise", ...cliBase, "--scene", "scene-1", "--duration-seconds", badDur]);
      assert.equal(badRes.exitCode, 1, `Expected failure for --duration-seconds ${badDur}`);
      assert.equal((badRes.json.error as { code?: string }).code, "invalid_arguments");
    }

    // Set continuity notes -> nodesToRetry: []
    const noteSet = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--continuity-notes", "Updated fox scarf continuity",
    ]);
    assert.equal(noteSet.exitCode, 0, JSON.stringify(noteSet.json));
    assert.deepEqual(noteSet.json.changedFields, ["continuity_notes"]);
    assert.deepEqual(noteSet.json.nodesToRetry, []);
    assert.equal((noteSet.json.scene as { editorial_trim_notes?: string }).editorial_trim_notes, "Updated fox scarf continuity");
    assert.match(await readFile(path.join(workspaceDir, "storyboard/script.md"), "utf8"), /Updated fox scarf continuity/);

    // Clear continuity notes with ""
    const noteClear = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--continuity-notes", "",
    ]);
    assert.equal(noteClear.exitCode, 0, JSON.stringify(noteClear.json));
    assert.deepEqual(noteClear.json.changedFields, ["continuity_notes"]);
    assert.deepEqual(noteClear.json.nodesToRetry, []);
    assert.equal((noteClear.json.scene as { editorial_trim_notes?: string }).editorial_trim_notes, undefined);
    assert.equal((await readManifest(workspaceDir)).scenes[0]?.editorialTrimNotes, undefined);
    assert.doesNotMatch(await readFile(path.join(workspaceDir, "storyboard/script.md"), "utf8"), /Updated fox scarf continuity/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise accepts output asset from another scene in same project, rejects cross-project asset (404), invalid asset ID (400), and unknown scene (404)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-assets-"));
  try {
    const { workspaceDir, statePath, client, project } = await setupPlannedWorkspace(tmp);
    // Run keyframes on scene-1 so scene-1 produces output assets in THIS project
    await resumeProject({ workspaceDir, client, keyframesOnly: true, pollIntervalMs: 10 });
    const mAfterRun = await readManifest(workspaceDir);
    const scene1StartAsset = Object.values(mAfterRun.assets).find(
      (a) => a.sceneId === "scene-1" && a.kind === "image",
    );
    assert.ok(scene1StartAsset);

    // Create a DIFFERENT project with its own asset
    const otherProj = await client.createProject({ name: "Other Project", topic: "Other" });
    const otherAsset = await client.uploadAsset(otherProj.id, {
      kind: "reference",
      filename: "other.png",
      content_type: "image/png",
      content_base64: Buffer.from("other").toString("base64"),
    });

    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    // Output asset from scene-1 attached to scene-2 succeeds
    const crossSceneOk = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-2", "--add-ref", scene1StartAsset.assetId,
    ]);
    assert.equal(crossSceneOk.exitCode, 0, JSON.stringify(crossSceneOk.json));
    assert.deepEqual((crossSceneOk.json.scene as { reference_asset_ids: string[] }).reference_asset_ids, [
      scene1StartAsset.assetId,
    ]);

    // Asset from different project rejected with 404 asset_not_found
    const crossProjectFail = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-2", "--add-ref", otherAsset.id,
    ]);
    assert.equal(crossProjectFail.exitCode, 1);
    assert.equal((crossProjectFail.json.error as { status?: number; code?: string }).status, 404);
    assert.equal((crossProjectFail.json.error as { code?: string }).code, "asset_not_found");

    // Unknown valid UUID rejected with 404 asset_not_found
    const unknownUuidFail = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-2", "--add-ref", randomUUID(),
    ]);
    assert.equal(unknownUuidFail.exitCode, 1);
    assert.equal((unknownUuidFail.json.error as { status?: number; code?: string }).status, 404);
    assert.equal((unknownUuidFail.json.error as { code?: string }).code, "asset_not_found");

    // Malformed asset ID rejected with 400 invalid_asset_id
    const invalidIdFail = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-2", "--add-ref", "not-a-valid-uuid",
    ]);
    assert.equal(invalidIdFail.exitCode, 1);
    assert.equal((invalidIdFail.json.error as { status?: number; code?: string }).status, 400);
    assert.equal((invalidIdFail.json.error as { code?: string }).code, "invalid_asset_id");

    // Unknown scene rejected with 404 scene_not_found
    const unknownSceneFail = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-999", "--start-prompt", "Does not exist",
    ]);
    assert.equal(unknownSceneFail.exitCode, 1);
    assert.equal((unknownSceneFail.json.error as { status?: number; code?: string }).status, 404);
    assert.equal((unknownSceneFail.json.error as { code?: string }).code, "scene_not_found");
    assert.equal((await client.getProject(project.id)).scenes.length, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise enforces stale revision (409), local divergence detection, concurrent serialization, and Gateway error preservation", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-concurrency-"));
  try {
    const { workspaceDir, statePath, client, project } = await setupPlannedWorkspace(tmp);
    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];

    const manifestBefore = await readFile(path.join(workspaceDir, "project.json"), "utf8");
    const sbBefore = await readFile(path.join(workspaceDir, "storyboard/storyboard.json"), "utf8");
    const scriptBefore = await readFile(path.join(workspaceDir, "storyboard/script.md"), "utf8");

    // Stale explicit --expected-revision fails with 409 and leaves local files untouched
    const staleExplicit = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-1", "--start-prompt", "Stale attempt", "--expected-revision", "999",
    ]);
    assert.equal(staleExplicit.exitCode, 1);
    assert.equal((staleExplicit.json.error as { status?: number; code?: string }).status, 409);
    assert.equal((staleExplicit.json.error as { code?: string }).code, "revision_conflict");
    assert.equal(await readFile(path.join(workspaceDir, "project.json"), "utf8"), manifestBefore);
    assert.equal(await readFile(path.join(workspaceDir, "storyboard/storyboard.json"), "utf8"), sbBefore);
    assert.equal(await readFile(path.join(workspaceDir, "storyboard/script.md"), "utf8"), scriptBefore);

    // Concurrent client calls with same expected_revision: exactly one succeeds, one fails with 409
    const currentRev = (await client.getProject(project.id)).state_revision;
    const [c1, c2] = await Promise.allSettled([
      client.reviseScene(project.id, "scene-1", {
        expected_revision: currentRev,
        video_prompt: "Concurrent edit A",
      }),
      client.reviseScene(project.id, "scene-1", {
        expected_revision: currentRev,
        video_prompt: "Concurrent edit B",
      }),
    ]);
    const fulfilled = [c1, c2].filter((r) => r.status === "fulfilled");
    const rejected = [c1, c2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof GatewayError);
    assert.equal((rejected[0]!.reason as GatewayError).status, 409);
    assert.equal((rejected[0]!.reason as GatewayError).code, "revision_conflict");

    // Because remote storyboard changed outside this workspace, CLI revise without --expected-revision catches divergence (409)
    const divergedCli = await runCliJson([
      "revise", ...cliBase, "--scene", "scene-2", "--start-prompt", "Local blind overwrite attempt",
    ]);
    assert.equal(divergedCli.exitCode, 1);
    assert.equal((divergedCli.json.error as { status?: number; code?: string }).status, 409);
    assert.equal((divergedCli.json.error as { code?: string }).code, "revision_conflict");
    assert.match(String((divergedCli.json.error as { message?: string }).message), /desk status --sync/);

    // Local files remain completely unchanged after 409
    assert.equal(await readFile(path.join(workspaceDir, "project.json"), "utf8"), manifestBefore);
    assert.equal(await readFile(path.join(workspaceDir, "storyboard/storyboard.json"), "utf8"), sbBefore);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise never re-uploads files, never calls putStoryboard, never auto-retries, and HttpDeskGatewayClient maps response cleanly", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-http-"));
  let capturedPatchBody: Record<string, unknown> | null = null;
  let putStoryboardCalled = false;
  let uploadCalled = false;
  let createJobCalled = false;

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url === "/api/desk/v1/projects/proj_http_1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          project: {
            id: "proj_http_1",
            name: "HTTP Revise",
            orchestrator: "desk",
            state_revision: 2,
            created_at: "2026-12-14T00:00:00.000Z",
            updated_at: "2026-12-14T00:01:00.000Z",
            state: {
              topic: "HTTP Topic",
              storyboard: {
                topic: "HTTP Topic",
                totalDurationSeconds: 16,
                scenes: [
                  {
                    id: "scene-1",
                    nameVi: "Scene 1",
                    role: "hook",
                    durationSeconds: 8,
                    startPrompt: "S1s",
                    endPrompt: "S1e",
                    videoPrompt: "S1v",
                  },
                  {
                    id: "scene-2",
                    nameVi: "Scene 2",
                    role: "reward",
                    durationSeconds: 8,
                    startPrompt: "S2s",
                    endPrompt: "S2e",
                    videoPrompt: "S2v",
                  },
                ],
              },
            },
          },
        }),
      );
      return;
    }

    if (req.method === "PATCH" && url === "/api/desk/v1/projects/proj_http_1/scenes/scene-1") {
      capturedPatchBody = JSON.parse(bodyText) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          scene_id: "scene-1",
          changed_fields: ["video_prompt", "continuity_notes"],
          nodes_to_retry: ["video"],
          total_duration_seconds: 16,
          state_revision: 3,
          storyboard_revision: 3,
          updated_at: "2026-12-14T00:02:00.000Z",
          project: {
            id: "proj_http_1",
            name: "HTTP Revise",
            orchestrator: "desk",
            state_revision: 3,
            created_at: "2026-12-14T00:00:00.000Z",
            updated_at: "2026-12-14T00:02:00.000Z",
            state: {
              topic: "HTTP Topic",
              storyboard: {
                topic: "HTTP Topic",
                totalDurationSeconds: 16,
                scenes: [
                  {
                    id: "scene-1",
                    nameVi: "Scene 1",
                    role: "hook",
                    durationSeconds: 8,
                    startPrompt: "S1s",
                    endPrompt: "S1e",
                    videoPrompt: "S1v revised over HTTP",
                    editorialTrimNotes: "HTTP note",
                    referenceAssetIds: [],
                  },
                  {
                    id: "scene-2",
                    nameVi: "Scene 2",
                    role: "reward",
                    durationSeconds: 8,
                    startPrompt: "S2s",
                    endPrompt: "S2e",
                    videoPrompt: "S2v",
                  },
                ],
              },
            },
          },
        }),
      );
      return;
    }

    if (req.method === "PUT" && url.includes("/storyboard")) putStoryboardCalled = true;
    if (req.method === "POST" && url.includes("/assets")) uploadCalled = true;
    if (req.method === "POST" && url.includes("/jobs")) createJobCalled = true;

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", message: `Unhandled ${req.method} ${url}`, retryable: false }));
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const httpClient = new HttpDeskGatewayClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "sk-desk-test",
    });

    const workspaceDir = path.join(tmp, "ws");
    await initWorkspace(workspaceDir, {
      title: "HTTP Revise",
      topic: "HTTP Topic",
      summary: "HTTP revise test",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: ["refs/local-only.png"],
      createdAt: new Date().toISOString(),
    }).catch(() => undefined);
    // Create workspace properly with refs/local-only.png present
    await rm(workspaceDir, { recursive: true, force: true });
    await mkdir(path.join(workspaceDir, "refs"), { recursive: true });
    await writeFile(path.join(workspaceDir, "refs/local-only.png"), Buffer.from("should-not-upload"));
    await initWorkspace(workspaceDir, {
      title: "HTTP Revise",
      topic: "HTTP Topic",
      summary: "HTTP revise test",
      targetDurationSeconds: 16,
      aspectRatio: "16:9",
      referenceFiles: ["refs/local-only.png"],
      createdAt: new Date().toISOString(),
    });
    const initialSnap = await httpClient.getProject("proj_http_1");
    await reconcileProjectSnapshot(workspaceDir, initialSnap);

    const res = await reviseScene({
      workspaceDir,
      client: httpClient,
      sceneId: "scene-1",
      video_prompt: "S1v revised over HTTP",
      continuity_notes: "HTTP note",
    });

    assert.equal(putStoryboardCalled, false);
    assert.equal(uploadCalled, false);
    assert.equal(createJobCalled, false);
    assert.deepEqual(capturedPatchBody, {
      expected_revision: 2,
      video_prompt: "S1v revised over HTTP",
      continuity_notes: "HTTP note",
    });
    assert.equal(res.scene.video_prompt, "S1v revised over HTTP");
    assert.equal(res.scene.editorial_trim_notes, "HTTP note");
    assert.deepEqual(res.changedFields, ["video_prompt", "continuity_notes"]);
    assert.deepEqual(res.nodesToRetry, ["video"]);
    assert.equal(res.manifest.stateRevision, 3);
    assert.equal(Object.keys(res.manifest.jobs).length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test("local write failure rolls back project.json & storyboard/* atomically with local_sync_required, and desk status --sync recovers both", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-rollback-"));
  const workspaceDir = path.join(tmp, "ws");
  const storyboardDir = path.join(workspaceDir, "storyboard");
  try {
    const setup = await setupPlannedWorkspace(tmp);
    const { statePath, client } = setup;

    const preManifest = await readFile(path.join(workspaceDir, "project.json"), "utf8");
    const preSb = await readFile(path.join(storyboardDir, "storyboard.json"), "utf8");
    const preScript = await readFile(path.join(storyboardDir, "script.md"), "utf8");
    const preChars = await readFile(path.join(storyboardDir, "characters.md"), "utf8");

    // Force local write failure inside storyboard/ AFTER reconcileSceneRevision succeeds on project.json
    await chmod(storyboardDir, 0o555);

    let caughtErr: unknown;
    try {
      await reviseScene({
        workspaceDir,
        client,
        sceneId: "scene-1",
        video_prompt: "S1 video updated before disk fail",
      });
    } catch (err) {
      caughtErr = err;
    } finally {
      await chmod(storyboardDir, 0o755);
    }

    assert.ok(caughtErr instanceof CliError);
    assert.equal(caughtErr.code, "local_sync_required");
    assert.match(caughtErr.message, /desk status --sync/);

    // project.json & all 3 storyboard/* files must match exact pre-revise contents
    assert.equal(await readFile(path.join(workspaceDir, "project.json"), "utf8"), preManifest);
    assert.equal(await readFile(path.join(storyboardDir, "storyboard.json"), "utf8"), preSb);
    assert.equal(await readFile(path.join(storyboardDir, "script.md"), "utf8"), preScript);
    assert.equal(await readFile(path.join(storyboardDir, "characters.md"), "utf8"), preChars);

    // Gateway DID receive the update
    const remote = await client.getProject(setup.project.id);
    assert.equal(remote.scenes[0]?.video_prompt, "S1 video updated before disk fail");

    // `desk status --sync` recovers BOTH project.json and storyboard/*
    const syncOut = await runStatusCommand([
      "--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath, "--sync",
    ]);
    assert.equal(syncOut.synced, true);
    assert.equal(syncOut.stateRevision, remote.state_revision);

    const recoveredManifest = await readManifest(workspaceDir);
    assert.equal(recoveredManifest.scenes[0]?.videoPrompt, "S1 video updated before disk fail");
    const recoveredSb = JSON.parse(await readFile(path.join(storyboardDir, "storyboard.json"), "utf8")) as {
      scenes: Array<{ id: string; video_prompt: string }>;
    };
    assert.equal(recoveredSb.scenes[0]?.video_prompt, "S1 video updated before disk fail");
    assert.match(await readFile(path.join(storyboardDir, "script.md"), "utf8"), /S1 video updated before disk fail/);
  } finally {
    await chmod(storyboardDir, 0o755).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise preserves legacy storyboard.json shapes (put_request + camelCase, root array) and keeps other scenes, jobs, and selections intact", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "desk-revise-legacy-sb-"));
  try {
    const { workspaceDir, statePath, client } = await setupPlannedWorkspace(tmp);

    // Populate jobs, media paths, and selections on both scene-1 and scene-2
    await updateManifest(workspaceDir, (cur) => ({
      ...cur,
      jobs: {
        job_s1_start: {
          jobId: "job_s1_start",
          projectId: cur.projectId!,
          sceneId: "scene-1",
          jobType: "image",
          nodeType: "start",
          idempotencyKey: "k1",
          status: "succeeded",
          cancelRequested: false,
          assetIds: ["asset_s1_start"],
          errorCode: null,
          errorMessage: null,
          retryable: false,
          assignedAgent: { id: "agent-visual-01", name: "Visual Agent" },
          createdAt: "2026-12-14T00:00:00.000Z",
          updatedAt: "2026-12-14T00:01:00.000Z",
          startedAt: null,
          completedAt: "2026-12-14T00:01:00.000Z",
        },
      },
      scenes: cur.scenes.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              startImagePath: "assets/scene-1/start.png",
              startSelectedJobId: "job_s1_start",
              startSelectedRoundJobIds: ["job_s1_start"],
              endImagePath: "assets/scene-1/end.png",
              endSelectedJobId: "job_s1_end",
              videoPath: "assets/scene-1/video.mp4",
              videoSelectedJobId: "job_s1_vid",
              imageCount: 4,
              videoCount: 2,
              status: "ready" as const,
            }
          : {
              ...s,
              startImagePath: "assets/scene-2/start.png",
              startSelectedJobId: "job_s2_start",
              videoPath: "assets/scene-2/video.mp4",
              videoSelectedJobId: "job_s2_vid",
              videoSelectedRoundJobIds: ["job_s2_vid"],
              imageCount: 3,
              videoCount: 1,
              status: "ready" as const,
            },
      ),
    }));

    // Write a legacy `put_request` storyboard.json with camelCase scene keys + extra metadata
    const legacyPutReqSb = {
      put_request: {
        expected_revision: 0,
        topic: "Legacy Topic",
        category: "custom-cat",
        total_duration_seconds: 16,
        dependency_explanation: "Keep me intact",
        assets: [{ id: "char-fox", name: "Fox", kind: "character", prompt: "Red fox" }],
        scenes: [
          {
            id: "scene-1",
            nameVi: "Cảnh 1",
            role: "hook",
            durationSeconds: 8,
            editorialTrimNotes: "Old note",
            startPrompt: "S1 start prompt v1",
            endPrompt: "S1 end prompt v1",
            videoPrompt: "S1 video prompt v1",
            customTag: "keep-tag-1",
          },
          {
            id: "scene-2",
            nameVi: "Cảnh 2",
            role: "reward",
            durationSeconds: 8,
            editorialTrimNotes: "Initial scene-2 continuity note",
            startPrompt: "S2 start prompt v1",
            endPrompt: "S2 end prompt v1",
            videoPrompt: "S2 video prompt v1",
            customTag: "keep-tag-2",
          },
        ],
      },
      extraRootMeta: "preserve-me",
    };
    const sbPath = path.join(workspaceDir, "storyboard/storyboard.json");
    await writeFile(sbPath, JSON.stringify(legacyPutReqSb, null, 2));

    const cliBase = ["--workspace", workspaceDir, "--gateway", "mock", "--mock-state", statePath];
    const res1 = await runReviseCommand([
      ...cliBase, "--scene", "scene-1", "--duration-seconds", "5", "--video-prompt", "S1 video legacy updated",
    ]);
    assert.equal(res1.sceneId, "scene-1");

    // Verify legacy put_request wrapper & camelCase keys & extra fields preserved
    const updatedLegacySb = JSON.parse(await readFile(sbPath, "utf8")) as {
      extraRootMeta: string;
      put_request: {
        category: string;
        dependency_explanation: string;
        total_duration_seconds: number;
        scenes: Array<Record<string, unknown>>;
      };
    };
    assert.equal(updatedLegacySb.extraRootMeta, "preserve-me");
    assert.equal(updatedLegacySb.put_request.category, "custom-cat");
    assert.equal(updatedLegacySb.put_request.dependency_explanation, "Keep me intact");
    assert.equal(updatedLegacySb.put_request.total_duration_seconds, 13);
    assert.equal(updatedLegacySb.put_request.scenes[0]?.videoPrompt, "S1 video legacy updated");
    assert.equal(updatedLegacySb.put_request.scenes[0]?.durationSeconds, 5);
    assert.equal(updatedLegacySb.put_request.scenes[0]?.customTag, "keep-tag-1");
    assert.equal(updatedLegacySb.put_request.scenes[1]?.videoPrompt, "S2 video prompt v1");
    assert.equal(updatedLegacySb.put_request.scenes[1]?.customTag, "keep-tag-2");

    // Verify manifest preserved ALL jobs, scene order, scene-2, and all selections/paths/counts/status
    const manifestAfter = await readManifest(workspaceDir);
    assert.equal(Object.keys(manifestAfter.jobs).length, 1);
    assert.equal(manifestAfter.scenes.map((s) => s.id).join(","), "scene-1,scene-2");
    assert.equal(manifestAfter.scenes[0]?.startImagePath, "assets/scene-1/start.png");
    assert.equal(manifestAfter.scenes[0]?.startSelectedJobId, "job_s1_start");
    assert.deepEqual(manifestAfter.scenes[0]?.startSelectedRoundJobIds, ["job_s1_start"]);
    assert.equal(manifestAfter.scenes[0]?.endImagePath, "assets/scene-1/end.png");
    assert.equal(manifestAfter.scenes[0]?.videoPath, "assets/scene-1/video.mp4");
    assert.equal(manifestAfter.scenes[0]?.imageCount, 4);
    assert.equal(manifestAfter.scenes[0]?.videoCount, 2);
    assert.equal(manifestAfter.scenes[0]?.status, "ready");
    assert.equal(manifestAfter.scenes[1]?.startImagePath, "assets/scene-2/start.png");
    assert.equal(manifestAfter.scenes[1]?.videoSelectedJobId, "job_s2_vid");
    assert.deepEqual(manifestAfter.scenes[1]?.videoSelectedRoundJobIds, ["job_s2_vid"]);
    assert.equal(manifestAfter.scenes[1]?.durationSeconds, 8);
    assert.equal(manifestAfter.scenes[1]?.status, "ready");

    // Also verify root array storyboard.json shape
    await writeFile(sbPath, JSON.stringify(legacyPutReqSb.put_request.scenes, null, 2));
    await runReviseCommand([...cliBase, "--scene", "scene-1", "--start-prompt", "S1 root array start"]);
    const updatedRootArr = JSON.parse(await readFile(sbPath, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(updatedRootArr), true);
    assert.equal(updatedRootArr[0]?.startPrompt, "S1 root array start");
    assert.equal(updatedRootArr[1]?.startPrompt, "S2 start prompt v1");

    // Verify zero auto-retry jobs were created on Gateway
    const remoteJobs = await client.listJobs(manifestAfter.projectId!);
    assert.equal(remoteJobs.items.length, 0);

    // Verify `syncProjectSnapshot` also keeps legacy root-array storyboard synced
    await syncProjectSnapshot({ workspaceDir, client, downloadSucceededAssets: false });
    const syncedArr = JSON.parse(await readFile(sbPath, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(syncedArr[0]?.startPrompt, "S1 root array start");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("desk revise --help and top-level --help include all new revise flags", async () => {
  const reviseHelp = await runCliJson(["revise", "--help"]);
  assert.equal(reviseHelp.exitCode, 0);
  const usage = String(reviseHelp.json.usage ?? "");
  for (const flag of [
    "--scene",
    "--start-prompt",
    "--end-prompt",
    "--video-prompt",
    "--duration-seconds",
    "--continuity-notes",
    "--reference-asset-ids",
    "--add-ref",
    "--remove-ref",
    "--clear-refs",
    "--expected-revision",
  ]) {
    assert.ok(usage.includes(flag), `revise --help missing ${flag}`);
  }

  const topHelp = await runCliJson(["--help"]);
  assert.equal(topHelp.exitCode, 0);
  const commands = topHelp.json.commands as Record<string, string>;
  assert.match(commands.revise ?? "", /--duration-seconds/);
  assert.match(commands.revise ?? "", /--reference-asset-ids/);
});
