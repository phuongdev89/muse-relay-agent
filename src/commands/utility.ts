import path from "node:path";
import {
  type CredentialSource,
  type GatewayMode,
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

export async function runCapabilitiesCommand(
  argv: string[],
): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {});
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk capabilities [--relay-url <url>] [--gateway <http|mock>]",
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
          "config show [--config <path>]",
          "config set [--config <path>] [--relay-url <url>] [--gateway <http|mock>] [--mock-state <path>] [--workspace-dir <dir>] [--credential-source <env|file|keychain-ref>] [--credentials-file <path>]",
        ],
      },
    };
  }

  if (sub === "show") {
    const parsed = parseCommandArgs(rest, {});
    const runtime = await buildCommandRuntime(parsed.values);
    return {
      subcommand: "show",
      data: {
        configPath: runtime.flags.configPath,
        config: runtime.config,
      },
    };
  }

  if (sub === "set") {
    const parsed = parseCommandArgs(rest, {
      "workspace-dir": { type: "string" },
      "credential-source": { type: "string" },
      "credentials-file": { type: "string" },
      "keychain-ref": { type: "string" },
    });
    const runtime = await buildCommandRuntime(parsed.values);
    if (runtime.flags.help) {
      return {
        subcommand: "set",
        data: {
          usage:
            "desk config set [--config <path>] [--relay-url <url>] [--gateway <http|mock>] [--mock-state <path>] [--workspace-dir <dir>] [--credential-source <env|file|keychain-ref>] [--credentials-file <path>]",
        },
      };
    }

    const credSrc = asString(parsed.values["credential-source"]);
    if (
      credSrc &&
      credSrc !== "env" &&
      credSrc !== "file" &&
      credSrc !== "keychain-ref"
    ) {
      throw new CliError(
        "invalid_arguments",
        `Invalid --credential-source '${credSrc}'; expected env, file, or keychain-ref.`,
      );
    }

    const wsDir = asString(parsed.values["workspace-dir"]);
    const credsFile = asString(parsed.values["credentials-file"]);
    const keychainRef = asString(parsed.values["keychain-ref"]);

    const nextConfig = {
      ...runtime.config,
      ...(credSrc ? { credentialSource: credSrc as CredentialSource } : {}),
      ...(wsDir ? { defaultWorkspaceDir: path.resolve(wsDir) } : {}),
      ...(credsFile ? { credentialsFile: path.resolve(credsFile) } : {}),
      ...(keychainRef ? { keychainRef } : {}),
      ...(runtime.flags.gatewayMode
        ? { gatewayMode: runtime.flags.gatewayMode as GatewayMode }
        : {}),
    };

    const savedPath = await saveConfig(nextConfig, runtime.flags.configPath);
    return {
      subcommand: "set",
      data: {
        configPath: savedPath,
        config: nextConfig,
      },
    };
  }

  throw new CliError(
    "unknown_subcommand",
    `Unknown \`config\` subcommand '${sub}'. Expected 'show' or 'set'.`,
  );
}
