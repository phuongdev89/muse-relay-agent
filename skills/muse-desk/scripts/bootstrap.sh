#!/usr/bin/env bash
set -euo pipefail

# Self-contained bootstrap script for the muse-desk Agent Skill.
# Ensures Node >= 22, ffmpeg/ffprobe, muse-relay-agent CLI (`desk` / `muse-desk`),
# default config.json, 0600 credentials.json scaffold, and workspace root exist.
# Always emits a single JSON object to stdout.

DEFAULT_HTTPS_REPO="https://github.com/phuongdev89/muse-relay-agent.git"
DEFAULT_SSH_REPO="git@github.com:phuongdev89/muse-relay-agent.git"
DEFAULT_GH_SLUG="phuongdev89/muse-relay-agent"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOG_FILE="${MUSE_DESK_BOOTSTRAP_LOG:-${TMPDIR:-/tmp}/muse-desk-bootstrap-$$.log}"

UPDATE_REPO=false
RELAY_URL_ARG=""
GATEWAY_ARG=""
WORKSPACE_DIR_ARG=""
CONFIG_ARG="${MUSE_DESK_CONFIG:-}"

cleanup() {
  rm -f "$LOG_FILE" 2>/dev/null || true
}
trap cleanup EXIT

# Prepend common non-login tool paths (nvm, volta, fnm, homebrew, ~/.local/bin)
prepend_path_if_dir() {
  local dir="$1"
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) export PATH="$dir:$PATH" ;;
    esac
  fi
}

ORIGINAL_PATH="$PATH"
BIN_DIR="${MUSE_DESK_BIN_DIR:-$HOME/.local/bin}"
MUSE_DESK_HOME="${MUSE_DESK_HOME:-$HOME/.local/share/muse-relay-agent}"

prepend_path_if_dir "$BIN_DIR"
prepend_path_if_dir "/opt/homebrew/bin"
prepend_path_if_dir "/usr/local/bin"
prepend_path_if_dir "$HOME/.volta/bin"
prepend_path_if_dir "$HOME/.fnm/aliases/default/bin"
prepend_path_if_dir "$HOME/.asdf/shims"
prepend_path_if_dir "$HOME/.local/share/mise/shims"

if ! command -v node >/dev/null 2>&1; then
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
  fi
fi

json_escape_basic() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e ':a;N;$!ba;s/\n/\\n/g'
}

emit_basic_error() {
  local code="$1"
  local msg="$2"
  local hint="${3:-}"
  printf '{"ok":false,"command":"bootstrap","error":{"code":"%s","message":"%s","hint":"%s"}}\n' \
    "$(json_escape_basic "$code")" \
    "$(json_escape_basic "$msg")" \
    "$(json_escape_basic "$hint")"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --update)
      UPDATE_REPO=true
      shift
      ;;
    --relay-url)
      RELAY_URL_ARG="${2:-}"
      shift 2
      ;;
    --gateway)
      GATEWAY_ARG="${2:-}"
      shift 2
      ;;
    --workspace-dir)
      WORKSPACE_DIR_ARG="${2:-}"
      shift 2
      ;;
    --config|-c)
      CONFIG_ARG="${2:-}"
      shift 2
      ;;
    --help|-h)
      printf '{"ok":true,"command":"bootstrap","usage":"bootstrap.sh [--update] [--relay-url <url>] [--gateway <http|mock>] [--workspace-dir <dir>] [--config <path>]"}\n'
      exit 0
      ;;
    *)
      emit_basic_error "invalid_arguments" "Unknown option: $1" "Run bootstrap.sh --help for usage."
      exit 1
      ;;
  esac
done

# 1. Check Node.js >= 22
if ! command -v node >/dev/null 2>&1; then
  emit_basic_error \
    "missing_prerequisites" \
    "Node.js >= 22.0.0 is required but was not found on PATH." \
    "Install Node.js 22+ (e.g. via nvm: 'nvm install 22', Homebrew: 'brew install node@22', or https://nodejs.org) and re-run."
  exit 1
fi

if ! node -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(Number.isFinite(major) && major >= 22 ? 0 : 1);'; then
  NODE_VER="$(node -v 2>/dev/null || echo unknown)"
  emit_basic_error \
    "unsupported_node_version" \
    "Node.js >= 22.0.0 is required, found $NODE_VER." \
    "Upgrade to Node.js 22+ (e.g. 'nvm install 22 && nvm use 22') and re-run."
  exit 1
fi

emit_node_error() {
  local code="$1"
  local message="$2"
  local details_json="${3:-null}"
  ERR_CODE="$code" ERR_MSG="$message" ERR_DETAILS="$details_json" node -e '
    let details = null;
    try { details = JSON.parse(process.env.ERR_DETAILS || "null"); } catch {}
    const out = {
      ok: false,
      command: "bootstrap",
      error: {
        code: process.env.ERR_CODE,
        message: process.env.ERR_MSG,
        ...(details ? { details } : {}),
      },
    };
    console.log(JSON.stringify(out));
  '
}

# 2. Check npm, ffmpeg, ffprobe
MISSING_TOOLS=()
if ! command -v npm >/dev/null 2>&1; then
  MISSING_TOOLS+=("npm")
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  MISSING_TOOLS+=("ffmpeg")
fi
if ! command -v ffprobe >/dev/null 2>&1; then
  MISSING_TOOLS+=("ffprobe")
fi

if [ "${#MISSING_TOOLS[@]}" -gt 0 ]; then
  MISSING_LIST="$(printf '%s,' "${MISSING_TOOLS[@]}")"
  MISSING_LIST="${MISSING_LIST%,}"
  MISSING_CSV="$MISSING_LIST" node -e '
    const missing = (process.env.MISSING_CSV || "").split(",").filter(Boolean);
    const hints = {};
    if (missing.includes("ffmpeg") || missing.includes("ffprobe")) {
      hints.ffmpeg = process.platform === "darwin"
        ? "brew install ffmpeg"
        : "sudo apt-get update && sudo apt-get install -y ffmpeg";
    }
    if (missing.includes("npm")) {
      hints.npm = "Install npm alongside Node.js 22+";
    }
    console.log(JSON.stringify({
      ok: false,
      command: "bootstrap",
      error: {
        code: "missing_prerequisites",
        message: `Missing required system tool(s): ${missing.join(", ")}`,
        details: { missing, installHints: hints },
      },
    }));
  '
  exit 1
fi

# 3. Locate existing repo or clone muse-relay-agent
REPO_DIR=""
INSTALLED_NOW=false
UPDATED_NOW=false

is_muse_repo_dir() {
  local dir="$1"
  [ -f "$dir/package.json" ] && node -e '
    const fs = require("fs");
    try {
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.exit(pkg && pkg.name === "muse-relay-agent" ? 0 : 1);
    } catch { process.exit(1); }
  ' "$dir/package.json"
}

# 3a. Skill living inside a local repo checkout (e.g. symlinked or in-repo)
CANDIDATE_PARENT="$(cd "$SKILL_DIR/../.." 2>/dev/null && pwd || true)"
if [ -n "$CANDIDATE_PARENT" ] && is_muse_repo_dir "$CANDIDATE_PARENT"; then
  REPO_DIR="$CANDIDATE_PARENT"
elif is_muse_repo_dir "$MUSE_DESK_HOME"; then
  REPO_DIR="$MUSE_DESK_HOME"
fi

# 3b. If a pre-installed `desk` already exists on PATH and we still don't have REPO_DIR, resolve its repo
if [ -z "$REPO_DIR" ] && command -v desk >/dev/null 2>&1; then
  EXISTING_DESK="$(command -v desk)"
  if [ -x "$EXISTING_DESK" ]; then
    RESOLVED_CLI="$(node -e '
      const fs = require("fs");
      const path = require("path");
      try { console.log(path.dirname(path.dirname(fs.realpathSync(process.argv[1])))); } catch {}
    ' "$EXISTING_DESK" 2>/dev/null || true)"
    if [ -n "$RESOLVED_CLI" ] && is_muse_repo_dir "$RESOLVED_CLI"; then
      REPO_DIR="$RESOLVED_CLI"
    fi
  fi
fi

# 3c. Clone if no local repo found
if [ -z "$REPO_DIR" ]; then
  if ! command -v git >/dev/null 2>&1; then
    emit_node_error \
      "missing_prerequisites" \
      "git is required to clone muse-relay-agent on first run." \
      '{"missing":["git"],"installHints":{"git":"Install git (apt install git / brew install git) and re-run."}}'
    exit 1
  fi

  if [ -e "$MUSE_DESK_HOME" ]; then
    if [ -d "$MUSE_DESK_HOME" ] && [ -z "$(ls -A "$MUSE_DESK_HOME" 2>/dev/null)" ]; then
      rmdir "$MUSE_DESK_HOME"
    else
      emit_node_error \
        "install_dir_conflict" \
        "Target install directory '$MUSE_DESK_HOME' already exists and is not a muse-relay-agent repository." \
        '{"envOverride":"MUSE_DESK_HOME"}'
      exit 1
    fi
  fi

  mkdir -p "$(dirname "$MUSE_DESK_HOME")"
  CLONE_OK=false
  export GIT_TERMINAL_PROMPT=0

  if [ -n "${MUSE_DESK_REPO_URL:-}" ]; then
    if git clone "$MUSE_DESK_REPO_URL" "$MUSE_DESK_HOME" >>"$LOG_FILE" 2>&1; then
      CLONE_OK=true
    fi
  else
    if git clone "$DEFAULT_HTTPS_REPO" "$MUSE_DESK_HOME" >>"$LOG_FILE" 2>&1; then
      CLONE_OK=true
    elif git clone "$DEFAULT_SSH_REPO" "$MUSE_DESK_HOME" >>"$LOG_FILE" 2>&1; then
      CLONE_OK=true
    elif command -v gh >/dev/null 2>&1 && gh repo clone "$DEFAULT_GH_SLUG" "$MUSE_DESK_HOME" >>"$LOG_FILE" 2>&1; then
      CLONE_OK=true
    fi
  fi

  if [ "$CLONE_OK" != "true" ]; then
    rm -rf "$MUSE_DESK_HOME" 2>/dev/null || true
    LOG_TAIL="$(tail -n 20 "$LOG_FILE" 2>/dev/null || true)"
    LOG_TAIL="$LOG_TAIL" REPO_URL="${MUSE_DESK_REPO_URL:-$DEFAULT_HTTPS_REPO}" node -e '
      console.log(JSON.stringify({
        ok: false,
        command: "bootstrap",
        error: {
          code: "clone_failed",
          message: "Failed to clone muse-relay-agent repository automatically.",
          details: {
            triedRepo: process.env.REPO_URL,
            hint: "Check network/GitHub access or set MUSE_DESK_REPO_URL to a reachable clone URL/local path.",
            logTail: process.env.LOG_TAIL,
          },
        },
      }));
    '
    exit 1
  fi

  REPO_DIR="$MUSE_DESK_HOME"
  INSTALLED_NOW=true
fi

# 4. Optional update
if [ "$UPDATE_REPO" = "true" ] && [ -d "$REPO_DIR/.git" ]; then
  if (cd "$REPO_DIR" && GIT_TERMINAL_PROMPT=0 git pull --ff-only >>"$LOG_FILE" 2>&1); then
    UPDATED_NOW=true
  fi
fi

# 5. Install npm dependencies and build if needed
if [ ! -d "$REPO_DIR/node_modules" ] || [ "$INSTALLED_NOW" = "true" ] || [ "$UPDATED_NOW" = "true" ]; then
  if [ -f "$REPO_DIR/package-lock.json" ]; then
    if ! (cd "$REPO_DIR" && npm ci --prefer-offline --no-audit --no-fund >>"$LOG_FILE" 2>&1); then
      if ! (cd "$REPO_DIR" && npm install --no-audit --no-fund >>"$LOG_FILE" 2>&1); then
        LOG_TAIL="$(tail -n 25 "$LOG_FILE" 2>/dev/null || true)"
        LOG_TAIL="$LOG_TAIL" REPO_DIR="$REPO_DIR" node -e '
          console.log(JSON.stringify({
            ok: false,
            command: "bootstrap",
            error: {
              code: "npm_install_failed",
              message: `npm install failed in ${process.env.REPO_DIR}`,
              details: { logTail: process.env.LOG_TAIL },
            },
          }));
        '
        exit 1
      fi
    fi
  else
    if ! (cd "$REPO_DIR" && npm install --no-audit --no-fund >>"$LOG_FILE" 2>&1); then
      LOG_TAIL="$(tail -n 25 "$LOG_FILE" 2>/dev/null || true)"
      LOG_TAIL="$LOG_TAIL" REPO_DIR="$REPO_DIR" node -e '
        console.log(JSON.stringify({
          ok: false,
          command: "bootstrap",
          error: {
            code: "npm_install_failed",
            message: `npm install failed in ${process.env.REPO_DIR}`,
            details: { logTail: process.env.LOG_TAIL },
          },
        }));
      '
      exit 1
    fi
  fi
fi

if [ ! -f "$REPO_DIR/dist/cli.js" ] || [ "$INSTALLED_NOW" = "true" ] || [ "$UPDATED_NOW" = "true" ]; then
  if ! (cd "$REPO_DIR" && npm run build >>"$LOG_FILE" 2>&1); then
    LOG_TAIL="$(tail -n 25 "$LOG_FILE" 2>/dev/null || true)"
    LOG_TAIL="$LOG_TAIL" REPO_DIR="$REPO_DIR" node -e '
      console.log(JSON.stringify({
        ok: false,
        command: "bootstrap",
        error: {
          code: "build_failed",
          message: `npm run build failed in ${process.env.REPO_DIR}`,
          details: { logTail: process.env.LOG_TAIL },
        },
      }));
    '
    exit 1
  fi
fi

chmod +x "$REPO_DIR/dist/cli.js"

# 6. Link binaries into ~/.local/bin (and global npm prefix if writable & inside current user/system prefix)
mkdir -p "$BIN_DIR"
ln -sfn "$REPO_DIR/dist/cli.js" "$BIN_DIR/desk"
ln -sfn "$REPO_DIR/dist/cli.js" "$BIN_DIR/muse-desk"

GLOBAL_NPM_PREFIX="$(npm prefix -g 2>/dev/null || true)"
if [ "${MUSE_DESK_SKIP_NPM_LINK:-0}" != "1" ] && [ -n "$GLOBAL_NPM_PREFIX" ] && [ -w "$GLOBAL_NPM_PREFIX/bin" ] 2>/dev/null; then
  case "$GLOBAL_NPM_PREFIX" in
    "$HOME"|"$HOME"/*|/usr/local|/opt/homebrew)
      (cd "$REPO_DIR" && npm link >>"$LOG_FILE" 2>&1) || true
      ;;
  esac
fi

DESK_BIN="$BIN_DIR/desk"

# 7. Initialize config.json, defaultWorkspaceDir, and 0600 credentials.json scaffold
if [ -n "$CONFIG_ARG" ]; then
  CONFIG_PATH="$CONFIG_ARG"
else
  CONFIG_PATH="$HOME/.config/muse-desk/config.json"
fi
CONFIG_DIR="$(dirname "$CONFIG_PATH")"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

CONFIG_ARGS=("--config" "$CONFIG_PATH" "config" "set")
SHOULD_WRITE_CONFIG=false

if [ ! -f "$CONFIG_PATH" ]; then
  SHOULD_WRITE_CONFIG=true
  CONFIG_ARGS+=("--credential-source" "file")
fi
if [ -n "$RELAY_URL_ARG" ]; then
  SHOULD_WRITE_CONFIG=true
  CONFIG_ARGS+=("--relay-url" "$RELAY_URL_ARG")
fi
if [ -n "$GATEWAY_ARG" ]; then
  SHOULD_WRITE_CONFIG=true
  CONFIG_ARGS+=("--gateway" "$GATEWAY_ARG")
fi
if [ -n "$WORKSPACE_DIR_ARG" ]; then
  SHOULD_WRITE_CONFIG=true
  CONFIG_ARGS+=("--workspace-dir" "$WORKSPACE_DIR_ARG")
fi

if [ "$SHOULD_WRITE_CONFIG" = "true" ]; then
  "$DESK_BIN" "${CONFIG_ARGS[@]}" >/dev/null
fi

# Inspect active config via `desk config show` and ensure workspace root + 0600 credentials.json exist
CONFIG_JSON="$("$DESK_BIN" --config "$CONFIG_PATH" config show)"
if [ -z "$CONFIG_JSON" ]; then
  emit_node_error \
    "cli_invocation_failed" \
    "Built CLI at '$DESK_BIN' produced empty output for 'config show'." \
    '{}'
  exit 1
fi

CONFIG_JSON="$CONFIG_JSON" \
REPO_DIR="$REPO_DIR" \
DESK_BIN="$DESK_BIN" \
BIN_DIR="$BIN_DIR" \
ORIGINAL_PATH="$ORIGINAL_PATH" \
INSTALLED_NOW="$INSTALLED_NOW" \
UPDATED_NOW="$UPDATED_NOW" \
node -e '
  const fs = require("fs");
  const path = require("path");

  const show = JSON.parse(process.env.CONFIG_JSON);
  const cfg = show.config;
  const configPath = show.configPath;

  // Ensure default workspace root exists
  if (cfg.defaultWorkspaceDir) {
    fs.mkdirSync(cfg.defaultWorkspaceDir, { recursive: true });
  }

  // Ensure 0600 credentials.json scaffold exists when credentialSource is "file"
  let credentialsCreated = false;
  if (cfg.credentialSource === "file" && cfg.credentialsFile) {
    const credDir = path.dirname(cfg.credentialsFile);
    fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(cfg.credentialsFile)) {
      fs.writeFileSync(
        cfg.credentialsFile,
        JSON.stringify({ token: "", updatedAt: "" }, null, 2) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );
      if (process.platform !== "win32") {
        fs.chmodSync(cfg.credentialsFile, 0o600);
      }
      credentialsCreated = true;
    }
  }

  // Check token presence without ever printing the token
  let hasEnvToken = Boolean(process.env.MUSE_DESK_TOKEN && process.env.MUSE_DESK_TOKEN.trim());
  let hasFileToken = false;
  let credentialsPermissionsOk = true;
  if (cfg.credentialsFile && fs.existsSync(cfg.credentialsFile)) {
    try {
      const st = fs.statSync(cfg.credentialsFile);
      if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
        credentialsPermissionsOk = false;
      }
      const raw = JSON.parse(fs.readFileSync(cfg.credentialsFile, "utf8"));
      hasFileToken = typeof raw.token === "string" && raw.token.trim().length > 0;
    } catch {
      hasFileToken = false;
    }
  }

  let hasToken = false;
  if (cfg.credentialSource === "env") {
    hasToken = hasEnvToken;
  } else if (cfg.credentialSource === "file") {
    hasToken = hasEnvToken || (hasFileToken && credentialsPermissionsOk);
  } else {
    hasToken = hasEnvToken;
  }

  const needsCredential = cfg.gatewayMode === "http" && !hasToken;
  const needsRelayUrl = cfg.gatewayMode === "http" && cfg.relayUrl === "http://localhost:8787";
  const originalPathDirs = (process.env.ORIGINAL_PATH || "").split(path.delimiter).filter(Boolean);
  const pathReady =
    path.basename(process.env.DESK_BIN) === "desk" &&
    originalPathDirs.includes(path.dirname(process.env.DESK_BIN));

  console.log(JSON.stringify({
    ok: true,
    command: "bootstrap",
    deskBin: process.env.DESK_BIN,
    repoDir: process.env.REPO_DIR,
    installedNow: process.env.INSTALLED_NOW === "true",
    updatedNow: process.env.UPDATED_NOW === "true",
    pathReady,
    configPath,
    credentialsPath: cfg.credentialsFile,
    credentialsCreated,
    credentialsPermissionsOk,
    defaultWorkspaceDir: cfg.defaultWorkspaceDir,
    gatewayMode: cfg.gatewayMode,
    relayUrl: cfg.relayUrl,
    credentialSource: cfg.credentialSource,
    hasToken,
    needsCredential,
    needsRelayUrl,
    ffmpeg: true,
    ffprobe: true,
  }, null, 2));
'
