# `muse-desk` CLI Workflow Reference

Detailed payload shapes, `--scenes-file` format, JSON response fields, and recovery playbooks for the `muse-desk` Agent Skill.

---

## 1. Custom `--scenes-file` Schema (`desk plan --scenes-file`)

`desk plan` accepts either a JSON array of scenes or an object containing `scenes` (including a `put_request` wrapper matching `contracts/desk-v1.openapi.yaml`):

```json
{
  "category": "animated-short",
  "dependency_explanation": "Five 8-second scenes totaling 40s with consistent character and lighting anchors.",
  "assets": [
    {
      "id": "char-fox",
      "name": "Young Red Fox",
      "kind": "character",
      "prompt": "Stylized 3D animated young red fox with cream chest fur and emerald scarf",
      "uses_character_ref": true
    }
  ],
  "scenes": [
    {
      "id": "scene-1",
      "name": "Misty Awakening",
      "role": "hook",
      "duration_seconds": 8,
      "editorial_trim_notes": "Open on wide bamboo mist, cut on lantern glow",
      "start_prompt": "Wide shot of misty bamboo forest at dusk, small red fox beside mossy stones",
      "end_prompt": "Warm amber paper lantern floating beside the surprised red fox",
      "video_prompt": "Slow dolly in through drifting mist as warm amber lantern descends beside the young fox",
      "scale_anchor_desc": "Lantern is half the height of the fox",
      "state_change": "Lighting shifts from cool blue dusk to warm amber glow"
    }
  ]
}
```

Validation rules enforced by `planProject`:
- Every `scene.duration_seconds` must exist in `capabilities.video.supported_durations_seconds`.
- `role` must be one of `"hook"`, `"setup"`, `"body"`, `"reward"`.
- If `reference_asset_ids` is omitted on a scene, `desk plan` attaches uploaded `refs/*` asset IDs up to `capabilities.video.max_reference_assets`.

---

## 2. Key JSON Fields to Inspect Per Step

| Command | Check These Fields | Expected / Healthy Value |
|---|---|---|
| `scripts/bootstrap.sh` | `ok`, `deskBin`, `pathReady`, `configPath`, `credentialsPath`, `needsCredential`, `needsRelayUrl`, `credentialsPermissionsOk` | `ok: true`, `deskBin` non-empty, `credentialsPermissionsOk: true`; if `needsCredential: true`, ask user to fill token into `credentialsPath` (or set `MUSE_DESK_TOKEN`) |
| `desk capabilities` | `capabilities.video.enabled`, `capabilities.video.supported_durations_seconds`, `capabilities.video.supports_start_end_frames`, `capabilities.groups_enabled` | `enabled: true`, array of supported seconds (e.g. `[4, 5, 6, 8]`) |
| `desk init` | `ok`, `projectId`, `webUrl`, `orchestrator`, `referenceFiles` | `ok: true`, `orchestrator: "desk"`, `projectId` non-null (unless `--no-remote`) |
| `desk plan` | `ok`, `storyboardRevision`, `totalDurationSeconds`, `scenes[]`, `storyboardFiles` | `storyboardRevision >= 1`, `scenes.length` matches split, `storyboard/*` paths written |
| `desk revise` | `ok`, `sceneId`, `scene`, `stateRevision`, `storyboardRevision`, `changedFields`, `nodesToRetry`, `noop` | Updates one scene via `PATCH /scenes/{sceneId}` without touching other scenes or auto-retrying; `nodesToRetry` lists impacted nodes (`start`/`end`/`video`) |
| `desk group send` | `ok`, `message.id`, `wokenAgents[]`, `replies[]` | `wokenAgents` contains targeted agent ID when `--mention` is used; `[]` when omitted |
| `desk resume` | `ok`, `recoveredIntents[]`, `dispatchedJobIds[]`, `downloadedAssets[]`, `failedJobs[]`, `cancelledJobs[]`, `timedOut` | `failedJobs: []`, `cancelledJobs: []`, `timedOut: false`, all `scenes[].status === "ready"` (or `start`/`end` downloaded when `--keyframes-only` is set) |
| `desk retry` | `ok`, `sceneId` / `results[]`, `nodeType`, `idempotencyKey`, `status`, `assigned_agent`, `downloadedAssets[]`, `error_code` | Single-scene returns top-level fields + `results[]`; multi-scene (`--scenes` / repeated `--scene`) dispatches in parallel, polls together, and returns per-scene `results[]` |
| `desk status --sync` | `ok`, `synced`, `productionConfig`, `scenes[]`, `jobs`, `pendingIntents[]` | `productionConfig` synced from Relay, `jobs.queued === 0 && jobs.running === 0`, `pendingIntents: []` |
| `desk export` | `ok`, `localPath`, `absolutePath`, `qaReportPath`, `assetId`, `webUrl`, `qaReport.passed`, `ffprobe` | `qaReport.passed: true`, `qaReport.durationDeltaSeconds <= qaReport.frameToleranceSeconds`, `assetId` non-null; supports `--transition <none\|fade\|dissolve\|wipeleft>`, `--transition-duration <sec>`, `--trim-start <sec>` |

---

## 3. Workspace Layout Created by CLI

```text
<workspace>/
├── project.json              # Local manifest (schemaVersion=1, brief, IDs, intents, jobs, assets, exports)
├── refs/                     # Input reference images copied during `init`
├── storyboard/
│   ├── script.md             # Scene-by-scene shot script and timing breakdown
│   ├── characters.md         # Subject & visual continuity anchors
│   └── storyboard.json       # Machine-readable storyboard synced to Relay
├── assets/
│   └── scene-1/
│       ├── start.png         # Verified start keyframe (when supports_start_end_frames=true)
│       ├── end.png           # Verified end keyframe
│       └── video.mp4         # Verified scene clip
├── audio/
│   ├── ambient.wav           # Auto-synthesized fallback if no audio file was supplied
│   └── subtitles.srt         # Auto-generated or user-supplied SRT track
├── edit/
│   ├── norm-scene-*.mp4      # Normalized intermediate clips (uniform resolution, fps, yuv420p)
│   ├── concat.txt            # FFmpeg concat demuxer input
│   ├── timeline.json         # Frame-aligned timeline manifest
│   └── review.mp4            # Assembled preview before atomic copy to exports/final.mp4
└── exports/
    ├── final.mp4             # Final verified export (H.264 + AAC + mov_text subtitles)
    └── qa-report.json        # Machine-readable ffprobe & continuity QA report
```

Note on audio & subtitles: if you place custom `.wav`/`.mp3`/`.aac`/`.m4a`/`.ogg`/`.flac` tracks or a custom `.srt` file in `audio/` before running `desk export`, `export` automatically mixes all audio files and muxes the `.srt` file instead of generating fallback tracks.

---

## 4. Failure & Recovery Decision Tree

| Situation | Action |
|---|---|
| `bootstrap.sh` reports `needsCredential: true` | Everything else is initialized; instruct the user to put their bearer token into `credentialsPath` (`0600`) or export `MUSE_DESK_TOKEN`, and confirm `relayUrl` (or switch to `--gateway mock`). |
| `bootstrap.sh` reports `clone_failed` | Ask the user to check GitHub access or re-run with `MUSE_DESK_REPO_URL=<reachable-git-url> bash scripts/bootstrap.sh`. |
| `bootstrap.sh` reports `missing_prerequisites` | Show the user the exact install hint (`error.details.installHints`) for Node >= 22, `git`, `ffmpeg`, or `ffprobe`. |
| `desk resume` interrupted mid-run or network dropped after `POST /jobs` | Re-run `desk resume --workspace <dir>`. Pending `create_job` intents match remote `idempotency_key` or replay with the same key—never creates duplicate jobs. |
| `desk resume` reports `timedOut: true` | Jobs are still `queued` or `running` on Relay. Re-run `desk resume --workspace <dir>` to continue polling without re-dispatching. |
| `desk resume` reports entries in `failedJobs` or `cancelledJobs` | Run `desk retry --workspace <dir> --scenes <id1,id2,...> --node <start\|end\|video>` (or `--scene`) to retry failed nodes safely in parallel within one process. |
| `desk retry` errors with `non-terminal job still active on Relay` | The previous job is still `queued` or `running`. Run `desk resume --workspace <dir>` to poll it to completion (or cancel it via Relay before retrying). |
| `desk plan` errors with `Storyboard is already synced at revision N` | Pass `--force` to intentionally increment from `expected_revision: N` to `N + 1`. |
| `desk plan` or `desk resume` errors with `409` revision conflict | Run `desk status --workspace <dir> --sync` to pull the authoritative Relay revision before retrying `plan --force`. |
| `desk revise` errors with `409` `revision_conflict` or `local_sync_required` | Run `desk status --workspace <dir> --sync` to restore `project.json` and `storyboard/*` from Relay before reapplying `desk revise`. |
| `desk group send` errors with `forbidden_terminology` | Rewrite `--text`, `--name`, or `--system-prompt` to use neutral `"agent"` wording for participants and rooms. |
| `desk export` fails duration verification | Check scene durations in `storyboard/storyboard.json` vs `brief.targetDurationSeconds` and re-run `desk export --workspace <dir> --fps 24`. |
