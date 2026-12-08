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
