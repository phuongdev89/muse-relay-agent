import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";
import { writeManifest } from "../src/manifest.js";
import { SCHEMA_VERSION } from "../src/types.js";
import { syncProjectSnapshot } from "../src/workflow/recovery.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeTinyMp4(tmpDir: string, name: string): { bytes: Buffer; sha256: string } {
  const outPath = path.join(tmpDir, name);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:d=0.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { stdio: "ignore" },
  );
  // Read synchronously via fs
  const bytes = fsSync.readFileSync(outPath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

test("syncProjectSnapshot follows canonical scene.video.file_path and clears videoPath when Canvas unselects clip", async () => {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "muse-sync-video-"));
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "muse-sync-fixtures-"));

  try {
    const clipA = makeTinyMp4(fixtureDir, "clip-a.mp4");
    const clipB = makeTinyMp4(fixtureDir, "clip-b.mp4");

    await writeManifest(workspaceDir, {
      schemaVersion: SCHEMA_VERSION,
      projectId: "proj-1",
      orchestrator: "cinema_manager",
      stateRevision: 1,
      storyboardRevision: 1,
      brief: {
        title: "Test",
        topic: "Test",
        summary: "Test",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        referenceFiles: [],
        createdAt: "2026-01-01T00:00:00Z",
      },
      scenes: [],
      jobs: {},
      assets: {},
      pendingIntents: [],
      idempotency: {},
      groupMessages: [],
      exports: [],
      updatedAt: "2026-01-01T00:00:00Z",
    });

    let currentFilePath: string | null = "outputs/scene-0/clip-a-canonical.mp4";

    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.endsWith("/capabilities")) {
        return jsonResponse({
          api_version: "1.0.0",
          can_create_projects: true,
          orchestrators: ["cinema_manager"],
          media: ["image", "video"],
        });
      }

      if (url.endsWith("/projects/proj-1")) {
        return jsonResponse({
          project: {
            id: "proj-1",
            name: "Test Project",
            orchestrator: "cinema_manager",
            state_revision: 2,
            state: {
              scenes: [
                {
                  plan: {
                    id: "scene-1",
                    name: "Scene 1",
                    role: "hook",
                    durationSeconds: 8,
                    startPrompt: "s",
                    endPrompt: "e",
                    videoPrompt: "v",
                  },
                  video: {
                    file_path: currentFilePath,
                  },
                },
              ],
            },
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        });
      }

      if (url.endsWith("/projects/proj-1/jobs")) {
        return jsonResponse({ items: [] });
      }

      if (url.endsWith("/projects/proj-1/assets")) {
        return jsonResponse({
          items: [
            {
              id: "asset-a",
              filename: "clip.mp4",
              file_path: "outputs/scene-0/clip-a-canonical.mp4",
              mime_type: "video/mp4",
              scene_id: "scene-1",
              kind: "output",
              created_at: "2026-01-01T00:00:00Z",
              size_bytes: clipA.bytes.byteLength,
              sha256: clipA.sha256,
            },
            {
              id: "asset-b",
              filename: "clip.mp4",
              file_path: "outputs/scene-0/clip-b-canonical.mp4",
              mime_type: "video/mp4",
              scene_id: "scene-1",
              kind: "output",
              created_at: "2026-01-02T00:00:00Z",
              size_bytes: clipB.bytes.byteLength,
              sha256: clipB.sha256,
            },
          ],
        });
      }

      if (url.endsWith("/projects/proj-1/assets/asset-a") || url.endsWith("/projects/proj-1/assets/asset-a/content")) {
        return new Response(new Uint8Array(clipA.bytes), {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-asset-sha256": clipA.sha256,
          },
        });
      }

      if (url.endsWith("/projects/proj-1/assets/asset-b") || url.endsWith("/projects/proj-1/assets/asset-b/content")) {
        return new Response(new Uint8Array(clipB.bytes), {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-asset-sha256": clipB.sha256,
          },
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const client = new HttpDeskGatewayClient({
        baseUrl: "http://127.0.0.1:4000",
        token: "test-token",
      });

      // 1. Initial sync: Canvas selected clip-a-canonical.mp4 (even though clip-b has same filename & newer created_at)
      const res1 = await syncProjectSnapshot({ workspaceDir, client });
      assert.ok(res1.manifest.assets["asset-a"]?.verified);
      assert.equal(res1.manifest.assets["asset-b"], undefined);
      const videoPath1 = res1.manifest.scenes[0]?.videoPath;
      assert.ok(videoPath1);

      // 2. Canvas changes selection to clip-b-canonical.mp4
      currentFilePath = "outputs/scene-0/clip-b-canonical.mp4";
      const res2 = await syncProjectSnapshot({ workspaceDir, client });
      assert.ok(res2.manifest.assets["asset-b"]?.verified);
      const videoPath2 = res2.manifest.scenes[0]?.videoPath;
      assert.ok(videoPath2);
      const diskBytes2 = await fs.readFile(path.join(workspaceDir, videoPath2));
      const diskSha2 = crypto.createHash("sha256").update(diskBytes2).digest("hex");
      assert.equal(diskSha2, clipB.sha256);

      // 3. Canvas unselects clip (file_path = null) -> videoPath must be cleared
      currentFilePath = null;
      const res3 = await syncProjectSnapshot({ workspaceDir, client });
      assert.equal(res3.manifest.scenes[0]?.videoPath, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
    await fs.rm(fixtureDir, { recursive: true, force: true });
  }
});

test("syncProjectSnapshot follows canonical scene.video.asset_id without file_path/storage_path and clears videoPath on unselect", async () => {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "muse-sync-assetid-"));
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "muse-sync-assetid-fix-"));

  try {
    const clipA = makeTinyMp4(fixtureDir, "clip-a.mp4");
    const clipB = makeTinyMp4(fixtureDir, "clip-b.mp4");

    await writeManifest(workspaceDir, {
      schemaVersion: SCHEMA_VERSION,
      projectId: "proj-2",
      orchestrator: "cinema_manager",
      stateRevision: 1,
      storyboardRevision: 1,
      brief: {
        title: "Test",
        topic: "Test",
        summary: "Test",
        targetDurationSeconds: 8,
        aspectRatio: "16:9",
        referenceFiles: [],
        createdAt: "2026-01-01T00:00:00Z",
      },
      scenes: [],
      jobs: {},
      assets: {},
      pendingIntents: [],
      idempotency: {},
      groupMessages: [],
      exports: [],
      updatedAt: "2026-01-01T00:00:00Z",
    });

    let currentAssetId: string | null = "asset-a";

    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.endsWith("/capabilities")) {
        return jsonResponse({
          api_version: "1.0.0",
          can_create_projects: true,
          orchestrators: ["cinema_manager"],
          media: ["image", "video"],
        });
      }

      if (url.endsWith("/projects/proj-2")) {
        return jsonResponse({
          project: {
            id: "proj-2",
            name: "Test Project 2",
            orchestrator: "cinema_manager",
            state_revision: 2,
            state: {
              scenes: [
                {
                  plan: {
                    id: "scene-1",
                    name: "Scene 1",
                    role: "hook",
                    durationSeconds: 8,
                    startPrompt: "s",
                    endPrompt: "e",
                    videoPrompt: "v",
                  },
                  video: {
                    asset_id: currentAssetId,
                    file_path: null,
                  },
                },
              ],
            },
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        });
      }

      if (url.endsWith("/projects/proj-2/jobs")) {
        return jsonResponse({ items: [] });
      }

      if (url.endsWith("/projects/proj-2/assets")) {
        return jsonResponse({
          items: [
            {
              id: "asset-a",
              filename: "clip.mp4",
              mime_type: "video/mp4",
              scene_id: "scene-1",
              kind: "output",
              created_at: "2026-01-01T00:00:00Z",
              size_bytes: clipA.bytes.byteLength,
              sha256: clipA.sha256,
            },
            {
              id: "asset-b",
              filename: "clip.mp4",
              mime_type: "video/mp4",
              scene_id: "scene-1",
              kind: "output",
              created_at: "2026-01-02T00:00:00Z",
              size_bytes: clipB.bytes.byteLength,
              sha256: clipB.sha256,
            },
          ],
        });
      }

      if (url.endsWith("/projects/proj-2/assets/asset-a") || url.endsWith("/projects/proj-2/assets/asset-a/content")) {
        return new Response(new Uint8Array(clipA.bytes), {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-asset-sha256": clipA.sha256,
          },
        });
      }

      if (url.endsWith("/projects/proj-2/assets/asset-b") || url.endsWith("/projects/proj-2/assets/asset-b/content")) {
        return new Response(new Uint8Array(clipB.bytes), {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-asset-sha256": clipB.sha256,
          },
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const client = new HttpDeskGatewayClient({
        baseUrl: "http://127.0.0.1:4000",
        token: "test-token",
      });

      // 1. Initial sync: Canvas selected asset-a (no file_path/storage_path in DTO)
      const res1 = await syncProjectSnapshot({ workspaceDir, client });
      assert.ok(res1.manifest.assets["asset-a"]?.verified);
      assert.equal(res1.manifest.assets["asset-b"], undefined);
      const videoPath1 = res1.manifest.scenes[0]?.videoPath;
      assert.ok(videoPath1);
      const diskSha1 = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(workspaceDir, videoPath1)))
        .digest("hex");
      assert.equal(diskSha1, clipA.sha256);

      // 2. Canvas changes selection to asset-b
      currentAssetId = "asset-b";
      const res2 = await syncProjectSnapshot({ workspaceDir, client });
      assert.ok(res2.manifest.assets["asset-b"]?.verified);
      const videoPath2 = res2.manifest.scenes[0]?.videoPath;
      assert.ok(videoPath2);
      const diskSha2 = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(workspaceDir, videoPath2)))
        .digest("hex");
      assert.equal(diskSha2, clipB.sha256);

      // 3. Canvas unselects clip (asset_id = null, file_path = null) -> videoPath must be cleared
      currentAssetId = null;
      const res3 = await syncProjectSnapshot({ workspaceDir, client });
      assert.equal(res3.manifest.scenes[0]?.videoPath, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
    await fs.rm(fixtureDir, { recursive: true, force: true });
  }
});
