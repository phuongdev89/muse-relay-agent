# Desk Configuration & Security Guide

`muse-desk` stores configuration and bearer credentials in **a single place**—either one `0600` YAML file (`~/.config/muse-desk/config.yaml`) or environment variables / a `.env` file—while keeping workspace manifests (`project.json`) strictly secret-free.

---

## Configuration File Resolution

`muse-desk` resolves its configuration file in the following order:

1. `--config <path>` (or `-c <path>`) CLI flag
2. `MUSE_DESK_CONFIG` environment variable
3. Default path: `~/.config/muse-desk/config.yaml` *(falls back to an existing legacy `~/.config/muse-desk/config.json` only if `config.yaml` has not been created yet)*

View the active resolved configuration at any time (`token` is automatically masked in output):

```bash
desk config show
```

Update configuration atomically in one single YAML file (written with `0600` permissions):

```bash
desk config set \
  --relay-url https://relay.example.com \
  --gateway http \
  --workspace-dir ~/muse-desk-workspaces \
  --token "<your-desk-bearer-token>"
```

---

## Configuration Fields (`DeskConfig`)

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `relayUrl` | `string` | `"http://localhost:8787"` | Base URL of the Muse Relay Gateway (trailing slashes stripped; `/api/desk/v1` appended automatically if omitted). |
| `gatewayMode` | `"http" \| "mock"` | `"http"` | `"http"` talks to a live Relay server; `"mock"` uses the local file-backed `MockDeskGatewayClient`. |
| `credentialSource` | `"auto" \| "env" \| "yaml" \| "keychain-ref"` | `"auto"` | `"auto"` checks `MUSE_DESK_TOKEN` (shell or `.env`) first, then `token:` in `config.yaml`, then optional `keychainLookup`. |
| `token` | `string` (optional) | `""` | Desk bearer token (`sk-desk-...`) stored directly inside `config.yaml` (`0600` enforced on POSIX, never printed unredacted). |
| `envFile` | `string` (optional) | `undefined` | Optional explicit `.env` file path (overridden by `--env-file` or `MUSE_DESK_ENV_FILE`). |
| `keychainRef` | `string` (optional) | `undefined` | Reference identifier passed to an optional `keychainLookup` callback when using `"keychain-ref"` or `"auto"`. |
| `defaultWorkspaceDir` | `string` | `"~/muse-desk-workspaces"` | Default directory reference stored in Desk config. (Commands resolve `--workspace` or current working directory when invoked.) |
| `mockStatePath` | `string` | `"~/.config/muse-desk/mock-gateway-state.json"` | JSON state file used by `mock` mode (mock media blobs are stored alongside it in `<dir>/mock-blobs/`). |

---

## Environment Variables & `.env` Support

`muse-desk` automatically reads `.env` files (without mutating exported shell variables) in precedence order:

1. `~/.config/muse-desk/.env`
2. `./.env` (current working directory)
3. `MUSE_DESK_ENV_FILE`
4. `--env-file <path>` CLI flag
5. Exported shell `process.env` variables (always take highest precedence over `.env` files)

Supported environment variables:

| Variable | Overrides | Notes |
| --- | --- | --- |
| `MUSE_DESK_CONFIG` | Config file path | Overridden if `--config` / `-c` is passed on the CLI. |
| `MUSE_DESK_ENV_FILE` | `.env` file path | Overridden if `--env-file` is passed on the CLI. |
| `MUSE_DESK_RELAY_URL` | `config.relayUrl` | Overridden if `--relay-url` is passed on the CLI. |
| `MUSE_DESK_GATEWAY_MODE` | `config.gatewayMode` | Accepts `"http"` or `"mock"`. Overridden by `--gateway`. |
| `MUSE_DESK_WORKSPACE_DIR` | `config.defaultWorkspaceDir` | Default workspace root override. |
| `MUSE_DESK_MOCK_STATE_PATH` | `config.mockStatePath` | Overridden by `--mock-state`. |
| `MUSE_DESK_CREDENTIAL_SOURCE` | `config.credentialSource` | `auto`, `env`, `yaml`, or `keychain-ref`. |
| `MUSE_DESK_TOKEN` | Bearer token | Checked first across `auto`, `env`, `yaml`, and `keychain-ref`. |

Precedence summary: **CLI flags** > **shell `process.env`** > **`.env` files** > **`config.yaml`** > **built-in defaults**.

---

## Two Simple Ways to Configure Credentials

### Option 1: Single YAML File (`~/.config/muse-desk/config.yaml`, `0600`)

Put everything in **one** YAML file (`~/.config/muse-desk/config.yaml`):

```yaml
relayUrl: https://relay.example.com
gatewayMode: http
credentialSource: auto
defaultWorkspaceDir: ~/muse-desk-workspaces
token: sk-desk-replace-me
```

Ensure strict permissions on POSIX:

```bash
chmod 600 ~/.config/muse-desk/config.yaml
```

Or run one command:

```bash
desk config set --relay-url https://relay.example.com --gateway http --token "sk-desk-..."
```

On POSIX systems, `resolveToken` **fails closed** if a config file containing `token` has group/world permissions (`mode & 0o077 !== 0`).

### Option 2: Single `.env` File or Shell Environment (`MUSE_DESK_TOKEN`)

Put all settings in one `.env` file (`~/.config/muse-desk/.env`, `./.env`, or pass `--env-file /path/to/.env`):

```dotenv
MUSE_DESK_RELAY_URL=https://relay.example.com
MUSE_DESK_GATEWAY_MODE=http
MUSE_DESK_TOKEN=sk-desk-replace-me
```

Or export directly in your shell:

```bash
export MUSE_DESK_RELAY_URL="https://relay.example.com"
export MUSE_DESK_TOKEN="sk-desk-replace-me"
```

---

## Gateway Modes: `http` vs `mock`

### `http` Mode (Production / Staging Relay)

- Instantiates `HttpDeskGatewayClient` targeting `<relayUrl>/api/desk/v1`.
- **Fails closed** if no bearer token can be resolved from `MUSE_DESK_TOKEN` (env/`.env`) or `config.yaml` (`0600`).
- Automatically retries transient transport errors and HTTP `429`, `502`, `503`, `504` responses (up to 4 attempts with exponential backoff).

### `mock` Mode (Local Development & Acceptance)

- Instantiates `MockDeskGatewayClient` backed by `mockStatePath` and an adjacent `mock-blobs/` directory.
- Does **not** require a bearer token (`resolveToken` returns `undefined` if none is set).
- Synthesizes real PNG keyframes and MP4 video clips via `ffmpeg`, enforces OpenAPI validation (`409` storyboard revision conflicts, `Idempotency-Key` replay/mismatch checks, terminal-state guards on `retry`, and group `@mention` routing).

---

## Security & Redaction Practices

1. **Never store secrets in `project.json` or agent chat.** `project.json` stores workspace-relative asset paths, IDs, and idempotency keys—never credentials.
2. **Automatic secret redaction.** `redactObject` and `redactSecret` run on every CLI stdout payload and `formatErrorPayload` error response, masking `token`, `authorization`, `secret`, `password`, `apiKey`, and `Bearer ...` substrings (`"sk-***[REDACTED:51]"`).
3. **Workspace path traversal protection.** `resolveWorkspacePath` and `toWorkspaceRelativePath` reject NUL bytes, absolute paths, and `..` segments that escape the workspace root.
