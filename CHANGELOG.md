# Changelog

## [Unreleased] - `feat/desk-retry-sync-qa`

### Added & Changed
- **Two-way `productionConfig` sync (`src/client/httpClient.ts`, `src/client/mockAdapter.ts`, `src/manifest.ts`, `src/workflow/recovery.ts`, `src/commands/status.ts`, `src/commands/projectConfig.ts`):**
  - `HttpDeskGatewayClient.getProject()` maps Relay state (`genCountPerNode`, `videoGenCountPerNode`, `defaultVideoDuration`, `aspectRatio`) into `GatewayProject.production_config`.
  - `syncProjectSnapshot` (`status --sync`, `resume`) and `retryScenes` (before dispatch) reconcile `productionConfig` (`imageCount`, `videoCount`, `videoDuration`) and `aspectRatio` into `project.json`.
  - `desk status --sync` includes `productionConfig` in JSON output.
- **Omit unset `count` in job payloads (`src/workflow/payloads.ts`, `src/client/httpClient.ts`):**
  - `buildCreateJobPayload` and `HttpDeskGatewayClient.createJob` omit `count` when no scene/project override is set so the Gateway applies its project config defaults.
  - Preserves `count: 4` default for `reviewFrame` when `--review-candidates` is requested without an explicit `imageCount`.
- **Parallel multi-scene `desk retry` & help updates (`src/commands/retry.ts`, `src/workflow/recovery.ts`, `src/cli.ts`):**
  - Added `--scenes <id1,id2,...>`, repeatable `--scene`, and `--count <n>` (1–10) while keeping `--node`, `--agent`, `--exclude-agent`, and `--review-candidates`.
  - Dispatches independent `(scene, node)` targets in parallel within a single process, polls them in one shared loop, protects `project.json` with lock + atomic writes, and returns per-scene `results[]` (`sceneId`, `status`, `assigned_agent`, `downloadedAssets`, `error_code`).
  - Updated `desk --help` for `project-config` (`--video-count`) and `retry` (`--scenes`, `--count`, `--review-candidates`).
- **Skill documentation (`skills/muse-desk/SKILL.md`, `skills/muse-desk/references/cli-workflow.md`):**
  - Documented single skill source of truth, two-way config sync & Gateway defaults, parallel `desk retry`, keyframe-pair QA when pop/morph occurs, and post-storyboard edge-case review with an OpenAI collaborator agent (or a Muse agent fallback).
- **Tests (`tests/desk-retry-sync.test.ts`, `tests/phase1.test.ts`, `tests/relay-integration.test.ts`):**
  - Added unit and CLI tests covering `productionConfig` sync, omitted `count` payloads, and parallel multi-scene `retry`.

### Pending Acceptance (Chờ nghiệm thu)
- End-to-end verification against a live production Relay Gateway for:
  - Two-way `productionConfig` sync from `GET /projects/{id}` into `project.json` and Gateway default `count` resolution when `count` is omitted.
  - Multi-scene parallel `desk retry --scenes ... --count ...` with live workers.
  - Post-storyboard edge-case review with an OpenAI collaborator agent (or Muse agent fallback) in a live production run.
- Windows `.cmd` bootstrap wrapper test (`tests/bootstrap.test.ts` is skipped on Linux).
