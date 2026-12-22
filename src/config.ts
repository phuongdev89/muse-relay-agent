import { existsSync } from "node:fs";
import { chmod, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "./commands/context.js";
import { atomicWriteFile, atomicWriteJson } from "./fsAtomic.js";

export type CredentialSource = "auto" | "env" | "yaml" | "keychain-ref" | "file";
export type GatewayMode = "http" | "mock";

export interface DeskConfig {
  relayUrl: string;
  credentialSource: CredentialSource;
  token?: string;
  envFile?: string;
  credentialsFile?: string;
  keychainRef?: string;
  defaultWorkspaceDir: string;
  gatewayMode: GatewayMode;
  mockStatePath: string;
  /** Non-serialized path of the config file this object was loaded from. */
  configPath?: string;
}

export interface CredentialsFile {
  token: string;
  updatedAt: string;
}

export interface LoadConfigOptions {
  envFile?: string;
}

const SENSITIVE_KEY_RE =
  /^(token|access_?token|refresh_?token|relay_?token|bearer|authorization|secret|password|passwd|api_?key|private_?key|credentials?)$/i;
const BEARER_VALUE_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

/** Returns the default config directory (`~/.config/muse-desk`). */
export function defaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "muse-desk");
}

/**
 * Resolves the active config path, honoring `--config` / `MUSE_DESK_CONFIG`.
 * Defaults to `~/.config/muse-desk/config.yaml` (falling back to an existing
 * legacy `config.json` only if `config.yaml` has not been created yet).
 */
export function resolveConfigPath(overridePath?: string): string {
  if (overridePath?.trim()) return path.resolve(overridePath.trim());
  const fromEnv = process.env.MUSE_DESK_CONFIG?.trim();
  if (fromEnv) return path.resolve(fromEnv);

  const dir = defaultConfigDir();
  const yamlPath = path.join(dir, "config.yaml");
  const ymlPath = path.join(dir, "config.yml");
  const jsonPath = path.join(dir, "config.json");

  if (existsSync(yamlPath)) return yamlPath;
  if (existsSync(ymlPath)) return ymlPath;
  if (existsSync(jsonPath)) return jsonPath;
  return yamlPath;
}

/** Resolves the legacy credentials file path, honoring `MUSE_DESK_CREDENTIALS_FILE`. */
export function resolveCredentialsPath(config?: Partial<DeskConfig>): string {
  const fromEnv = process.env.MUSE_DESK_CREDENTIALS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (config?.credentialsFile) return path.resolve(config.credentialsFile);
  return path.join(defaultConfigDir(), "credentials.json");
}

/** Parses a `.env` file into key/value pairs without mutating `process.env`. */
export function parseDotEnv(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trimStart()
      : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      const inner = value.slice(1, -1);
      value =
        quote === '"'
          ? inner
              .replace(/\\n/g, "\n")
              .replace(/\\r/g, "\r")
              .replace(/\\t/g, "\t")
              .replace(/\\"/g, '"')
              .replace(/\\\\/g, "\\")
          : inner;
    } else {
      const inlineComment = /\s+#.*$/.exec(value);
      if (inlineComment) {
        value = value.slice(0, inlineComment.index).trimEnd();
      }
    }

    result[key] = value;
  }

  return result;
}

async function readOptionalDotEnv(filePath: string, required: boolean): Promise<Record<string, string>> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parseDotEnv(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !required) {
      return {};
    }
    throw new Error(`Failed to read env file ${filePath}: ${(err as Error).message}`);
  }
}

/**
 * Loads `.env` overrides in precedence order (`~/.config/muse-desk/.env`,
 * `./.env`, `MUSE_DESK_ENV_FILE`, explicit `envFileOverride`), with exported
 * shell `process.env` variables always taking highest precedence.
 */
export async function loadDotEnvValues(
  envFileOverride?: string,
): Promise<Record<string, string | undefined>> {
  const merged: Record<string, string | undefined> = {};
  const defaultEnvPath = path.join(defaultConfigDir(), ".env");
  const cwdEnvPath = path.resolve(process.cwd(), ".env");

  const candidates: Array<{ filePath: string; required: boolean }> = [
    { filePath: defaultEnvPath, required: false },
  ];
  if (cwdEnvPath !== defaultEnvPath) {
    candidates.push({ filePath: cwdEnvPath, required: false });
  }

  const fromEnvVar = process.env.MUSE_DESK_ENV_FILE?.trim();
  if (fromEnvVar) {
    candidates.push({ filePath: path.resolve(fromEnvVar), required: true });
  }
  if (envFileOverride?.trim()) {
    candidates.push({ filePath: path.resolve(envFileOverride.trim()), required: true });
  }

  for (const candidate of candidates) {
    const parsed = await readOptionalDotEnv(candidate.filePath, candidate.required);
    Object.assign(merged, parsed);
  }

  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged;
}

/** Parses a flat `key: value` YAML configuration file into an object. */
export function parseSimpleYaml(raw: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\t/.test(line)) {
      throw new Error(`Invalid YAML indentation (tab) at line ${i + 1}`);
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Invalid YAML line ${i + 1}: expected 'key: value'`);
    }

    const key = trimmed.slice(0, colonIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      throw new Error(`Invalid YAML key '${key}' at line ${i + 1}`);
    }

    let rawVal = trimmed.slice(colonIdx + 1).trim();
    if (!rawVal) {
      result[key] = "";
      continue;
    }

    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      result[key] = rawVal
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      result[key] = rawVal.slice(1, -1).replace(/''/g, "'");
    } else {
      const inlineComment = /\s+#.*$/.exec(rawVal);
      if (inlineComment) {
        rawVal = rawVal.slice(0, inlineComment.index).trimEnd();
      }
      if (rawVal === "true") result[key] = true;
      else if (rawVal === "false") result[key] = false;
      else if (rawVal === "null" || rawVal === "~") result[key] = undefined;
      else result[key] = rawVal;
    }
  }

  return result;
}

function formatYamlString(value: string): string {
  if (
    value === "" ||
    value.trim() !== value ||
    /[\n\r\t\\]|^["'{}[\],&*!|>%@`?#-]|(?:^|\s)#|:\s|:$|^(true|false|null|~)$/i.test(
      value,
    )
  ) {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  }
  return value;
}

/** Serializes a `DeskConfig` cleanly into single-file YAML. */
export function serializeSimpleYaml(config: DeskConfig): string {
  const lines = [
    "# Muse Desk Configuration (permissions 0600)",
    "# Fill relayUrl and token here, or set MUSE_DESK_RELAY_URL / MUSE_DESK_TOKEN in .env or shell env.",
    `relayUrl: ${formatYamlString(config.relayUrl)}`,
    `gatewayMode: ${formatYamlString(config.gatewayMode)}`,
    `credentialSource: ${formatYamlString(config.credentialSource)}`,
    `defaultWorkspaceDir: ${formatYamlString(config.defaultWorkspaceDir)}`,
    `mockStatePath: ${formatYamlString(config.mockStatePath)}`,
    `token: ${formatYamlString(config.token ?? "")}`,
  ];
  if (config.envFile) {
    lines.push(`envFile: ${formatYamlString(config.envFile)}`);
  }
  if (config.keychainRef) {
    lines.push(`keychainRef: ${formatYamlString(config.keychainRef)}`);
  }
  if (config.credentialsFile && config.credentialSource === "file") {
    lines.push(`credentialsFile: ${formatYamlString(config.credentialsFile)}`);
  }
  return `${lines.join("\n")}\n`;
}

function isYamlConfigPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".yaml" || ext === ".yml";
}

function parseCredentialSource(raw: unknown): CredentialSource | undefined {
  if (
    raw === "auto" ||
    raw === "env" ||
    raw === "yaml" ||
    raw === "keychain-ref" ||
    raw === "file"
  ) {
    return raw;
  }
  return undefined;
}

/** Returns default configuration values without reading disk. */
export function getDefaultConfig(): DeskConfig {
  const cfgDir = defaultConfigDir();
  return {
    relayUrl: "http://localhost:8787",
    credentialSource: "auto",
    defaultWorkspaceDir: path.join(os.homedir(), "muse-desk-workspaces"),
    gatewayMode: "http",
    mockStatePath: path.join(cfgDir, "mock-gateway-state.json"),
  };
}

/**
 * Loads Desk configuration from YAML (`~/.config/muse-desk/config.yaml`),
 * legacy JSON (`--config foo.json`), `.env` files, and shell environment
 * variables (`MUSE_DESK_RELAY_URL`, `MUSE_DESK_GATEWAY_MODE`,
 * `MUSE_DESK_WORKSPACE_DIR`, `MUSE_DESK_MOCK_STATE_PATH`, `MUSE_DESK_TOKEN`).
 */
export async function loadConfig(
  overridePath?: string,
  options?: LoadConfigOptions,
): Promise<DeskConfig> {
  const defaults = getDefaultConfig();
  const configPath = resolveConfigPath(overridePath);

  let parsed: Partial<DeskConfig> = {};
  try {
    const raw = await readFile(configPath, "utf8");
    const candidate = isYamlConfigPath(configPath)
      ? parseSimpleYaml(raw)
      : (JSON.parse(raw) as unknown);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Partial<DeskConfig>;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new Error(`Failed to load config at ${configPath}: ${(err as Error).message}`);
    }
  }

  const parsedEnvFile =
    typeof parsed.envFile === "string" && parsed.envFile.trim()
      ? path.resolve(parsed.envFile.trim())
      : undefined;
  const effectiveEnvFile = options?.envFile?.trim()
    ? path.resolve(options.envFile.trim())
    : parsedEnvFile;

  const env = await loadDotEnvValues(effectiveEnvFile);
  const envRelayUrl = env.MUSE_DESK_RELAY_URL?.trim();
  const envMode = env.MUSE_DESK_GATEWAY_MODE?.trim();
  const envMockPath = env.MUSE_DESK_MOCK_STATE_PATH?.trim();
  const envWorkspaceDir = env.MUSE_DESK_WORKSPACE_DIR?.trim();
  const envCredSource = parseCredentialSource(env.MUSE_DESK_CREDENTIAL_SOURCE?.trim());
  const envToken = env.MUSE_DESK_TOKEN?.trim();

  const gatewayMode: GatewayMode =
    envMode === "mock" || envMode === "http"
      ? envMode
      : parsed.gatewayMode === "mock" || parsed.gatewayMode === "http"
        ? parsed.gatewayMode
        : defaults.gatewayMode;

  const credentialSource: CredentialSource =
    envCredSource ??
    parseCredentialSource(parsed.credentialSource) ??
    defaults.credentialSource;

  const fileToken =
    typeof parsed.token === "string" && parsed.token.trim().length > 0
      ? parsed.token.trim()
      : undefined;

  const credentialsFile =
    credentialSource === "file" || env.MUSE_DESK_CREDENTIALS_FILE?.trim() || parsed.credentialsFile
      ? resolveCredentialsPath({
          credentialsFile:
            env.MUSE_DESK_CREDENTIALS_FILE?.trim() || parsed.credentialsFile,
        })
      : undefined;

  return {
    relayUrl: (envRelayUrl || parsed.relayUrl || defaults.relayUrl).replace(/\/+$/, ""),
    credentialSource,
    ...(fileToken ? { token: fileToken } : {}),
    ...(effectiveEnvFile ? { envFile: effectiveEnvFile } : {}),
    ...(credentialsFile ? { credentialsFile } : {}),
    ...(parsed.keychainRef ? { keychainRef: parsed.keychainRef } : {}),
    defaultWorkspaceDir: envWorkspaceDir
      ? path.resolve(envWorkspaceDir)
      : parsed.defaultWorkspaceDir
        ? path.resolve(parsed.defaultWorkspaceDir)
        : defaults.defaultWorkspaceDir,
    gatewayMode,
    mockStatePath: envMockPath
      ? path.resolve(envMockPath)
      : parsed.mockStatePath
        ? path.resolve(parsed.mockStatePath)
        : defaults.mockStatePath,
    configPath,
  };
}

/**
 * Persists Desk configuration atomically with `0600` permissions.
 * Supports single-file YAML (`.yaml`/`.yml`, default) and JSON (`.json`).
 */
export async function saveConfig(
  config: DeskConfig,
  overridePath?: string,
): Promise<string> {
  const target = resolveConfigPath(overridePath ?? config.configPath);
  const token = config.token?.trim() || undefined;
  const sanitized: DeskConfig = {
    relayUrl: config.relayUrl.replace(/\/+$/, ""),
    credentialSource: config.credentialSource,
    ...(token ? { token } : {}),
    ...(config.envFile ? { envFile: path.resolve(config.envFile) } : {}),
    ...(config.credentialsFile && config.credentialSource === "file"
      ? { credentialsFile: path.resolve(config.credentialsFile) }
      : {}),
    ...(config.keychainRef ? { keychainRef: config.keychainRef } : {}),
    defaultWorkspaceDir: path.resolve(config.defaultWorkspaceDir),
    gatewayMode: config.gatewayMode,
    mockStatePath: path.resolve(config.mockStatePath),
  };

  if (isYamlConfigPath(target)) {
    await atomicWriteFile(target, serializeSimpleYaml(sanitized), 0o600);
  } else {
    await atomicWriteJson(target, sanitized, 0o600);
  }
  await chmod(target, 0o600).catch(() => undefined);
  return target;
}

/**
 * Writes a bearer token to a legacy `0600` credentials file.
 * Prefer storing `token` in `config.yaml` or `MUSE_DESK_TOKEN` (env / `.env`).
 */
export async function saveFileToken(
  token: string,
  config?: Partial<DeskConfig>,
): Promise<string> {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error("Cannot store an empty credential token");
  }
  const credPath = resolveCredentialsPath(config);
  const payload: CredentialsFile = {
    token: trimmed,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(credPath, payload, 0o600);
  await chmod(credPath, 0o600).catch(() => undefined);
  return credPath;
}

async function assertSecureFilePermissions(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const info = await stat(filePath).catch(() => null);
  if (!info) return;
  const modeBits = info.mode & 0o077;
  if (modeBits !== 0) {
    throw new Error(
      `Refusing to read credential from ${filePath} with insecure permissions ${(info.mode & 0o777).toString(8)}; expected 0600 (run chmod 600 "${filePath}")`,
    );
  }
}

async function readTokenFromConfigFile(configPath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = isYamlConfigPath(configPath)
      ? parseSimpleYaml(raw)
      : (JSON.parse(raw) as Record<string, unknown>);
    const rawToken = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    if (!rawToken) return undefined;
    await assertSecureFilePermissions(configPath);
    return rawToken;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Resolves the bearer credential from (1) shell env / `.env` (`MUSE_DESK_TOKEN`),
 * (2) `token` inside the single `config.yaml` (enforcing `0600`), (3) optional
 * `keychainLookup`, or (4) legacy `credentials.json` when `credentialSource === "file"`.
 * In `mock` mode, returns `undefined` if no token is configured.
 * In `http` mode, fails closed when no token can be resolved.
 */
export async function resolveToken(
  config: DeskConfig,
  options?: { keychainLookup?: (ref: string) => Promise<string | undefined> },
): Promise<string | undefined> {
  const env = await loadDotEnvValues(config.envFile);
  const envToken = env.MUSE_DESK_TOKEN?.trim();
  const activeConfigPath = resolveConfigPath(config.configPath);

  if (config.credentialSource === "env") {
    if (envToken) return envToken;
    if (config.gatewayMode === "mock") return undefined;
    throw new CliError(
      "missing_token",
      "Missing bearer token: set MUSE_DESK_TOKEN in your shell or .env file.",
      { status: 401, retryable: false },
    );
  }

  if (config.credentialSource === "file") {
    if (envToken) return envToken;
    const credPath = resolveCredentialsPath(config);
    try {
      await assertSecureFilePermissions(credPath);
      const raw = await readFile(credPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CredentialsFile>;
      const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
      if (!token) {
        throw new Error(`Credentials file ${credPath} does not contain a valid token`);
      }
      return token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (config.gatewayMode === "mock") return undefined;
        throw new CliError(
          "missing_token",
          `Credentials file not found at ${credPath}. Set 'token' in ${activeConfigPath} or set MUSE_DESK_TOKEN.`,
          { status: 401, retryable: false },
        );
      }
      throw err;
    }
  }

  if (config.credentialSource === "keychain-ref") {
    if (envToken) return envToken;
    if (config.keychainRef && options?.keychainLookup) {
      const resolved = await options.keychainLookup(config.keychainRef);
      if (resolved?.trim()) return resolved.trim();
    }
    if (config.gatewayMode === "mock") return undefined;
    throw new Error(
      `Unable to resolve credential for keychainRef '${config.keychainRef ?? "<unset>"}'`,
    );
  }

  // "auto" or "yaml": env/.env first, then single-file config.yaml token (0600 enforced)
  if (envToken) return envToken;

  const fileToken = await readTokenFromConfigFile(activeConfigPath);
  if (fileToken) return fileToken;

  if (config.token?.trim()) {
    await assertSecureFilePermissions(activeConfigPath);
    return config.token.trim();
  }

  if (config.credentialSource === "auto" && config.keychainRef && options?.keychainLookup) {
    const resolved = await options.keychainLookup(config.keychainRef);
    if (resolved?.trim()) return resolved.trim();
  }

  if (config.gatewayMode === "mock") return undefined;
  throw new CliError(
    "missing_token",
    `Missing bearer token: set 'token' in ${activeConfigPath} (chmod 600) or set MUSE_DESK_TOKEN in env / .env.`,
    { status: 401, retryable: false },
  );
}

/** Redacts a secret string while keeping minimal non-sensitive prefix/length hint. */
export function redactSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "[REDACTED]";
  if (trimmed.length <= 8) return "[REDACTED]";
  return `${trimmed.slice(0, 3)}***[REDACTED:${trimmed.length}]`;
}

/**
 * Deeply clones and redacts sensitive fields (`token`, `authorization`,
 * `secret`, `password`, `apiKey`, etc.) and `Bearer <token>` substrings
 * before logging or emitting JSON output.
 */
export function redactObject<T>(input: T): T {
  const seen = new WeakSet<object>();

  const walk = (value: unknown, keyHint?: string): unknown => {
    if (value === null || value === undefined) return value;

    if (typeof value === "string") {
      if (keyHint && SENSITIVE_KEY_RE.test(keyHint)) {
        return value.trim() === "" ? "" : redactSecret(value);
      }
      return value.replace(BEARER_VALUE_RE, "$1[REDACTED]");
    }

    if (typeof value !== "object") return value;

    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => walk(item));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== undefined && v !== null) {
        out[k] = typeof v === "string"
          ? (v.trim() === "" ? "" : redactSecret(v))
          : "[REDACTED]";
      } else {
        out[k] = walk(v, k);
      }
    }
    return out;
  };

  return walk(input) as T;
}
