import test from "node:test";
import assert from "node:assert/strict";
import { HttpDeskGatewayClient } from "../src/client/httpClient.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("rejectFrame sends canonical candidate.file_path and asset.file_path when file_path differs from filename", async () => {
  const rejectBodies: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";

    if (method === "GET" && url.endsWith("/projects/proj-1")) {
      return jsonResponse({
        project: {
          id: "proj-1",
          name: "Test Project",
          state: {
            storyboard: {
              scenes: [{ scene_id: "scene-1", id: "scene-1", index: 0 }],
            },
          },
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    if (method === "GET" && url.endsWith("/projects/proj-1/jobs/job-candidate")) {
      return jsonResponse({
        job: {
          id: "job-candidate",
          project_id: "proj-1",
          scene_id: "scene-1",
          kind: "image",
          node_type: "start",
          status: "succeeded",
          cancellation_requested: false,
          result_asset_ids: ["asset-1"],
          candidates: [
            {
              asset_id: "asset-1",
              filename: "display-candidate.png",
              file_path: "outputs/scene-0/canonical-candidate.png",
            },
          ],
          error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    if (method === "GET" && url.endsWith("/projects/proj-1/jobs/job-asset")) {
      return jsonResponse({
        job: {
          id: "job-asset",
          project_id: "proj-1",
          scene_id: "scene-1",
          kind: "image",
          node_type: "end",
          status: "succeeded",
          cancellation_requested: false,
          result_asset_ids: ["asset-2"],
          error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    if (method === "GET" && url.endsWith("/projects/proj-1/assets")) {
      return jsonResponse({
        items: [
          {
            id: "asset-2",
            filename: "display-asset.png",
            file_path: "outputs/scene-0/canonical-asset.png",
            storage_path: "storage/scene-0/canonical-asset.png",
            mime_type: "image/png",
            scene_id: "scene-1",
            kind: "output",
            created_at: "2026-01-01T00:00:00Z",
            size_bytes: 1234,
            sha256: "abc",
          },
        ],
      });
    }

    if (method === "POST" && url.endsWith("/projects/proj-1/reject")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      rejectBodies.push(parsed);
      return jsonResponse({ ok: true });
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const client = new HttpDeskGatewayClient({
    baseUrl: "http://127.0.0.1:9999/api/desk/v1",
    token: "test-token",
    fetchImpl: mockFetch,
  });

  await client.rejectFrame("proj-1", "job-candidate", "asset-1");
  await client.rejectFrame("proj-1", "job-asset", "asset-2");

  assert.deepEqual(rejectBodies, [
    {
      target_key: "0:startFrame",
      file_path: "outputs/scene-0/canonical-candidate.png",
    },
    {
      target_key: "0:endFrame",
      file_path: "outputs/scene-0/canonical-asset.png",
    },
  ]);
});
