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
      "video_prompt": "Slow dolly in through drifting mist as warm amber lantern descends beside the young fox, ending with the fox seated facing the hovering lantern at chest height in warm golden rim light",
      "scale_anchor_desc": "Lantern is half the height of the fox",
      "state_change": "Lighting shifts from cool blue dusk to warm amber glow",
      "requires_external_first_last_frame": false,
      "external_service_note": "Optional: set true + describe reason if this scene must strictly lock an external end frame"
    }
  ]
}
```

Validation & script authoring rules:
- Every `scene.duration_seconds` must exist in `capabilities.video.supported_durations_seconds`.
- `role` must be one of `"hook"`, `"setup"`, `"body"`, `"reward"`.
- **Default `ingredients` reference discipline (current video service):** provide **1 opening image** per scene + **at most 2 same-character angle references** when needed for identity lock. **Never** put an end-target image into `reference_asset_ids`, and describe the target end state thoroughly in `video_prompt`. For any scene that strictly requires exact end-frame matching, set `"requires_external_first_last_frame": true` and `"external_service_note"` so the owner knows to run that scene on an external first/last-frame service.
- If `reference_asset_ids` is omitted on a scene, `desk plan` attaches uploaded `refs/*` asset IDs (up to `Math.min(5, capabilities.video.max_reference_assets)` in `ingredients` mode, or `capabilities.video.max_reference_assets` otherwise).
- `assets[].uses_character_ref` (`usesCharacterRef` on Canvas/API): asset nodes (`asset_k`) inherit the `root` character reference **only** when `uses_character_ref` (`usesCharacterRef`) is `true`. Set `uses_character_ref: false` for standalone products, props, or backgrounds unless the character must appear in that asset. Direct `character_* -> asset_k` Canvas edges always apply regardless of `uses_character_ref`.

### Canvas Multi-Character Nodes, Scoped Deduplication & Frames Limits

- **CLI vs. Canvas scope:** `desk character-reference` operates only on the **default** character node (max `2` references) and does not manage graph edges. For multiple characters or branch/node-specific links, direct the owner to open Relay Canvas (`webUrl`) to add `character_*` nodes and connect them to:
  1. `root` (family tree root) — shared automatically across scenes and branches,
  2. `branch_i` (script branch) — applies to that scene's shot chain, or
  3. explicit target nodes (`start_i`, `end_i`, `video_i`, or `asset_k`) — applies only to that target.
- **Automatic merge & deduplication:** Gateway automatically merges and deduplicates character references along `root -> branch_i -> direct target` when launching jobs. **Do NOT duplicate-attach Canvas character assets via `desk revise`** (`--reference-asset-ids` / `--add-ref`).
- **Start–End Frames (`cinemaflow` / `video_mode="frames"`) 2-ref video limit:** In `start_end_frames` mode, the `video` node already consumes the `[start, end]` verified keyframes (max `2` references total). Attempting to attach extra character or reference images directly to `video` in `frames` mode exceeds the limit (`400 reference_asset_limit_exceeded` / `frames_require_start_end`) and will be rejected. Attach character references to `start`/`end` keyframes (or via `root`/`branch_i` targeting keyframes), or use `ingredients` mode (up to `5` references) when direct ingredient references on `video` are required.

---

## 2. Quality Presets & Pre-Generation Gate (`desk project-config`)

Read-only inspection (`desk status`, `desk capabilities`, `desk config show`) never requires asking for a quality tier. Before dispatching **any** generation job (`desk character-reference --prompt ...` without `--prompt-only`, `desk resume`, or `desk retry`), confirm whether the owner has already explicitly chosen a tier for this production or `desk status --sync` returns a confirmed `productionConfig.qualityTier` for an active continuation.

If unconfirmed, ask the owner **in chat (never via CLI TTY prompts)**: `“Anh muốn chất lượng đầu ra thế nào?”` with all three options aligned to `capabilities.quality_presets`:

| Option (Owner-Facing) | `--quality-tier` | Image Count | Video Count | `qa_mode` | `resume` / `retry` Behavior |
|---|---|---|---|---|---|
| **Tạo video ra dùng luôn, khỏi kiểm tra** | `fast` | `4` | `1` | `"none"` | Skips forced candidate QA (`start`/`end` 4-image selections stay selectable via `desk select-frame`; `1`-video auto-completes) |
| **Kiểm tra kỹ kỹ 1 tí** | `balanced` | `8` | `4` | `"careful"` | Retains preset & enforces candidate QA even if `--review-candidates` is omitted |
| **Kiểm tra gắt gao, đảm bảo chất lượng đầu ra tuyệt phẩm** | `strict` | `ceil(N/2)` distinct image workers | `ceil(M/2)` distinct video workers | `"strict"` (`min_qa_pass_score: 85`) | Retains preset & enforces strict candidate QA even if `--review-candidates` is omitted |

Apply and verify before dispatching:
```bash
desk project-config --workspace ./my-project --quality-tier <fast|balanced|strict>
```
Check `quality_tier`, `qa_mode`, `image_count`, `video_count`, `quality_requirements`, and `thresholdReachable` in the response. If `thresholdReachable` is `false` or Gateway rejects/fails to apply the preset, **report the exact shortfall or error clearly to the owner and WAIT**—never silently downgrade to a lower tier or dispatch jobs anyway.

---

## 3. Key JSON Fields to Inspect Per Step

| Command | Check These Fields | Expected / Healthy Value |
|---|---|---|
| `scripts/bootstrap.sh` | `ok`, `deskBin`, `pathReady`, `configPath`, `credentialsPath`, `needsCredential`, `needsRelayUrl`, `credentialsPermissionsOk` | `ok: true`, `deskBin` non-empty, `credentialsPermissionsOk: true`; if `needsCredential: true`, ask user to fill token into `credentialsPath` (or set `MUSE_DESK_TOKEN`) |
| `desk capabilities` | `capabilities.video.enabled`, `capabilities.video.supported_durations_seconds`, `capabilities.video.supports_start_end_frames`, `capabilities.supports_character_reference`, `capabilities.supports_asset_nodes`, `capabilities.quality_presets`, `capabilities.groups_enabled` | `enabled: true`, array of supported seconds (e.g. `[4, 5, 6, 8]`), `quality_presets` (`fast`, `balanced`, `strict`) with live distinct agent counts & `strict` reachability |
| `desk init` | `ok`, `projectId`, `webUrl`, `orchestrator`, `studio_type`, `referenceFiles` | `ok: true`, `orchestrator: "desk"`, `studio_type: "ingredients"` by default (or `"start_end_frames"` when explicitly requested), `projectId` non-null (unless `--no-remote`) |
| `desk character-reference` | `ok`, `project_id`, `asset_id`, `prompt`, `state_revision` | Operates only on the default character node (max 2 refs); complete Quality Selection Gate before `--prompt` generation (not needed for `--file`/`--asset`/`--prompt-only`/`--clear`) |
| `desk asset-node` | `ok`, `asset_node`, `asset_nodes[]`, `attached_scene_ids[]`, `state_revision` | Standalone CRUD for Canvas `asset_*` nodes (`prop`, `product`, `background`, `character`) via `--file`, `--asset`, `--prompt`, `--scenes`, `--node`, `--delete`, `--list`; SHA-256 upload dedupe & idempotent retries |
| `desk project-config` | `ok`, `quality_tier`, `qa_mode`, `image_count`, `video_count`, `quality_requirements`, `thresholdReachable`, `appliedScenes`, `skippedApprovedScenes` | `ok: true`, `thresholdReachable: true`; if `false` or Gateway rejects preset, report shortfall/error and wait without downgrading |
| `desk plan` | `ok`, `storyboardRevision`, `totalDurationSeconds`, `scenes[]`, `storyboardFiles` | `storyboardRevision >= 1`, `scenes.length` matches split, `storyboard/*` paths written |
| `desk revise` | `ok`, `sceneId`, `scene`, `stateRevision`, `storyboardRevision`, `changedFields`, `nodesToRetry`, `noop` | Updates one scene via `PATCH /scenes/{sceneId}` without touching other scenes or auto-retrying; `nodesToRetry` lists impacted nodes (`start`/`end`/`video`); do not duplicate Canvas character assets |
| `desk group send` | `ok`, `message.id`, `wokenAgents[]`, `replies[]` | `wokenAgents` contains targeted agent ID when `--mention` is used; `[]` when omitted |
| `desk resume` | `ok`, `recoveredIntents[]`, `dispatchedJobIds[]`, `downloadedAssets[]`, `failedJobs[]`, `cancelledJobs[]`, `timedOut` | Retains project `qualityTier`/`qaMode` (`fast` skips forced candidate QA; `balanced`/`strict` enforce QA even without `--review-candidates`); `failedJobs: []`, `cancelledJobs: []`, `timedOut: false`, all `scenes[].status === "ready"` |
| `desk retry` | `ok`, `sceneId` / `results[]`, `nodeType`, `idempotencyKey`, `status`, `assigned_agent`, `downloadedAssets[]`, `error_code` | Retains project `qualityTier`/`qaMode`; single-scene returns top-level fields + `results[]`; multi-scene (`--scenes` / repeated `--scene`) dispatches in parallel, polls together, and returns per-scene `results[]` |
| `desk status --sync` | `ok`, `synced`, `productionConfig`, `scenes[]`, `jobs`, `pendingIntents[]` | `productionConfig` (`qualityTier`, `qaMode`, `imageCount`, `videoCount`, `videoDuration`, `aspectRatio`) synced from Relay, `jobs.queued === 0 && jobs.running === 0`, `pendingIntents: []` |
| `desk export` | `ok`, `localPath`, `absolutePath`, `qaReportPath`, `assetId`, `webUrl`, `qaReport.passed`, `ffprobe` | `qaReport.passed: true`, `qaReport.durationDeltaSeconds <= qaReport.frameToleranceSeconds`, `assetId` non-null; supports `--transition <none\|fade\|dissolve\|wipeleft>`, `--transition-duration <sec>`, `--trim-start <sec>` |

---

## 4. Workspace Layout Created by CLI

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

## 5. Failure & Recovery Decision Tree

| Situation | Action |
|---|---|
| `bootstrap.sh` reports `needsCredential: true` | Everything else is initialized; instruct the user to put their bearer token into `credentialsPath` (`0600`) or export `MUSE_DESK_TOKEN`, and confirm `relayUrl` (or switch to `--gateway mock`). |
| `bootstrap.sh` reports `clone_failed` | Ask the user to check GitHub access or re-run with `MUSE_DESK_REPO_URL=<reachable-git-url> bash scripts/bootstrap.sh`. |
| `bootstrap.sh` reports `missing_prerequisites` | Show the user the exact install hint (`error.details.installHints`) for Node >= 22, `git`, `ffmpeg`, or `ffprobe`. |
| Quality tier not yet confirmed before `character-reference --prompt`, `resume`, or `retry` | Ask the owner in chat (`“Anh muốn chất lượng đầu ra thế nào?”` with `fast`, `balanced`, `strict`), then run `desk project-config --workspace <dir> --quality-tier <tier>` before dispatching. Never ask via CLI TTY prompts. |
| `desk project-config --quality-tier ...` returns `thresholdReachable: false` or Gateway rejects preset | Report the exact worker shortfall or Gateway error clearly to the owner and **wait**; never silently downgrade to a lower tier or dispatch generation jobs. |
| `400 reference_asset_limit_exceeded` or `frames_require_start_end` on a `video` node | In `start_end_frames` (`video_mode="frames"`), `video` already uses `[start, end]` (max 2 refs). Remove direct `video` references or duplicate `desk revise` refs, attach character refs to `start`/`end` (or `root`/`branch_i` targeting keyframes), or switch to `ingredients` mode (up to 5 refs). |
| `desk resume` interrupted mid-run or network dropped after `POST /jobs` | Re-run `desk resume --workspace <dir>`. Pending `create_job` intents match remote `idempotency_key` or replay with the same key—never creates duplicate jobs. |
| `desk resume` reports `timedOut: true` | Jobs are still `queued` or `running` on Relay. Re-run `desk resume --workspace <dir>` to continue polling without re-dispatching. |
| `desk resume` reports entries in `failedJobs` or `cancelledJobs` | Run `desk retry --workspace <dir> --scenes <id1,id2,...> --node <start\|end\|video>` (or `--scene`) to retry failed nodes safely in parallel within one process. |
| `desk retry` errors with `non-terminal job still active on Relay` | The previous job is still `queued` or `running`. Run `desk resume --workspace <dir>` to poll it to completion (or cancel it via Relay before retrying). |
| `desk plan` errors with `Storyboard is already synced at revision N` | Pass `--force` to intentionally increment from `expected_revision: N` to `N + 1`. |
| `desk plan` or `desk resume` errors with `409` revision conflict | Run `desk status --workspace <dir> --sync` to pull the authoritative Relay revision before retrying `plan --force`. |
| `desk revise` errors with `409` `revision_conflict` or `local_sync_required` | Run `desk status --workspace <dir> --sync` to restore `project.json` and `storyboard/*` from Relay before reapplying `desk revise`. |
| `desk group send` errors with `forbidden_terminology` | Rewrite `--text`, `--name`, or `--system-prompt` to use neutral `"agent"` wording for participants and rooms. |
| `desk export` fails duration verification | Check scene durations in `storyboard/storyboard.json` vs `brief.targetDurationSeconds` and re-run `desk export --workspace <dir> --fps 24`. |
