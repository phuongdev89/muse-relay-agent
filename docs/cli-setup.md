# Muse Relay Agent (`muse-desk`)

> Local Desk CLI, crash-safe workspace manager, and Agent Skill for orchestrating end-to-end video production with **Muse Relay Studio** from **Codex** and **Antigravity**.

`muse-relay-agent` lets a desktop coding agent take a user brief from initial storyboard planning through idempotent remote image/video generation, optional agent group collaboration, local FFmpeg assembly, `ffprobe` quality verification, and final export upload—while keeping local intent state in `project.json` and syncing against the `/api/desk/v1` Relay Gateway (backed directly by Muse4AI on Relay; the legacy Helper protocol is retired).

Standard workflow for both **Codex** and **Antigravity**: `bootstrap → capabilities → init (or sync) → plan → resume → retry (when needed) → export`. Use the `deskBin` path returned by `scripts/bootstrap.sh` (prefer `muse-desk` over `desk` on Windows).

---

## Prerequisites

- **Node.js** `>= 22.0.0`
- **`ffmpeg`** and **`ffprobe`** available on `PATH`

---

## Installation & Build

```bash
git clone <repo-url> muse-relay-agent
cd muse-relay-agent
npm install
npm run build
```

Optional: link the `desk` and `muse-desk` binaries globally so desktop agents can invoke `desk` from any directory:

```bash
npm link
desk --help
```

Without `npm link`, run the compiled CLI directly with `node dist/cli.js ...`.

---

## Quick Start

### Option A: Mock Gateway Mode (Local Development & Acceptance)

Test the full 40-second 5-scene workflow locally without a running Relay server:

```bash
npm run build
bash examples/run-acceptance-demo.sh
```

Or run the commands step-by-step:

```bash
# 1. Configure Mock Gateway
node dist/cli.js config set \
  --gateway mock \
  --mock-state /tmp/desk-demo/mock-state.json \
  --workspace-dir /tmp/desk-demo/workspace

# 2. Check Gateway capabilities before splitting scene durations
node dist/cli.js capabilities

# 3. Initialize workspace + remote project + optional group room
node dist/cli.js init \
  --workspace /tmp/desk-demo/workspace \
  --title "Lantern Valley" \
  --topic "A small paper lantern spirit guides a lost red fox home" \
  --duration 40 \
  --aspect-ratio 16:9 \
  --group

# 4. Generate storyboard files and sync revision 1 to Relay
node dist/cli.js plan --workspace /tmp/desk-demo/workspace

# 5. Dispatch & poll all scene jobs (start, end, video), download & verify assets
node dist/cli.js resume --workspace /tmp/desk-demo/workspace --poll-interval-ms 50

# 6. Assemble with FFmpeg, verify duration ±1 frame with ffprobe, and upload export
node dist/cli.js export --workspace /tmp/desk-demo/workspace --fps 24
```

### Option B: HTTP Gateway Mode (Real Muse Relay)

Point `muse-desk` at your Muse Relay Gateway and supply your Desk bearer token in **one** place—either environment / `.env` (`MUSE_DESK_TOKEN`) or inside `~/.config/muse-desk/config.yaml` (`0600` permissions; see [docs/configuration.md](configuration.md)):

```bash
# Single-file YAML setup (writes ~/.config/muse-desk/config.yaml with 0600 permissions)
node dist/cli.js config set \
  --gateway http \
  --relay-url https://relay.example.com \
  --token "<your-desk-bearer-token>"

# Or use .env / shell env:
# export MUSE_DESK_RELAY_URL="https://relay.example.com"
# export MUSE_DESK_TOKEN="<your-desk-bearer-token>"

node dist/cli.js capabilities
```

Never paste tokens or secrets into agent chat or `project.json`.

---

## Desktop Agent Integration (Codex & Antigravity)

The skill package at [`skills/muse-desk/`](../skills/muse-desk/SKILL.md) uses standard YAML frontmatter (`name: muse-desk`), includes a self-contained [`scripts/bootstrap.sh`](../skills/muse-desk/scripts/bootstrap.sh), and works with both **Codex** and **Antigravity**.

1. **Install or symlink `skills/muse-desk`** (you can copy only `skills/muse-desk/` to a fresh machine that has Node.js `>= 22`, `git`, `ffmpeg`, and `ffprobe`):
   - **Codex:** symlink or copy `skills/muse-desk` into your Codex skills directory (e.g., `~/.codex/skills/muse-desk`):
     ```bash
     mkdir -p ~/.codex/skills
     ln -sfn "$(pwd)/skills/muse-desk" ~/.codex/skills/muse-desk
     ```
   - **Antigravity:** symlink or copy `skills/muse-desk` into your Antigravity skills directory (e.g., `~/.gemini/config/skills/muse-desk` or workspace `.agent/skills/muse-desk`):
     ```bash
     mkdir -p ~/.gemini/config/skills
     ln -sfn "$(pwd)/skills/muse-desk" ~/.gemini/config/skills/muse-desk
     ```
2. **Give the desktop agent a brief** (for example: *"Create a 40-second animated short using the `muse-desk` skill in `./my-video`"*).
   - On first run, **Step 0 (`scripts/bootstrap.sh`)** automatically clones and builds `muse-relay-agent` (into `~/.local/share/muse-relay-agent` if `desk` is not already installed), links `desk` / `muse-desk` into `~/.local/bin`, creates `~/muse-desk-workspaces`, writes a single `0600` `~/.config/muse-desk/config.yaml` (if absent), and checks whether `token` is set via `config.yaml`, `.env`, or `MUSE_DESK_TOKEN`.

---

## Repository Layout

```text
muse-relay-agent/
├── contracts/
│   └── desk-v1.openapi.yaml      # Canonical /api/desk/v1 OpenAPI 3.1 contract
├── docs/
│   ├── cli-reference.md          # Complete CLI commands, flags, and JSON schemas
│   └── configuration.md          # Single-file YAML, .env, env vars, and security
├── examples/
│   ├── README.md                 # Acceptance sample guide
│   ├── brief-40s.md              # 40-second Lantern Valley acceptance brief
│   ├── scenes-40s.json           # 5-scene x 8s storyboard fixture
│   └── run-acceptance-demo.sh    # End-to-end reproducible acceptance script
├── skills/
│   └── muse-desk/
│       ├── SKILL.md              # Agent Skill for Codex & Antigravity
│       ├── scripts/
│       │   └── bootstrap.sh      # Auto-clone/build, link CLI, init single 0600 config.yaml
│       └── references/
│           └── cli-workflow.md   # Payloads, error handling, and recovery playbook
├── src/
│   ├── cli.ts                    # JSON-first CLI entry point (`desk` / `muse-desk`)
│   ├── config.ts                 # Config loader, 0600 credentials, secret redaction
│   ├── manifest.ts               # Atomic `project.json` manager & path traversal guards
│   ├── fsAtomic.ts               # Temp-file + fsync + rename atomic writes
│   ├── types.ts                  # Manifest & /api/desk/v1 DTO TypeScript types
│   ├── client/                   # HTTP client, stateful Mock adapter, FFmpeg mock media
│   ├── commands/                 # Subcommand handlers (`init`, `plan`, `status`, ...)
│   └── workflow/                 # Planner, orchestrator, recovery, media verification, editor
└── tests/
    ├── fixtures/                 # OpenAPI contract fixtures
    ├── phase1.test.ts            # Config, manifest, HTTP client, and Mock adapter tests
    └── phase2.test.ts            # Full 40s CLI e2e, crash recovery, and export tests
```

---

## Workspace Layout

Each project workspace created by `desk init` has the following structure:

| Path | Purpose |
| --- | --- |
| `project.json` | Atomic local manifest (`schemaVersion: 1`, brief, `projectId`, `storyboardRevision`, `groupId`, `scenes`, `pendingIntents`, `idempotencyKeys`, `jobs`, `assets`, `exports`). Uses workspace-relative POSIX paths only. |
| `refs/` | Reference images copied by `desk init --ref <file>`. |
| `storyboard/` | `script.md`, `characters.md`, and machine-readable `storyboard.json` synced to Relay. |
| `assets/` | Downloaded and verified scene outputs (`assets/<sceneId>/start.png`, `end.png`, `video.mp4`). |
| `audio/` | User-supplied or fallback synthesized audio (`ambient.wav`) and subtitles (`subtitles.srt`). |
| `edit/` | Normalized intermediate clips (`norm-scene-*.mp4`), `concat.txt`, `timeline.json`, and `review.mp4`. |
| `exports/` | Final assembled `final.mp4` and `qa-report.json` (`ffprobe` + continuity + audio/subtitle checks). |

---

## Running Tests

```bash
npm run typecheck
npm run build
npm test
```

---

## Documentation

- [Configuration & Security Guide](configuration.md)
- [CLI Reference](cli-reference.md)
- [Desktop Agent Skill (`muse-desk`)](../skills/muse-desk/SKILL.md)
- [40-Second Acceptance Demo](../examples/README.md)
- [Gateway OpenAPI Contract](../contracts/desk-v1.openapi.yaml)
