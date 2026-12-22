# CLI Reference (`desk` / `muse-desk`)

Both `desk` and `muse-desk` invoke the same JSON-first CLI (`dist/cli.js`). Every command writes a single JSON payload to stdout.

---

## Output Envelope

### Success (`exit code 0`)

```json
{
  "ok": true,
  "command": "<command>",
  "...": "..."
}
```

### Error (`exit code 1`)

```json
{
  "ok": false,
  "command": "<command>",
  "error": {
    "code": "unknown_command",
    "message": "Unknown command 'foo'. Run with --help to list commands.",
    "status": 409,
    "retryable": false,
    "request_id": "req_...",
    "details": {}
  }
}
```

(`status`, `retryable`, `request_id`, and `details` are included when present on `GatewayError` or `CliError`. Common codes include `missing_token`, `unauthorized`, `insufficient_scope`, `not_found`, `muse4ai_not_configured`, `groups_disabled`, `slot_exhausted`, `revision_conflict`, and `idempotency_conflict`. All sensitive fields are redacted automatically.)

---

## Global Flags

Global flags may appear before or after the command name:

| Flag | Short | Description |
| --- | --- | --- |
| `--workspace <dir>` | `-w` | Target project workspace directory (defaults to current working directory). |
| `--relay-url <url>` | — | Override `relayUrl` from config for this invocation. |
| `--gateway <http\|mock>` | — | Override `gatewayMode` (`http` or `mock`) for this invocation. |
| `--mock-state <path>` | — | Override `mockStatePath` when using `--gateway mock`. |
| `--config <path>` | `-c` | Path to `config.yaml` (or `.json`; overrides `MUSE_DESK_CONFIG`). |
| `--env-file <path>` | — | Path to a `.env` file (overrides `MUSE_DESK_ENV_FILE`). |
| `--compact` | — | Print minified single-line JSON instead of pretty-printed JSON. |
| `--help` | `-h` | Show top-level help or usage string for a specific command. |

---

## Commands

### `config`

Inspect or update Desk configuration (`~/.config/muse-desk/config.yaml`, written with `0600` permissions).

```bash
desk config show [--config <path>] [--env-file <path>]
desk config set [--config <path>] [--env-file <path>] [--relay-url <url>] \
  [--gateway <http|mock>] [--token <token>] [--mock-state <path>] \
  [--workspace-dir <dir>] [--credential-source <auto|env|yaml|keychain-ref>] \
  [--keychain-ref <ref>]
```

**`config show` output:**

```json
{
  "ok": true,
  "command": "config show",
  "configPath": "/home/user/.config/muse-desk/config.yaml",
  "hasToken": true,
  "config": {
    "relayUrl": "http://localhost:8787",
    "credentialSource": "auto",
    "token": "sk-***[REDACTED:51]",
    "defaultWorkspaceDir": "/home/user/muse-desk-workspaces",
    "gatewayMode": "mock",
    "mockStatePath": "/home/user/.config/muse-desk/mock-gateway-state.json"
  }
}
```

---

### `capabilities`

Query `GET /api/desk/v1/capabilities` to inspect enabled media modes, supported video durations, reference asset limits, keyframe support, quality presets (`quality_presets`), and available agents.

```bash
desk capabilities [--relay-url <url>] [--gateway <http|mock>]
```

**Output:**

```json
{
  "ok": true,
  "command": "capabilities",
  "capabilities": {
    "api_version": "1.0.0",
    "orchestrators": ["desk", "cinema_manager"],
    "image": {
      "enabled": true,
      "supported_aspect_ratios": ["16:9", "9:16", "1:1", "4:5", "3:4"],
      "max_reference_assets": 4,
      "max_file_size_mb": 20,
      "max_prompt_chars": 4000
    },
    "video": {
      "enabled": true,
      "supported_durations_seconds": [4, 5, 6, 8],
      "max_duration_seconds": 8,
      "supported_aspect_ratios": ["16:9", "9:16", "1:1"],
      "max_reference_assets": 2,
      "max_file_size_mb": 50,
      "supports_start_end_frames": true
    },
    "groups_enabled": true,
    "polling_interval_ms": 500,
    "idempotency_ttl_seconds": 86400,
    "available_agents": [
      {
        "id": "agent-visual-01",
        "name": "Visual Agent",
        "capabilities": ["chat", "image"],
        "live": true
      },
      {
        "id": "agent-motion-01",
        "name": "Motion Agent",
        "capabilities": ["chat", "video"],
        "live": true
      }
    ]
  }
}
```

---

### `init`

Initialize workspace subdirectories (`refs/`, `storyboard/`, `assets/`, `audio/`, `edit/`, `exports/`), copy `--ref` files into `refs/`, write `project.json`, and create the remote Studio project (`orchestrator: "desk"`).

```bash
desk init --workspace <dir> --title <title> \
  [--topic <topic>] [--brief <summary>] [--duration 40] \
  [--aspect-ratio 16:9] [--style <style>] [--ref <file>...] \
  [--recipient <uuid>...] [--openai-agent-id <uuid>] \
  [--group [name]] [--no-remote] [--overwrite]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--title <title>` | required | Project title (1–80 chars). |
| `--topic <topic>` | `<title>` | Story topic / premise. |
| `--brief <summary>` | `<topic>` | Production summary (max 500 chars). |
| `--duration <seconds>` | `40` | Target final video duration in seconds (`> 0`). |
| `--aspect-ratio <ratio>` | `"16:9"` | Aspect ratio (`16:9`, `9:16`, `1:1`, `4:5`, `3:4`). |
| `--style <style>` | — | Visual style descriptor added to prompts. |
| `--ref <file>` | `[]` | Repeatable path to a reference image copied into `refs/`. |
| `--recipient <uuid>` | `[]` | Repeatable Relay agent recipient UUID assigned to the project (`muse_recipients`). |
| `--openai-agent-id <uuid>` | — | Optional Relay OpenAI collaborator agent UUID (`openai_agent_id`). |
| `--group [name]` | — | Optionally create and link a project group room (defaults to `"<title> Room"`). |
| `--no-remote` | `false` | Initialize locally only; `resume` will replay the `create_project` intent later. |
| `--overwrite` | `false` | Allow overwriting an existing `project.json`. |

To work on an existing Relay project from a new workspace, attach to its ID.

```bash
desk init --workspace <dir> --project-id <id>
```

Attach reads the existing project, its storyboard and jobs, and downloads verified copies of project reference images. The Desk credential must already have access to the project. The response includes `attached: true` and `remoteCreated: false`. Running it again in the same workspace refreshes the local copy. A workspace linked to a different project is an error. Use the project creation flags in a separate invocation.

**Output:**

```json
{
  "ok": true,
  "command": "init",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "webUrl": "https://mock.relay.local/studio/projects/proj_b4300b375cea",
  "orchestrator": "desk",
  "stateRevision": 1,
  "storyboardRevision": 0,
  "groupId": "grp_d2d783040941",
  "group": {
    "id": "grp_d2d783040941",
    "name": "Lantern Valley Production Room",
    "members": [
      { "id": "owner-01", "name": "Owner", "kind": "owner" },
      { "id": "agent-visual-01", "name": "Visual Agent", "kind": "agent", "role": "chat/image" },
      { "id": "agent-motion-01", "name": "Motion Agent", "kind": "agent", "role": "chat/video" }
    ]
  },
  "referenceFiles": ["refs/fox-ref.png"],
  "remoteCreated": true
}
```

---

### `plan`

Inspect Relay capabilities, upload `refs/*` (deduplicated by SHA-256), generate `storyboard/script.md`, `storyboard/characters.md`, and `storyboard/storyboard.json`, and sync `PUT /projects/{id}/storyboard` with optimistic revision locking.

```bash
desk plan --workspace <dir> [--scenes-file <json>] [--force]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--scenes-file <json>` | — | Custom storyboard JSON file (`cinemaflow-canvas-v2` exported from Canvas, array of scenes, `{ scenes: [...] }`, or `{ put_request: { scenes: [...] } }`). Run `desk sample` to print a template. |
| `--force` | `false` | Required if `storyboardRevision > 0` to push a new revision. |

**Output:**

```json
{
  "ok": true,
  "command": "plan",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "storyboardRevision": 1,
  "stateRevision": 2,
  "totalDurationSeconds": 40,
  "supportedVideoDurations": [4, 5, 6, 8],
  "uploadedReferenceAssetIds": ["asset_ref_01"],
  "storyboardFiles": {
    "script": "storyboard/script.md",
    "characters": "storyboard/characters.md",
    "storyboard": "storyboard/storyboard.json"
  },
  "scenes": [
    {
      "id": "scene-1",
      "name": "Misty Awakening",
      "role": "hook",
      "durationSeconds": 8,
      "status": "planned",
      "referenceAssetIds": ["asset_ref_01"]
    }
  ]
}
```

---

### `character-reference`

Add an image to the reference node on the canvas for an existing project. Use a file from disk, a same-project asset ID, or a prompt for the configured image agent. The command stores a verified copy under `refs/` for future scene plans. Relay must advertise `supports_character_reference`.

```bash
desk character-reference --workspace <dir> --file ./character.png [--prompt "Character description"]
desk character-reference --workspace <dir> --asset <assetId> [--prompt "Character description"]
desk character-reference --workspace <dir> --prompt "Character sheet with front and side views" [--agent-id <id>] [--timeout-ms <ms>]
desk character-reference --workspace <dir> --prompt "Updated character prompt" --prompt-only
desk character-reference --workspace <dir> --clear [--asset <assetId>]
```

### `project-config`

Update the project canvas configuration node (`aspectRatio`, `genCountPerNode`, `videoGenCountPerNode`, `videoDuration`, `qualityTier`, `qaMode`) or per-scene candidate counts.

```bash
desk project-config --workspace <dir> [--quality-tier <fast|balanced|strict>] [--qa-mode <none|careful|strict>] \
  [--aspect-ratio <16:9|9:16|1:1|4:5|3:4>] [--image-count <n>] [--video-count <n>] [--video-duration <sec>] \
  [--scene <sceneId> | --from-scene <sceneId>]
```

- `--quality-tier <fast|balanced|strict>`:
  - `fast`: `image_count=4`, `video_count=1`, `qa_mode=none` (4 image candidates can still be selected via `select-frame`; 1 video auto-completes without candidate QA).
  - `balanced`: `image_count=8`, `video_count=4`, `qa_mode=careful` (enforces candidate review across `resume` and `retry` even when `--review-candidates` is omitted).
  - `strict`: `image_count=ceil(capable_image/2)`, `video_count=ceil(capable_video/2)`, `qa_mode=strict` (`min_qa_pass_score=85`, enforces QA even when `--review-candidates` is omitted and reports `thresholdReachable` / `thresholdWarning` when live capable workers are below `required_min_workers`).
- `--qa-mode <none|careful|strict>`: Override `qa_mode` explicitly (`none` disables candidate QA even if `--review-candidates` is passed; `careful`/`strict` enables candidate QA).
- Project-wide updates call `PATCH /api/desk/v1/projects/{id}/config` **before** updating `project.json` so Gateway validation errors (`invalid_quality_tier`, `invalid_qa_mode`, `cinema_manager_controls_production`) leave the local manifest untouched.
- `--scene` and `--from-scene` only accept `--image-count` and `--video-count`.

### `attach-asset`

Upload a local image (`PNG`, `JPEG`, or `WebP`) and attach it directly to a single scene node (`start`, `end`, or `video` reference) without broadcasting it to other scenes.

```bash
desk attach-asset --workspace <dir> --scene <Sxx> --file <path> [--node start|video|end]
```

- `--node` defaults to `start`.
- For `start` or `end`, uploads with `X-Target-Key: <sceneIndex>:startFrame` (or `endFrame`), stores the local copy outside `refs/`, and marks that scene's start/end frame as verified so `desk resume` skips regenerating it and uses it as video input.
- For `video` (supported in `ingredients` mode only), uploads the image as a scene reference and syncs `reference_asset_ids` on that scene (respecting `max_reference_assets`).

### `revise`

Revise a single scene's prompts, duration, continuity notes, or reference assets in an existing project via `PATCH /api/desk/v1/projects/{id}/scenes/{sceneId}`. Only the target scene is updated; all other scenes, scene order, jobs, and existing media selections are preserved. `revise` never uploads local files, never sends a full storyboard `PUT`, and never auto-dispatches retry jobs (`nodesToRetry` is informational only).

```bash
desk revise --workspace <dir> --scene <sceneId> \
  [--start-prompt <text>] [--end-prompt <text>] [--video-prompt <text>] \
  [--duration-seconds <int>] [--continuity-notes <text>] \
  [--reference-asset-ids <csv>] [--add-ref <assetId>...] [--remove-ref <assetId>...] \
  [--clear-refs] [--expected-revision <int>]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--scene <sceneId>` | required | Target scene ID to update. |
| `--start-prompt <text>` | — | Updated Start frame prompt (non-empty). |
| `--end-prompt <text>` | — | Updated End frame prompt (non-empty). |
| `--video-prompt <text>` | — | Updated Video prompt (non-empty). |
| `--duration-seconds <int>` | — | Integer duration in `4..10` supported by `capabilities.video.supported_durations_seconds`. |
| `--continuity-notes <text>` | — | Updated continuity/editorial trim notes; pass `""` to clear notes. |
| `--reference-asset-ids <csv>` | — | Comma-separated project asset IDs replacing scene references (preserves order, deduplicates; pass `""` to clear all references; blank CSV entries like `"a,,b"` are rejected). |
| `--add-ref <assetId>` | `[]` | Repeatable project asset ID (uploaded or generated output from another scene in the same project) to append in order if not already present. |
| `--remove-ref <assetId>` | `[]` | Repeatable asset ID to remove from scene references. |
| `--clear-refs` | `false` | Clear all reference assets on the scene. |
| `--expected-revision <int>` | synced from Relay | Explicit optimistic concurrency `stateRevision`; when omitted, Desk verifies local storyboard scenes have not diverged from Relay before patching. |

**Constraints & conflict rules:**
- At least one edit flag must be supplied (`--expected-revision` alone is rejected).
- Conflicting reference combinations are rejected early (`invalid_arguments`): `--reference-asset-ids` with `--clear-refs`, either `--reference-asset-ids` or `--clear-refs` with `--add-ref`/`--remove-ref`, or the same asset ID in both `--add-ref` and `--remove-ref`.
- Scene reference limits follow studio type: max `2` for `start_end_frames` and max `5` for `ingredients`.
- On local persistence failure after a successful Gateway update, Desk rolls back `project.json` and `storyboard/*` atomically and returns `local_sync_required` instructing you to run `desk status --sync`.

**Example (`revise`):**

```bash
desk revise --workspace ./my-project --scene scene-2 \
  --video-prompt "Smooth dolly tracking shot along the river stones" \
  --duration-seconds 6 \
  --add-ref asset_scene1_start \
  --continuity-notes "Match lantern glow from scene-1"
```

**Output:**

```json
{
  "ok": true,
  "command": "revise",
  "projectId": "proj_b4300b375cea",
  "sceneId": "scene-2",
  "scene": {
    "id": "scene-2",
    "name": "Stepping Stones",
    "role": "setup",
    "duration_seconds": 6,
    "editorial_trim_notes": "Match lantern glow from scene-1",
    "start_prompt": "...",
    "end_prompt": "...",
    "video_prompt": "Smooth dolly tracking shot along the river stones",
    "reference_asset_ids": ["asset_ref_01", "asset_scene1_start"]
  },
  "storyboardRevision": 2,
  "stateRevision": 3,
  "totalDurationSeconds": 38,
  "changedFields": ["video_prompt", "duration_seconds", "continuity_notes", "reference_asset_ids"],
  "nodesToRetry": ["start", "end", "video"],
  "noop": false,
  "storyboardFiles": {
    "script": "storyboard/script.md",
    "characters": "storyboard/characters.md",
    "storyboard": "storyboard/storyboard.json"
  }
}
```

### `status`

Show local workspace manifest summary, scene states, job counts, pending intents, and exports. Pass `--sync` to pull the authoritative snapshot from Relay first (without downloading missing binary assets).

```bash
desk status --workspace <dir> [--sync]
```

**Output (`--sync`):**

```json
{
  "ok": true,
  "command": "status",
  "workspaceDir": "/tmp/demo/workspace",
  "synced": true,
  "sync": {
    "jobsSynced": 15,
    "assetsDownloaded": []
  },
  "projectId": "proj_b4300b375cea",
  "webUrl": "https://mock.relay.local/studio/projects/proj_b4300b375cea",
  "orchestrator": "desk",
  "stateRevision": 3,
  "storyboardRevision": 1,
  "groupId": "grp_d2d783040941",
  "brief": { "...": "..." },
  "scenes": [
    {
      "id": "scene-1",
      "index": 0,
      "name": "Misty Awakening",
      "role": "hook",
      "durationSeconds": 8,
      "status": "ready",
      "startImagePath": "assets/scene-1/start.png",
      "endImagePath": "assets/scene-1/end.png",
      "videoPath": "assets/scene-1/video.mp4"
    }
  ],
  "jobs": {
    "total": 15,
    "queued": 0,
    "running": 0,
    "succeeded": 15,
    "failed": 0,
    "cancelled": 0
  },
  "pendingIntents": [],
  "assetsCount": 16,
  "exports": []
}
```

---

### `resume`

Recover any pending crashed intents (`create_project`, `create_job`, `upload_asset`) using their saved `idempotencyKey`, sync the Relay snapshot, dispatch remaining scene nodes in dependency order (`start` & `end` before `video` when `supports_start_end_frames` is `true`), poll by `job_id`, and download/verify/register completed assets into `assets/<sceneId>/`.

For `cinema_manager` projects, a normal resume enables and starts the server's Cinema Manager through `POST /projects/{id}/manager` with `{ "action": "start" }`, then synchronizes the clips selected by Canvas. Repeating resume while the manager is running joins the existing production. `--sync-only` does not start production. A rejected start or a manager that stops before completion is reported as an error.

Cinema Manager jobs appear under their actual Relay IDs in `status --sync`, including the production or QA phase and assigned agent. `resume` reports `activeJobIds`; `dispatchedJobIds` remains empty when the server performs the dispatch. Manager status and its last error are included in synchronized output. A controller content safety rejection pauses production and preserves completed media pending QA.

```bash
desk resume --workspace <dir> [--sync-only] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-keyframes] [--keyframes-only] [--review-candidates]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--sync-only` | `false` | Resolve pending intents, sync Relay snapshot, and download finished outputs without dispatching new jobs. |
| `--poll-interval-ms <ms>` | `capabilities.polling_interval_ms` (min `50`) | Polling interval in milliseconds. |
| `--timeout-ms <ms>` | `900000` (15 min) | Overall polling timeout before returning `timedOut: true`. |
| `--no-keyframes` | `false` | Dispatch `video` directly without `start`/`end` keyframe nodes. |
| `--keyframes-only` | `false` | Generate keyframes and stop before dispatching video. |
| `--review-candidates` | `false` | For legacy projects without an explicit preset, queue Start–End Frames one image node at a time with up to four distinct workers. When a quality preset is configured (`project-config --quality-tier`), `balanced` and `strict` always keep candidate QA enabled even when `--review-candidates` is omitted, while `fast` (`qa_mode=none`) never forces `review_candidates: true` even when `--review-candidates` is passed. |

**Output:**

```json
{
  "ok": true,
  "command": "resume",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "webUrl": "https://mock.relay.local/studio/projects/proj_b4300b375cea",
  "recoveredIntents": [],
  "jobsSynced": 0,
  "dispatchedJobIds": ["job_01", "..."],
  "downloadedAssets": ["assets/scene-1/start.png", "assets/scene-1/end.png", "assets/scene-1/video.mp4"],
  "timedOut": false,
  "failedJobs": [],
  "cancelledJobs": [],
  "scenes": [
    {
      "id": "scene-1",
      "status": "ready",
      "startImagePath": "assets/scene-1/start.png",
      "endImagePath": "assets/scene-1/end.png",
      "videoPath": "assets/scene-1/video.mp4"
    }
  ]
}
```

---

### `select-frame`

Review the images in `frameCandidates[].assets` returned by `resume` (including `balanced`/`strict` QA batches or `fast` 4-image candidate rounds). Use the reported `workerCount` to identify batches assigned to fewer than expected workers.

```bash
desk select-frame --workspace <dir> --job <jobId> --asset <assetId>
```

This approves one verified candidate for the node on Relay and in the local workspace. Resume with `--review-candidates` to generate the next keyframe. End uses the approved Start as its first reference.

---

### `retry`

Intentionally retry a failed or cancelled scene node with a **brand-new `idempotencyKey`**. Always checks Relay first and rejects if a `queued` or `running` job is still active for `(scene, node)`.

```bash
desk retry --workspace <dir> --scene <sceneId> [--node <start|end|video>] \
  [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-wait] [--review-candidates]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--scene <sceneId>` | required | Target scene ID (e.g., `scene-2`). |
| `--node <start\|end\|video>` | auto-detected | Node to retry; defaults to earliest failed/cancelled or missing required node. |
| `--poll-interval-ms <ms>` | `capabilities.polling_interval_ms` | Polling interval while waiting for job completion. |
| `--timeout-ms <ms>` | `900000` | Polling timeout in milliseconds. |
| `--no-wait` | `false` | Return immediately after dispatching without polling to completion. |
| `--review-candidates` | `false` | Request candidate review for a legacy project without an explicit quality preset. When `balanced`/`strict` is configured, candidate QA remains active even without `--review-candidates`; when `fast` is configured, `review_candidates` is not forced. |

**Output:**

```json
{
  "ok": true,
  "command": "retry",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "sceneId": "scene-2",
  "nodeType": "video",
  "idempotencyKey": "retry-scene-2-video-...",
  "job": {
    "id": "job_...",
    "status": "succeeded",
    "asset_ids": ["asset_..."]
  },
  "downloadedAssets": ["assets/scene-2/video.mp4"]
}
```

---

### `session`

Use a session on an HTTP Gateway when Desk controls Canvas production. Run one watcher for the workspace and keep it attached while working.

```bash
desk session watch --workspace ./my-project --start
desk session watch --workspace ./my-project --reconnect "$SESSION_ID"
```

The watcher emits JSON Lines. A `production` record includes `session_id` and a `production` object with `status`, `connected`, `expires_at`, `command_sequence`, and `group_id`. An `owner_message` record contains a server-verified instruction from the linked project room. Use `--group-id` with `--start` to select the project room explicitly. Reconnect keeps the original session and its room. The watcher syncs the latest Canvas before acknowledging Resume, acknowledges Stop, and then exits.

Pass `MUSE_DESK_SESSION_ID` to each project production command. For work triggered by an owner message, also pass `MUSE_DESK_OWNER_MESSAGE_ID` to every resulting production command. Verify `active` before producing, and use the following commands to handle a message in order:

```bash
MUSE_DESK_SESSION_ID="$SESSION_ID" desk session claim --workspace ./my-project --message "$MESSAGE_ID"
MUSE_DESK_SESSION_ID="$SESSION_ID" desk session pause --workspace ./my-project --message "$MESSAGE_ID"
MUSE_DESK_SESSION_ID="$SESSION_ID" desk session complete --workspace ./my-project --message "$MESSAGE_ID" --text "$REPLY"
```

Only a successful claim permits processing. A claim with `can_produce: false` can receive a reply and cannot authorize a production mutation. The pause example applies to a clear request to halt production. Complete marks the message handled and can publish a single Desk reply. Paused sessions continue listening. Restarting or reconnecting the watcher does not itself restore production authority after a pause or heartbeat expiry.

### `group`

Create, link, inspect, update, and message project collaboration rooms. Enforces neutral `"agent"` terminology (`forbidden_terminology` rejects `muse`, `bot`, `sibling`, `fleet`) and targeted `@Name` mention discipline.

```bash
desk group create --workspace <dir> --name <name> [--members <json|csv>] [--system-prompt <text>]
desk group link --workspace <dir> --group-id <id>
desk group info --workspace <dir> [--group-id <id>]
desk group update --workspace <dir> [--group-id <id>] [--name <name>] [--system-prompt <text>] [--add-member <json|name:role>...]
desk group send --workspace <dir> --text <message> [--mention <agentName>] [--group-id <id>] [--ref-asset <assetId>...]
desk group messages --workspace <dir> [--group-id <id>] [--limit <n>] [--before <iso> --before-id <uuid>] [--after <cursor>]
```

- `group create`: `--members` accepts a JSON array of `GroupMember` objects or comma-separated `"Name:Role"` pairs (an `owner` member is auto-included if omitted; defaults to `capabilities.available_agents`, or `brief.museRecipients` when running in HTTP Relay mode).
- `group send`:
  - Pass `--mention <agentName>` to prepend `@<agentName>` (if not already in `--text`) and wake that specific agent (`wokenAgents: ["agent-..."]` in mock mode; Relay returns `status: "pending"`, `messageIds`, and `expiresAt`). Passing `--mention all` is rejected.
  - Omit `--mention` to post a history-only message (`status: "done"` or `"recorded"` in Relay, `wokenAgents: []`).
- `group messages`: Pass `--before <iso>` and `--before-id <uuid>` together (using `nextCursor.before` and `nextCursor.before_id` from Relay) to page older messages; `--after <cursor>` is supported in mock mode.

**`group send` output (history-only vs mention):**

```json
{
  "ok": true,
  "command": "group send",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "groupId": "grp_d2d783040941",
  "message": {
    "id": "msg_60f400e60a8f",
    "group_id": "grp_d2d783040941",
    "project_id": "proj_b4300b375cea",
    "sender_kind": "owner",
    "sender_name": "Owner",
    "content": "Production note: all 5 scenes verified locally; proceeding to FFmpeg export.",
    "mentions": [],
    "dispatched_to": [],
    "reference_asset_ids": [],
    "created_at": "2026-12-08T10:46:57.137Z"
  },
  "wokenAgents": [],
  "replies": []
}
```

**`group messages` output:**

```json
{
  "ok": true,
  "command": "group messages",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "groupId": "grp_d2d783040941",
  "items": [ "..." ],
  "nextCursor": null,
  "hasMore": false
}
```

---

### `export`

Normalize all verified scene clips in order, assemble `edit/review.mp4` and `exports/final.mp4` via FFmpeg with audio (`audio/*` or fallback `audio/ambient.wav`) and subtitles (`audio/*.srt` or generated `audio/subtitles.srt`), verify via `ffprobe` (video stream present and duration within `targetDurationSeconds ± 1/fps`), write `exports/qa-report.json`, and upload `final.mp4` to Relay (`kind: "export"`, `is_export: true`).

```bash
desk export --workspace <dir> [--fps 24] [--skip-upload]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--fps <n>` | `24` | Target frame rate for normalization and `±1 frame` duration tolerance (`1 / fps`). |
| `--skip-upload` | `false` | Assemble and verify locally without uploading `exports/final.mp4` to Relay (`assetId: null`). |

**Output:**

```json
{
  "ok": true,
  "command": "export",
  "workspaceDir": "/tmp/demo/workspace",
  "projectId": "proj_b4300b375cea",
  "localPath": "exports/final.mp4",
  "absolutePath": "/tmp/demo/workspace/exports/final.mp4",
  "reviewPath": "edit/review.mp4",
  "qaReportPath": "exports/qa-report.json",
  "timelinePath": "edit/timeline.json",
  "concatPath": "edit/concat.txt",
  "subtitlePath": "audio/subtitles.srt",
  "assetId": "asset_76b3452a55f4",
  "webUrl": "https://mock.relay.local/studio/projects/proj_b4300b375cea",
  "ffprobe": {
    "durationSeconds": 40,
    "fps": 24,
    "videoCodec": "h264",
    "audioCodec": "aac",
    "subtitleCodec": "mov_text",
    "width": 1280,
    "height": 720
  },
  "qaReport": {
    "passed": true,
    "targetDurationSeconds": 40,
    "actualDurationSeconds": 40,
    "durationDeltaSeconds": 0,
    "frameToleranceSeconds": 0.041667,
    "fps": 24,
    "resolution": { "width": 1280, "height": 720 },
    "sceneOrderCheck": { "passed": true, "expectedCount": 5, "actualCount": 5, "scenes": [ "..." ] },
    "characterContinuityCheck": {
      "passed": true,
      "hasCharacterSheet": true,
      "referenceAssetCount": 1,
      "scenesWithContinuityNotes": 5,
      "summary": "5 scenes ordered sequentially; 1 reference asset(s); 5/5 scenes carry continuity anchors."
    },
    "audioSubtitleCheck": {
      "passed": true,
      "audioFiles": ["audio/ambient.wav"],
      "subtitleFile": "audio/subtitles.srt",
      "hasAudioStream": true,
      "hasSubtitleStream": true
    }
  }
}
```
