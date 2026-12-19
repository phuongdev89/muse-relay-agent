import path from "node:path";
import {
  type CredentialSource,
  type DeskConfig,
  type GatewayMode,
  resolveToken,
  saveConfig,
} from "../config.js";
import { withTransientRetry } from "../workflow/payloads.js";
import {
  asString,
  buildCommandRuntime,
  CliError,
  extractSubcommand,
  parseCommandArgs,
} from "./context.js";

const VALID_CREDENTIAL_SOURCES = new Set<CredentialSource>([
  "auto",
  "env",
  "yaml",
  "keychain-ref",
  "file",
]);

async function checkHasToken(config: DeskConfig): Promise<boolean> {
  try {
    const token = await resolveToken(config);
    return Boolean(token && token.trim().length > 0);
  } catch {
    return false;
  }
}

function sanitizeConfigForDisplay(config: DeskConfig): Omit<DeskConfig, "configPath"> {
  const { configPath: _ignored, ...rest } = config;
  return rest;
}

export async function runCapabilitiesCommand(
  argv: string[],
): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {});
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk capabilities [--relay-url <url>] [--gateway <http|mock>] [--env-file <path>]",
    };
  }

  const client = await runtime.getClient();
  const capabilities = await withTransientRetry(() => client.getCapabilities());
  return { capabilities };
}

export async function runSampleCommand(
  argv: string[],
): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    mode: { type: "string" },
    format: { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk sample [--mode <ingredients|frames>] [--format <v2|desk>]",
    };
  }

  const rawMode = asString(parsed.values.mode) ?? "ingredients";
  if (rawMode !== "ingredients" && rawMode !== "frames") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --mode '${rawMode}'; expected 'ingredients' or 'frames'.`,
    );
  }
  const rawFormat = asString(parsed.values.format) ?? "v2";
  if (rawFormat !== "v2" && rawFormat !== "desk") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --format '${rawFormat}'; expected 'v2' or 'desk'.`,
    );
  }

  const isIngredients = rawMode === "ingredients";

  if (rawFormat === "desk") {
    return {
      format: "desk",
      mode: rawMode,
      sample: {
        category: "creative",
        assets: [
          {
            id: "asset_0",
            name: "Đĩa bánh pancake vàng ruộm",
            kind: "product",
            prompt:
              "9:16 vertical studio culinary hero shot of a tall stack of golden fluffy artisan pancakes on a ceramic plate, warm soft daylight",
            uses_character_ref: false,
          },
        ],
        scenes: [
          {
            id: "S01",
            name: "Gourmet pancake mở màn",
            role: "hook",
            duration_seconds: 5,
            start_prompt:
              "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
            ...(isIngredients
              ? {}
              : {
                  end_prompt:
                    "Warm amber maple syrup drizzled lavishly over the stack, gentle steam rising gracefully into the air",
                }),
            video_prompt:
              "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
            scale_anchor_desc: "Đĩa bánh 18cm đặt giữa bàn gỗ sáng",
            state_change: "Bơ tan nhẹ, siro óng ánh",
          },
        ],
      },
    };
  }

  return {
    format: "cinemaflow-canvas-v2",
    mode: rawMode,
    sample: {
      format: "cinemaflow-canvas-v2",
      mode: rawMode,
      project: {
        name: "Golden Artisan Pancakes",
        toolId: isIngredients ? "ingredients" : "cinemaflow",
        topic: "Golden artisan pancakes, culinary perfection",
        category: "creative",
        sceneCount: 1,
        aspectRatio: "9:16",
        genCountPerNode: 1,
        videoAspectRatio: "9:16",
        videoGenCountPerNode: 1,
        defaultVideoDuration: 5,
        autoSequential: true,
        autoReuseImages: false,
      },
      nodes: {
        characters: [],
        assets: [
          {
            id: "asset_0",
            nameVi: "Đĩa bánh pancake vàng ruộm",
            kind: "product",
            prompt:
              "9:16 vertical studio culinary hero shot of a tall stack of golden fluffy artisan pancakes on a ceramic plate, warm soft daylight",
            usesCharacterRef: false,
            candidates: [],
            selected: null,
          },
        ],
        scenes: [
          isIngredients
            ? {
                id: "S01",
                nameVi: "Gourmet pancake mở màn",
                role: "hook",
                durationSeconds: 5,
                scaleAnchorDesc: "Đĩa bánh 18cm đặt giữa bàn gỗ sáng",
                stateChange: "Bơ tan nhẹ, siro óng ánh",
                editorialTrimNotes: "",
                image: {
                  objective: "Tạo khung hình nguyên liệu đĩa pancake vàng ruộm sắc nét",
                  prompt:
                    "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
                  candidates: [],
                  selected: null,
                  selectedImages: [],
                },
                video: {
                  objective: "Chuyển động chậm rưới siro phong lên tháp bánh",
                  prompt:
                    "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
                  file_path: null,
                  candidates: [],
                },
              }
            : {
                id: "S01",
                nameVi: "Gourmet pancake mở màn",
                role: "hook",
                durationSeconds: 5,
                scaleAnchorDesc: "Đĩa bánh 18cm đặt giữa bàn gỗ sáng",
                stateChange: "Từ đĩa bánh khô sang rưới đầy siro phong",
                editorialTrimNotes: "",
                startImage: {
                  prompt:
                    "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
                  candidates: [],
                  selected: null,
                },
                endImage: {
                  prompt:
                    "Warm amber maple syrup drizzled lavishly over the stack, gentle steam rising gracefully into the air",
                  candidates: [],
                  selected: null,
                },
                video: {
                  prompt:
                    "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
                  file_path: null,
                  candidates: [],
                },
              },
        ],
        release: null,
        timelinePreview: null,
        positions: {},
      },
      edges: {
        characterEdges: [],
        imageEdges: isIngredients
          ? [{ id: "img-asset0-s0", from: "asset_0", to: "start_0" }]
          : [
              { id: "img-asset0-s0", from: "asset_0", to: "start_0" },
              { id: "img-se-0", from: "start_0", to: "end_0" },
            ],
        videoEdges: [],
      },
    },
  };
}

export async function runConfigCommand(argv: string[]): Promise<{
  subcommand: string;
  data: Record<string, unknown>;
}> {
  const { subcommand: sub, rest } = extractSubcommand(argv);
  if (!sub) {
    return {
      subcommand: "help",
      data: {
        usage: "desk config <show|set> [options]",
        subcommands: [
          "config show [--config <path>] [--env-file <path>]",
          "config set [--config <path>] [--env-file <path>] [--relay-url <url>] [--gateway <http|mock>] [--token <token>] [--mock-state <path>] [--workspace-dir <dir>] [--credential-source <auto|env|yaml|keychain-ref>]",
        ],
      },
    };
  }

  if (sub === "show") {
    const parsed = parseCommandArgs(rest, {});
    const runtime = await buildCommandRuntime(parsed.values);
    const hasToken = await checkHasToken(runtime.config);
    return {
      subcommand: "show",
      data: {
        configPath: runtime.flags.configPath,
        hasToken,
        config: sanitizeConfigForDisplay(runtime.config),
      },
    };
  }

  if (sub === "set") {
    const parsed = parseCommandArgs(rest, {
      "workspace-dir": { type: "string" },
      "credential-source": { type: "string" },
      "credentials-file": { type: "string" },
      "keychain-ref": { type: "string" },
      token: { type: "string" },
    });
    const runtime = await buildCommandRuntime(parsed.values);
    if (runtime.flags.help) {
      return {
        subcommand: "set",
        data: {
          usage:
            "desk config set [--config <path>] [--env-file <path>] [--relay-url <url>] [--gateway <http|mock>] [--token <token>] [--mock-state <path>] [--workspace-dir <dir>] [--credential-source <auto|env|yaml|keychain-ref>]",
        },
      };
    }

    const credSrc = asString(parsed.values["credential-source"]);
    if (credSrc && !VALID_CREDENTIAL_SOURCES.has(credSrc as CredentialSource)) {
      throw new CliError(
        "invalid_arguments",
        `Invalid --credential-source '${credSrc}'; expected auto, env, yaml, or keychain-ref.`,
      );
    }

    const wsDir = asString(parsed.values["workspace-dir"]);
    const credsFile = asString(parsed.values["credentials-file"]);
    const keychainRef = asString(parsed.values["keychain-ref"]);
    const tokenArg = parsed.values.token;
    const token =
      typeof tokenArg === "string"
        ? tokenArg.trim() || undefined
        : runtime.config.token;

    const nextConfig: DeskConfig = {
      ...runtime.config,
      ...(credSrc ? { credentialSource: credSrc as CredentialSource } : {}),
      ...(wsDir ? { defaultWorkspaceDir: path.resolve(wsDir) } : {}),
      ...(credsFile ? { credentialsFile: path.resolve(credsFile) } : {}),
      ...(keychainRef ? { keychainRef } : {}),
      ...(runtime.flags.gatewayMode
        ? { gatewayMode: runtime.flags.gatewayMode as GatewayMode }
        : {}),
      configPath: runtime.flags.configPath,
    };
    if (typeof tokenArg === "string") {
      if (token) nextConfig.token = token;
      else delete nextConfig.token;
    }

    const savedPath = await saveConfig(nextConfig, runtime.flags.configPath);
    const hasToken = await checkHasToken(nextConfig);
    return {
      subcommand: "set",
      data: {
        configPath: savedPath,
        hasToken,
        config: sanitizeConfigForDisplay(nextConfig),
      },
    };
  }

  throw new CliError(
    "unknown_subcommand",
    `Unknown \`config\` subcommand '${sub}'. Expected 'show' or 'set'.`,
  );
}
