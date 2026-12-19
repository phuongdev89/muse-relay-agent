import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");

test("desk plan --scenes-file imports cinemaflow-canvas-v2 ingredients and frames JSONs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "desk-v2-import-"));
  try {
    const wsDir = path.join(tmpDir, "ws-ingredients");
    const v2File = path.join(tmpDir, "ingredients-canvas-v2.json");

    await writeFile(
      v2File,
      JSON.stringify(
        {
          format: "cinemaflow-canvas-v2",
          mode: "ingredients",
          project: {
            name: "Tra Sua V2",
            toolId: "ingredients",
            topic: "Quảng cáo trà sữa",
            category: "commercial",
            sceneCount: 2,
          },
          nodes: {
            assets: [
              {
                id: "asset_0",
                nameVi: "Ly trà sữa",
                kind: "product",
                prompt: "Ly trà sữa trân châu đường đen",
                usesCharacterRef: false,
              },
            ],
            scenes: [
              {
                id: "S01",
                nameVi: "Mở đầu",
                role: "hook",
                durationSeconds: 5,
                scaleAnchorDesc: "Ly 500ml trên bàn gỗ",
                stateChange: "Ánh sáng ấm",
                image: {
                  objective: "Giới thiệu ly trà sữa nổi bật",
                  prompt: "Close-up iced milk tea cup on wooden table",
                  candidates: [],
                  selected: null,
                },
                video: {
                  objective: "Zoom nhẹ vào ly trà sữa",
                  prompt: "Slow push-in toward iced milk tea cup",
                  file_path: null,
                  candidates: [],
                },
              },
              {
                id: "S02",
                nameVi: "Kết thúc",
                role: "reward",
                durationSeconds: 5,
                scaleAnchorDesc: "Nhân vật cầm ly",
                stateChange: "Cười tươi",
                image: {
                  objective: "Khách hàng thưởng thức",
                  prompt: "Happy customer holding milk tea cup",
                  candidates: [],
                  selected: null,
                },
                video: {
                  objective: "Nâng ly và mỉm cười",
                  prompt: "Customer lifts cup and smiles at camera",
                  file_path: null,
                  candidates: [],
                },
              },
            ],
          },
          edges: {
            characterEdges: [],
            imageEdges: [],
            videoEdges: [],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await execFileAsync(
      process.execPath,
      [CLI_PATH, "init", "--workspace", wsDir, "--gateway", "mock", "--brief", "Quảng cáo trà sữa", "--title", "Tra Sua V2"],
      { env: { ...process.env, MUSE_DESK_GATEWAY: "mock" } },
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, "plan", "--workspace", wsDir, "--gateway", "mock", "--scenes-file", v2File],
      { env: { ...process.env, MUSE_DESK_GATEWAY: "mock" } },
    );

    const planResult = JSON.parse(stdout) as { ok: boolean };
    assert.equal(planResult.ok, true);

    const sb = JSON.parse(await readFile(path.join(wsDir, "storyboard/storyboard.json"), "utf8")) as {
      category: string;
      assets: Array<{ id: string; name: string; kind: string; prompt: string }>;
      scenes: Array<{
        id: string;
        name: string;
        duration_seconds: number;
        start_prompt: string;
        end_prompt: string;
        video_prompt: string;
        scale_anchor_desc?: string;
        state_change?: string;
      }>;
    };

    assert.equal(sb.scenes.length, 2);
    assert.equal(sb.assets.length, 1);
    assert.equal(sb.assets[0]?.name, "Ly trà sữa");
    assert.equal(sb.scenes[0]?.id, "S01");
    assert.equal(sb.scenes[0]?.name, "Mở đầu");
    assert.equal(sb.scenes[0]?.duration_seconds, 5);
    assert.equal(sb.scenes[0]?.start_prompt, "Close-up iced milk tea cup on wooden table");
    assert.equal(sb.scenes[0]?.end_prompt, "");
    assert.equal(sb.scenes[0]?.video_prompt, "Slow push-in toward iced milk tea cup");
    assert.equal(sb.scenes[0]?.scale_anchor_desc, "Ly 500ml trên bàn gỗ");
    assert.equal(sb.scenes[0]?.state_change, "Ánh sáng ấm");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
