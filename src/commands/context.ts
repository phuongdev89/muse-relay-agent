import path from "node:path";
import { parseArgs } from "node:util";
import { createGatewayClient } from "../client/index.js";
import { GatewayError, type DeskGatewayClient } from "../client/types.js";
import {
  type DeskConfig,
  type GatewayMode,
  loadConfig,
  redactObject,
  resolveConfigPath,
} from "../config.js";

export class CliError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    extra?: {
      status?: number;
      retryable?: boolean;
      details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.status = extra?.status;
    this.retryable = extra?.retryable;
    this.details = extra?.details;
  }
}

export interface GlobalCliFlags {
  workspaceDir: string;
  configPath: string;
  envFile?: string;
  relayUrl?: string;
  gatewayMode?: GatewayMode;
  mockStatePath?: string;
  compact: boolean;
  quiet: boolean;
  help: boolean;
}

export interface CommandRuntime {
  flags: GlobalCliFlags;
  config: DeskConfig;
  getClient: () => Promise<DeskGatewayClient>;
}

export type ParseArgsOptionConfig = Record<
  string,
  {
    type: "string" | "boolean";
    short?: string;
    multiple?: boolean;
  }
>;

export const GLOBAL_OPTIONS: ParseArgsOptionConfig = {
  workspace: { type: "string", short: "w" },
  "relay-url": { type: "string" },
  gateway: { type: "string" },
  "mock-state": { type: "string" },
  config: { type: "string", short: "c" },
  "env-file": { type: "string" },
  compact: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  help: { type: "boolean", short: "h" },
};

export const GLOBAL_VALUE_FLAGS = new Set(
  Object.entries(GLOBAL_OPTIONS)
    .filter(([, def]) => def.type === "string")
    .flatMap(([name, def]) => [
      `--${name}`,
      ...(def.short ? [`-${def.short}`] : []),
    ]),
);

/**
 * Extracts the first positional subcommand token from `argv` while preserving
 * any surrounding global flags so `desk --workspace dir group send ...` works.
 */
export function extractSubcommand(argv: string[]): {
  subcommand: string | null;
  rest: string[];
} {
  let subIndex = -1;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      if (i + 1 < argv.length) subIndex = i + 1;
      break;
    }
    if (token.startsWith("-")) {
      if (GLOBAL_VALUE_FLAGS.has(token) && !token.includes("=")) {
        i += 1;
      }
      continue;
    }
    subIndex = i;
    break;
  }

  if (subIndex === -1) {
    return { subcommand: null, rest: argv };
  }

  return {
    subcommand: argv[subIndex]!,
    rest: [...argv.slice(0, subIndex), ...argv.slice(subIndex + 1)],
  };
}

/** Parses CLI flags using Node's `util.parseArgs` merged with global options. */
export function parseCommandArgs(
  argv: string[],
  commandOptions: ParseArgsOptionConfig = {},
) {
  try {
    return parseArgs({
      args: argv,
      options: {
        ...GLOBAL_OPTIONS,
        ...commandOptions,
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    throw new CliError("invalid_arguments", (err as Error).message);
  }
}

/** Resolves config, overrides, and lazy Gateway client from parsed global flags. */
export async function buildCommandRuntime(
  values: Record<string, unknown>,
): Promise<CommandRuntime> {
  const configOverride = asString(values.config);
  const envFileOverride = asString(values["env-file"]);
  const configPath = resolveConfigPath(configOverride);
  const loaded = await loadConfig(configPath, { envFile: envFileOverride });

  const relayOverride = asString(values["relay-url"]);
  const gatewayRaw = asString(values.gateway);
  const mockStateOverride = asString(values["mock-state"]);

  if (gatewayRaw && gatewayRaw !== "http" && gatewayRaw !== "mock") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --gateway value '${gatewayRaw}'; expected 'http' or 'mock'`,
    );
  }

  const config: DeskConfig = {
    ...loaded,
    ...(relayOverride ? { relayUrl: relayOverride.replace(/\/+$/, "") } : {}),
    ...(gatewayRaw ? { gatewayMode: gatewayRaw as GatewayMode } : {}),
    ...(mockStateOverride ? { mockStatePath: path.resolve(mockStateOverride) } : {}),
    ...(envFileOverride ? { envFile: path.resolve(envFileOverride) } : {}),
    configPath,
  };

  const workspaceRaw = asString(values.workspace);
  const workspaceDir = workspaceRaw
    ? path.resolve(workspaceRaw)
    : process.cwd();

  let cachedClient: DeskGatewayClient | null = null;
  return {
    flags: {
      workspaceDir,
      configPath,
      ...(envFileOverride ? { envFile: path.resolve(envFileOverride) } : {}),
      relayUrl: relayOverride,
      gatewayMode: gatewayRaw as GatewayMode | undefined,
      mockStatePath: mockStateOverride,
      compact: Boolean(values.compact),
      quiet: Boolean(values.quiet),
      help: Boolean(values.help),
    },
    config,
    getClient: async () => {
      if (!cachedClient) {
        cachedClient = await createGatewayClient(config, {
          productionSessionId: asString(process.env.MUSE_DESK_SESSION_ID),
          ownerMessageId: asString(process.env.MUSE_DESK_OWNER_MESSAGE_ID),
        });
      }
      return cachedClient;
    },
  };
}

export function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

export function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  }
  if (typeof val === "string" && val.trim().length > 0) {
    return [val.trim()];
  }
  return [];
}

export function asNumber(val: unknown, flagName: string): number | undefined {
  if (val === undefined) return undefined;
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new CliError("invalid_arguments", `Flag --${flagName} must be a valid number`);
  }
  return num;
}

export function formatErrorPayload(command: string, err: unknown): Record<string, unknown> {
  if (err instanceof GatewayError) {
    return redactObject({
      ok: false,
      command,
      error: {
        code: err.code,
        message: err.message,
        status: err.status,
        retryable: err.retryable,
        ...(err.requestId ? { request_id: err.requestId } : {}),
        ...(err.details ? { details: err.details } : {}),
      },
    });
  }

  if (err instanceof CliError) {
    return redactObject({
      ok: false,
      command,
      error: {
        code: err.code,
        message: err.message,
        ...(err.status !== undefined ? { status: err.status } : {}),
        ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
        ...(err.details ? { details: err.details } : {}),
      },
    });
  }

  const msg = err instanceof Error ? err.message : String(err);
  return redactObject({
    ok: false,
    command,
    error: {
      code: "command_failed",
      message: msg,
    },
  });
}

export function printJsonOutput(payload: unknown, compact: boolean): void {
  const safe = redactObject(payload);
  process.stdout.write(
    compact ? `${JSON.stringify(safe)}\n` : `${JSON.stringify(safe, null, 2)}\n`,
  );
}
