# Desk Configuration & Security Guide

`muse-desk` separates non-secret configuration (`config.json`), workspace manifests (`project.json`), and bearer credentials (`MUSE_DESK_TOKEN` or `credentials.json`).

---

## Configuration File Resolution

`muse-desk` resolves its configuration file in the following order:

1. `--config <path>` (or `-c <path>`) CLI flag
2. `MUSE_DESK_CONFIG` environment variable
3. Default path: `~/.config/muse-desk/config.json`

View the active resolved configuration at any time:

```bash
desk config show
```

Update configuration atomically (written with `0600` permissions):

```bash
desk config set \
  --relay-url https://relay.example.com \
  --gateway http \
  --workspace-dir ~/muse-desk-workspaces \
  --credential-source env
```

---

## Configuration Fields (`DeskConfig`)

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `relayUrl` | `string` | `"http://localhost:8787"` | Base URL of the Muse Relay Gateway (trailing slashes stripped; `/api/desk/v1` appended automatically if omitted). |
| `credentialSource` | `"env" \| "file" \| "keychain-ref"` | `"env"` | Where `resolveToken` reads the Desk bearer token in `http` mode. |
| `credentialsFile` | `string` | `"~/.config/muse-desk/credentials.json"` | Path to the `0600` bearer token file used when `credentialSource` is `"file"`. |
| `keychainRef` | `string` (optional) | `undefined` | Reference identifier passed to an optional `keychainLookup` callback when `credentialSource` is `"keychain-ref"`. |
| `defaultWorkspaceDir` | `string` | `"~/muse-desk-workspaces"` | Default directory reference stored in Desk config. (Commands resolve `--workspace` or current working directory when invoked.) |
| `gatewayMode` | `"http" \| "mock"` | `"http"` | `"http"` talks to a live Relay server; `"mock"` uses the local file-backed `MockDeskGatewayClient`. |
| `mockStatePath` | `string` | `"~/.config/muse-desk/mock-gateway-state.json"` | JSON state file used by `mock` mode (mock media blobs are stored alongside it in `<dir>/mock-blobs/`). |

---

## Environment Variables

Safe configuration overrides and credential variables recognized by `src/config.ts`:

| Variable | Overrides | Notes |
| --- | --- | --- |
| `MUSE_DESK_CONFIG` | Config file path | Overridden if `--config` / `-c` is passed on the CLI. |
| `MUSE_DESK_RELAY_URL` | `config.relayUrl` | Overridden if `--relay-url` is passed on the CLI. |
| `MUSE_DESK_GATEWAY_MODE` | `config.gatewayMode` | Accepts `"http"` or `"mock"`. Overridden by `--gateway`. |
| `MUSE_DESK_MOCK_STATE_PATH` | `config.mockStatePath` | Overridden by `--mock-state`. |
| `MUSE_DESK_CREDENTIALS_FILE` | `config.credentialsFile` | Takes precedence over `config.credentialsFile` in `config.json`. |
| `MUSE_DESK_TOKEN` | Bearer token | Checked first across all credential sources (`env`, `file`, `keychain-ref`). |

Precedence summary: **CLI flags** > **environment variables** > **`config.json`** > **built-in defaults**.

---

## Gateway Modes: `http` vs `mock`

### `http` Mode (Production / Staging Relay)

- Instantiates `HttpDeskGatewayClient` targeting `<relayUrl>/api/desk/v1`.
- **Fails closed** if no bearer token can be resolved for the configured `credentialSource`.
- Automatically retries transient transport errors and HTTP `429`, `502`, `503`, `504` responses (up to 4 attempts with exponential backoff).

### `mock` Mode (Local Development & Acceptance)

- Instantiates `MockDeskGatewayClient` backed by `mockStatePath` and an adjacent `mock-blobs/` directory.
- Does **not** require a bearer token (`resolveToken` returns `undefined` if none is set).
- Synthesizes real PNG keyframes and MP4 video clips via `ffmpeg`, enforces OpenAPI validation (`409` storyboard revision conflicts, `Idempotency-Key` replay/mismatch checks, terminal-state guards on `retry`, and group `@mention` routing).

---

## Credential Sources & Setup

### 1. Environment Variable (`credentialSource: "env"`, default)

```bash
export MUSE_DESK_TOKEN="desk_live_..."
desk config set --gateway http --relay-url https://relay.example.com --credential-source env
```

### 2. Strict `0600` Credentials File (`credentialSource: "file"`)

Store the token in a separate JSON file outside any project workspace:

```bash
mkdir -p ~/.config/muse-desk
cat <<'EOF' > ~/.config/muse-desk/credentials.json
{
  "token": "desk_live_replace_me",
  "updatedAt": "2026-12-08T10:00:00.000Z"
}
EOF
chmod 600 ~/.config/muse-desk/credentials.json

desk config set \
  --gateway http \
  --relay-url https://relay.example.com \
  --credential-source file \
  --credentials-file ~/.config/muse-desk/credentials.json
```

On non-Windows platforms, `resolveToken` checks file mode bits (`mode & 0o077`) and **refuses to read** `credentials.json` if group or world permissions are set (for example `0644` or `0640`).

### 3. Keychain Reference (`credentialSource: "keychain-ref"`)

When integrating `muse-relay-agent` programmatically via `resolveToken(config, { keychainLookup })`, set `credentialSource: "keychain-ref"` and `keychainRef`:

```bash
desk config set \
  --credential-source keychain-ref \
  --keychain-ref "muse-desk/prod-token"
```

When running the standalone CLI with `credentialSource: "keychain-ref"`, `MUSE_DESK_TOKEN` must still be exported in the environment unless a custom keychain wrapper provides `keychainLookup`.

---

## Security Practices

1. **Never store secrets in `project.json` or `config.json`.** `saveConfig` explicitly strips unexpected fields and only serializes `DeskConfig` metadata. `project.json` stores workspace-relative asset paths, IDs, and idempotency keys—never credentials.
2. **Never paste tokens into agent chat or group messages.** Instruct desktop agents to read credentials only via `MUSE_DESK_TOKEN` or a pre-configured `0600` `credentials.json` file.
3. **Automatic output redaction.** `printJsonOutput` and `formatErrorPayload` run every response through `redactObject`, masking sensitive keys (`token`, `access_token`, `refresh_token`, `relay_token`, `bearer`, `authorization`, `secret`, `password`, `api_key`, `private_key`, `credentials`) and `Bearer <value>` substrings before writing to stdout.
4. **Workspace path containment.** All paths in `project.json` (`refs/`, `storyboard/`, `assets/`, `exports/`) are validated by `resolveWorkspacePath` and `toWorkspaceRelativePath` to block absolute paths, NUL bytes, and `..` directory traversal.
