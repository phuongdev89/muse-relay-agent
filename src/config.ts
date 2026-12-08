import { chmod, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { atomicWriteJson } from "./fsAtomic.js";

export type CredentialSource = "env" | "file" | "keychain-ref";
export type GatewayMode = "http" | "mock";

export interface DeskConfig {
  relayUrl: string;
  credentialSource: CredentialSource;
  credentialsFile: string;
  keychainRef?: string;
  defaultWorkspaceDir: string;
  gatewayMode: GatewayMode;
  mockStatePath: string;
}

export interface CredentialsFile {
  token: string;
  updatedAt: string;
}

const SENSITIVE_KEY_RE =
  /^(token|access_?token|refresh_?token|relay_?token|bearer|authorization|secret|password|passwd|api_?key|private_?key|credentials?)$/i;
const BEARER_VALUE_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

/** Returns the default config directory (`~/.config/muse-desk`). */
export function defaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "muse-desk");
}

/** Resolves the active `config.json` path, honoring `MUSE_DESK_CONFIG`. */
export function resolveConfigPath(overridePath?: string): string {
  const fromEnv = process.env.MUSE_DESK_CONFIG?.trim();
  if (overridePath) return path.resolve(overridePath);
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(defaultConfigDir(), "config.json");
}

/** Resolves the credentials file path, honoring `MUSE_DESK_CREDENTIALS_FILE`. */
export function resolveCredentialsPath(config?: Partial<DeskConfig>): string {
  const fromEnv = process.env.MUSE_DESK_CREDENTIALS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (config?.credentialsFile) return path.resolve(config.credentialsFile);
  return path.join(defaultConfigDir(), "credentials.json");
}

/** Returns default configuration values without reading disk. */
export function getDefaultConfig(): DeskConfig {
  const cfgDir = defaultConfigDir();
  return {
    relayUrl: "http://localhost:8787",
    credentialSource: "env",
    credentialsFile: path.join(cfgDir, "credentials.json"),
    defaultWorkspaceDir: path.join(os.homedir(), "muse-desk-workspaces"),
    gatewayMode: "http",
    mockStatePath: path.join(cfgDir, "mock-gateway-state.json"),
  };
}

/**
 * Loads Desk configuration from `MUSE_DESK_CONFIG` or `~/.config/muse-desk/config.json`,
 * merging defaults and safe environment overrides (`MUSE_DESK_RELAY_URL`,
 * `MUSE_DESK_GATEWAY_MODE`, `MUSE_DESK_MOCK_STATE_PATH`).
 */
export async function loadConfig(overridePath?: string): Promise<DeskConfig> {
  const defaults = getDefaultConfig();
  const configPath = resolveConfigPath(overridePath);

  let parsed: Partial<DeskConfig> = {};
  try {
    const raw = await readFile(configPath, "utf8");
    const candidate = JSON.parse(raw) as unknown;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Partial<DeskConfig>;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new Error(`Failed to load config at ${configPath}: ${(err as Error).message}`);
    }
  }

  const envRelayUrl = process.env.MUSE_DESK_RELAY_URL?.trim();
  const envMode = process.env.MUSE_DESK_GATEWAY_MODE?.trim();
  const envMockPath = process.env.MUSE_DESK_MOCK_STATE_PATH?.trim();

  const gatewayMode: GatewayMode =
    envMode === "mock" || envMode === "http"
      ? envMode
      : parsed.gatewayMode === "mock" || parsed.gatewayMode === "http"
        ? parsed.gatewayMode
        : defaults.gatewayMode;

  const credentialSource: CredentialSource =
    parsed.credentialSource === "env" ||
    parsed.credentialSource === "file" ||
    parsed.credentialSource === "keychain-ref"
      ? parsed.credentialSource
      : defaults.credentialSource;

  return {
    relayUrl: (envRelayUrl || parsed.relayUrl || defaults.relayUrl).replace(/\/+$/, ""),
    credentialSource,
    credentialsFile: resolveCredentialsPath(parsed),
    keychainRef: parsed.keychainRef,
    defaultWorkspaceDir: parsed.defaultWorkspaceDir
      ? path.resolve(parsed.defaultWorkspaceDir)
      : defaults.defaultWorkspaceDir,
    gatewayMode,
    mockStatePath: envMockPath
      ? path.resolve(envMockPath)
      : parsed.mockStatePath
        ? path.resolve(parsed.mockStatePath)
        : defaults.mockStatePath,
  };
}

/**
 * Persists Desk configuration atomically. Rejects any accidental token fields
 * so secrets are never written into `config.json`.
 */
export async function saveConfig(
  config: DeskConfig,
  overridePath?: string,
): Promise<string> {
  const target = resolveConfigPath(overridePath);
  const sanitized: DeskConfig = {
    relayUrl: config.relayUrl.replace(/\/+$/, ""),
    credentialSource: config.credentialSource,
    credentialsFile: path.resolve(config.credentialsFile),
    ...(config.keychainRef ? { keychainRef: config.keychainRef } : {}),
    defaultWorkspaceDir: path.resolve(config.defaultWorkspaceDir),
    gatewayMode: config.gatewayMode,
    mockStatePath: path.resolve(config.mockStatePath),
  };
  await atomicWriteJson(target, sanitized, 0o600);
  return target;
}

/**
 * Writes a bearer token to the separate `0600` credentials file.
 * Never logs or returns the secret value.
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
  // Ensure strict permissions even if filesystem umask modified creation mode
  await chmod(credPath, 0o600).catch(() => undefined);
  return credPath;
}

/**
 * Resolves the bearer credential according to `config.credentialSource`.
 * In `mock` mode, returns `undefined` if no token is configured.
 * In `http` mode, fails closed when no token can be resolved.
 */
export async function resolveToken(
  config: DeskConfig,
  options?: { keychainLookup?: (ref: string) => Promise<string | undefined> },
): Promise<string | undefined> {
  const envToken = process.env.MUSE_DESK_TOKEN?.trim();

  if (config.credentialSource === "env") {
    if (envToken) return envToken;
    if (config.gatewayMode === "mock") return undefined;
    throw new Error(
      "Missing bearer token: set MUSE_DESK_TOKEN or configure credentialSource='file'",
    );
  }

  if (config.credentialSource === "file") {
    if (envToken) return envToken;
    const credPath = resolveCredentialsPath(config);
    try {
      const info = await stat(credPath);
      const modeBits = info.mode & 0o077;
      if (process.platform !== "win32" && modeBits !== 0) {
        throw new Error(
          `Refusing to read credentials file ${credPath} with insecure permissions ${(info.mode & 0o777).toString(8)}; expected 0600`,
        );
      }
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
        throw new Error(
          `Credentials file not found at ${credPath}. Store a token with 0600 permissions or set MUSE_DESK_TOKEN.`,
        );
      }
      throw err;
    }
  }

  // keychain-ref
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
        return redactSecret(value);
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
        out[k] = typeof v === "string" ? redactSecret(v) : "[REDACTED]";
      } else {
        out[k] = walk(v, k);
      }
    }
    return out;
  };

  return walk(input) as T;
}
