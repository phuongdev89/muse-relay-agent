# Changelog

## [Unreleased] - `feat/desk-retry-sync-qa`

### Added & Changed
- **Two-way `productionConfig` sync (`src/client/httpClient.ts`, `src/client/mockAdapter.ts`, `src/manifest.ts`, `src/workflow/recovery.ts`, `src/commands/status.ts`, `src/commands/projectConfig.ts`):**
  - `HttpDeskGatewayClient.getProject()` maps Relay state (`genCountPerNode`, `videoGenCountPerNode`, `defaultVideoDuration`, `aspectRatio`) into `GatewayProject.production_config`.
  - `syncProjectSnapshot` (`status --sync`, `resume`) and `retryScenes` (before dispatch) reconcile all four `productionConfig` fields (`aspectRatio`, `imageCount`, `videoCount`, `videoDuration`) and `brief.aspectRatio` into `project.json`.
  - `desk status --sync` includes `productionConfig` in JSON output.
- **Omit unset `count` in job payloads (`src/workflow/payloads.ts`, `src/client/httpClient.ts`):**
  - `buildCreateJobPayload` and `HttpDeskGatewayClient.createJob` omit `count` when no scene/project override is set so the Gateway applies its project config defaults.
  - Preserves `count: 4` default for `reviewFrame` when `--review-candidates` is requested without an explicit `imageCount`.
- **Parallel multi-scene `desk retry` & help updates (`src/commands/retry.ts`, `src/workflow/recovery.ts`, `src/cli.ts`):**
  - Added `--scenes <id1,id2,...>`, repeatable `--scene`, and `--count <n>` (1–10) while keeping `--node`, `--agent`, `--exclude-agent`, and `--review-candidates`.
  - Dispatches independent `(scene, node)` targets in parallel within a single process, polls them in one shared loop, protects `project.json` with lock + atomic writes, and returns per-scene `results[]` (`sceneId`, `status`, `assigned_agent`, `downloadedAssets`, `error_code`).
  - For `cinema_manager`, explicitly rejects unsupported `--count` / `--review-candidates` flags and filters downloaded assets per scene.
  - Updated `desk --help` for `project-config` (`--video-count`) and `retry` (`--scenes`, `--count`, `--review-candidates`).
- **Skill documentation (`skills/muse-desk/SKILL.md`, `skills/muse-desk/references/cli-workflow.md`):**
  - Documented single skill source of truth, two-way config sync & Gateway defaults, parallel `desk retry`, keyframe-pair QA when pop/morph occurs, and post-storyboard edge-case review with an OpenAI collaborator agent (or a Muse agent fallback).
- **Tests (`tests/desk-retry-sync.test.ts`, `tests/phase1.test.ts`, `tests/relay-integration.test.ts`):**
  - Added unit and CLI tests covering all 4 `productionConfig` fields, omitted `count` payloads, 4 scenes × 6 candidates parallel `desk retry`, Cinema Manager guard, and post-storyboard group review flow.

### Notes
- No database or schema migration in `muse-relay-agent` (local file-based `project.json` manifest).
- Windows `.cmd` bootstrap wrapper test (`tests/bootstrap.test.ts`) is skipped on Linux.
