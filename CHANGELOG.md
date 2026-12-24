# Changelog

## [Unreleased] - Tích hợp `fix/audit-regressions` & `codex/desk-approved-keyframes`

- Tích hợp `bbb0547` (`fix/audit-regressions`): xử lý thêm `error_code === "invalid_input"` trong vòng lặp auto-fix retry hữu hạn của `src/workflow/orchestrator.ts` và bổ sung kiểm thử trong `tests/desk-video-failover.test.ts`.
- Tích hợp `f9e213c` (`codex/desk-approved-keyframes`) tương thích với `main` hiện tại (giữ trần Ingredients theo Gateway và `cinemaflow-canvas-v2`):
  - Hỗ trợ gắn trực tiếp keyframe qua `desk select-frame --scene <id> --node <start|end> (--file <path> | --asset <id>)` và `start_asset_id`/`end_asset_id`/`start_file`/`end_file` trong `desk plan --scenes-file` (`src/commands/selectFrame.ts`, `src/workflow/planner.ts`, `src/workflow/mediaVerify.ts`, `src/workflow/recovery.ts`, `src/manifest.ts`, `src/client/mockAdapter.ts`).
  - `syncReferenceAssets` tải toàn bộ tệp trong `refs/*` (dedupe SHA-256) trong khi vẫn giới hạn `reference_asset_ids` mặc định theo capability của Gateway.
  - Bổ sung `tests/approved-keyframes.test.ts` (Mock CLI đạt; ca Live Gateway E2E đánh dấu skip do `muse-relay` ngoài phạm vi chưa hỗ trợ `start_asset_id`/`end_asset_id` trên `PUT /storyboard`).

## [0.1.2] - 2026-12-24

- Đồng bộ giới hạn tham chiếu chế độ `ingredients` theo `capabilities.video.max_reference_assets` thực tế của Gateway (tối đa `5`, hoặc thấp hơn/`0` khi Gateway quảng bá mức thấp) tại `src/commands/attachAsset.ts`, `src/workflow/orchestrator.ts`, `src/workflow/payloads.ts` và `src/workflow/planner.ts`, bỏ trần cứng `3` dành riêng cho `orchestrator === "desk"` trong khi giữ nguyên trần `2` cho chế độ `frames` và quy tắc đặt `start` lên đầu danh sách tham chiếu.
- Cập nhật `skills/muse-desk/references/cli-workflow.md` và bộ kiểm thử `tests/desk-ingredients-default.test.ts`, `tests/desk-qa-20s.test.ts` cho các mức `0`/`3`/`5` (gồm 4–5 tham chiếu).
- Tăng phiên bản `muse-relay-agent` lên `0.1.2`.

## [Unreleased] - Lệnh `desk asset-node` cho Asset Node độc lập trên Canvas

- Thêm `supports_asset_nodes` và CRUD `listAssetNodes` / `createAssetNode` / `updateAssetNode` / `deleteAssetNode` vào `DeskGatewayClient`, `HttpGatewayClient` và `MockGatewayAdapter`.
- Thêm lệnh `desk asset-node` (`src/commands/assetNode.ts`, `src/cli.ts`) hỗ trợ `--list`, `--file` (dedupe SHA-256), `--asset`, `--prompt`, `--kind <prop|product|background|character>`, `--name`, `--scenes`, `--node`, `--delete` với idempotency key và trạng thái `assetNodes` lưu trong `project.json`; đồng bộ `referenceAssetIds` trong `project.json` khi đổi ảnh node (kể cả khi không truyền `--scenes` và giữ nguyên ảnh cũ nếu node khác còn dùng chung).
- Cập nhật `skills/muse-desk/SKILL.md`, `skills/muse-desk/references/cli-workflow.md` và bổ sung `tests/asset-node.test.ts`.

## [Unreleased] - Luồng `start` → `video` cho Ingredients khi `supports_start_end_frames: false`

- Sửa `getRequiredNodes` và `dispatchAndPollSceneJobs` trong `src/workflow/orchestrator.ts` để chế độ `ingredients` khi `capabilities.image.enabled: true` vẫn tạo ảnh `start` trước rồi mới đính kèm vào job `video` (kể cả khi `supports_start_end_frames: false` và `supports_frame_references: true`), giữ nguyên chạy gối đầu giữa các cảnh, `--keyframes-only`, và tái sử dụng ảnh `start` đã attach sẵn.
- Bỏ chặn `reviewFrame` cho `ingredients` trong `src/workflow/payloads.ts` để hỗ trợ `--review-candidates` / `desk select-frame` và báo lỗi rõ khi thiếu đầu vào hoặc cấu hình không cho phép đính kèm ảnh `start`; cập nhật `src/commands/selectFrame.ts` để reset `video` khi đổi ảnh `start` mới.
- Cập nhật Step 1 và Step 5 trong `skills/muse-desk/SKILL.md` và bổ sung bộ kiểm thử `tests/desk-ingredients-start-video.test.ts`.

## [Unreleased] - Kế hoạch Agent Desk cho Relay v3

- Thêm kế hoạch triển khai CLI và skill Muse Desk trên Codex và Antigravity với Gateway Muse4AI.
- Đồng bộ mã lỗi CLI (`missing_token`, đọc `error` lồng nhau từ Relay), đọc đầy đủ `capabilities` thực tế (`groups_enabled`, `supports_start_end_frames`, `max_duration_seconds`, `max_reference_assets`, `orchestrators`), cảnh báo `start_end_frames_unsupported`, và kiểm tra `max_duration_seconds` ở `plan`, `revise`, và `--scenes-file`.
- Cập nhật `contracts/desk-v1.openapi.yaml`, `docs/cli-setup.md`, `docs/cli-reference.md`, `skills/muse-desk/SKILL.md`, và thay fixture HTTP Helper bằng giả lập Muse4AI trong kiểm thử tích hợp.
- Giữ luồng `Start → End → Video` và `video_mode=frames` (`reference_asset_ids=[start,end]`) khi Gateway hỗ trợ `supports_frame_references`, cảnh báo rõ khi `supports_start_end_frames=false` hoặc thiếu ảnh tham chiếu; bổ sung kiểm thử HTTP cho Frames, takeover dự án cũ (grant/scope, heartbeat, pause/resume/stop) và khôi phục job qua restart không phát trùng.

## [Unreleased] - Ràng buộc cảnh đích và đồng bộ đồng thời cho `desk attach-asset`

- `desk attach-asset --node start|end` lấy `sceneIndex` và `state_revision` trực tiếp từ Gateway (`getProject`), khôi phục asset khớp SHA-256 nếu đã gắn trên node đích, đưa `prevFrameTarget` vào `idempotencyKey` để ca `A → B → A` chọn lại ảnh `A` trên Gateway, và gửi `X-Expected-Revision` (không đưa `expected_revision` vào idempotency fingerprint của `MockDeskGatewayClient`).
- `desk attach-asset --node video` dùng `add_reference_asset_ids` kèm kiểm tra giới hạn theo snapshot mới nhất và retry `409 revision_conflict` (tối đa 3 lần), chỉ đăng ký `manifest.assets` sau khi `reviseScene` thành công.

## [0.1.1] - 2026-12-20

- Added `desk attach-asset --workspace <dir> --scene <Sxx> --file <path> [--node start|video|end]` to upload and attach a local image directly to a single scene node without leaking it to other scenes or triggering `reference_asset_limit_exceeded` on global refs.
- Forwarded `X-Target-Key` in `HttpDeskGatewayClient.uploadAsset` and added `target_key` handling in `MockDeskGatewayClient.uploadAsset` and `contracts/desk-v1.openapi.yaml`.
- Updated `docs/cli-reference.md` and added `tests/desk-attach-asset.test.ts`.
- Bumped `muse-relay-agent` to `0.1.1`.

## [Unreleased] - Mặc định Desk Ingredients & quy tắc kịch bản dịch vụ hiện tại

- Mặc định `desk init` (`--studio-type`) sang `ingredients` khi không chỉ định, vẫn tôn trọng `--studio-type start_end_frames`.
- Cập nhật `getRequiredNodes`, `buildCreateJobPayload`, `planProject` và hướng dẫn `skills/muse-desk/` cho luồng Ingredients: bỏ node `end` khỏi luồng mặc định, chặn biên payload Desk ở tối đa 3 ảnh (`1` ảnh đầu + tối đa `2` ảnh nhận diện nhân vật, không đưa ảnh đích cuối vào reference list; giữ trần provider chung `5`), không nuốt lỗi `reviseScene` khi đồng bộ ref trước khi dispatch `video`, sinh mô tả trạng thái kết thúc cụ thể theo từng cảnh/beat trong `video_prompt` mặc định, và hỗ trợ đánh dấu `requires_external_first_last_frame` / `external_service_note` cho cảnh bắt buộc khớp khung cuối qua dịch vụ ngoài.

## [Unreleased] - Desk Canvas production control

- Added `desk session watch` for production heartbeat, Pause, Resume after Canvas synchronization, Stop acknowledgement, and verified owner messages from the linked project room.
- Added `desk session claim`, `pause`, and `complete` for handling natural-language owner requests once and replying as Desk.
- Deploy alongside the Gateway production-session migration and rebuild or re-bootstrap the Desk CLI. Existing mock workspaces retain offline operation.

## [Unreleased] - Desk frames keyframe-only retry

- Allow an explicit per-job Desk frames retry to use the selected start and end keyframes without inherited character references. No migration required.


## [Unreleased] - `codex/desk-qa-character-skill`

### Added & Changed
- **Quality preset wiring (`src/types.ts`, `src/client/types.ts`, `src/client/httpClient.ts`, `src/client/mockAdapter.ts`):**
  - Added `QualityTier` (`fast` | `balanced` | `strict`), `QaMode` (`none` | `careful` | `strict`), `QualityRequirements`, `QualityPresetTier`, and `QualityPresets` types, plus `quality_presets` on `GatewayCapabilities`, `quality_tier` / `qa_mode` on `CreateProjectRequest` and `ProjectConfigRequest`, `quality_tier` / `qa_mode` / `quality_requirements` on `GatewayProject.production_config`, `ProjectManifest.productionConfig`, and `ProjectConfigResponse`, and `quality_tier` / `qa_mode` / `distinct_worker_count` / `required_min_workers` / `quality_threshold_met` / `quality_warning` on `GatewayJob` and `ManifestJob`.
  - Updated `HttpDeskGatewayClient` (`getCapabilities`, `createProject`, `updateConfig`, `mapRelayProject`, `mapRelayJob`) to parse `quality_presets`, forward preset fields, preserve legacy project behavior when `state.deskQualityTier` / `state.deskQaMode` are absent, and map job quality threshold metadata.
  - Updated `MockDeskGatewayClient` (`getCapabilities`, `createProject`, `updateConfig`, `createJob`, `advanceJobLifecycle`, `selectFrame`) for full Gateway quality preset, validation (`400 invalid_quality_tier`, `400 invalid_qa_mode`, `409 cinema_manager_controls_production`), distinct worker threshold, and 4-image `fast` selection parity.
- **CLI preset configuration, review-flag resolution & fast candidate selection (`src/manifest.ts`, `src/commands/projectConfig.ts`, `src/commands/status.ts`, `src/commands/resume.ts`, `src/commands/retry.ts`, `src/commands/selectFrame.ts`, `src/workflow/payloads.ts`, `src/workflow/recovery.ts`, `src/workflow/orchestrator.ts`, `src/cli.ts`):**
  - Added `--quality-tier <fast|balanced|strict>` and `--qa-mode <none|careful|strict>` to `desk project-config`, calling `client.updateConfig` **before** updating `project.json` so Gateway errors leave the local manifest clean, and returning `thresholdReachable` / `thresholdWarning`.
  - Added `resolveEffectiveReviewCandidates` and `collectQualityWarnings`: `balanced` and `strict` keep `review_candidates: true` across `resume` and `retry` even when `--review-candidates` is omitted (including `strict` video when `video_count === 1`), while `fast` (`qa_mode=none`) never forces `review_candidates: true` even when `--review-candidates` is passed.
  - Enabled `resume` (`frameCandidates`) and `select-frame` to surface and approve 4-image candidate batches produced under `fast` without weakening wrong-scope, stale, or single-auto-selected guards, and surfaced `qualityTier`, `qaMode`, `qualityRequirements`, and `qualityWarnings` in `status`, `resume`, and `retry`.
- **OpenAPI, Docs & Isolated Tests (`contracts/desk-v1.openapi.yaml`, `docs/cli-reference.md`, `tests/desk-quality-presets.test.ts`):**
  - Documented `PATCH /projects/{id}/config`, quality preset schemas, and `Job` quality fields in `contracts/desk-v1.openapi.yaml` and updated `docs/cli-reference.md`.
  - Added isolated test suite `tests/desk-quality-presets.test.ts` covering capabilities `quality_presets`, non-dispatching pre-confirmation config, preset persistence (`fast` / `balanced` / `strict`), fast 4-image candidate selection + auto video, invalid/conflict error isolation, and insufficient-worker threshold warnings.

## [Unreleased] - `feat/desk-revise-scene`

### Added & Changed
- **Single-scene `desk revise` endpoint & CLI flags (`src/commands/plan.ts`, `src/cli.ts`, `src/types.ts`, `src/client/types.ts`, `src/client/httpClient.ts`, `src/client/mockAdapter.ts`):**
  - Added `reviseScene` (`PATCH /api/desk/v1/projects/{id}/scenes/{sceneId}`) to `DeskGatewayClient`, `HttpDeskGatewayClient` (mapping `res.project` via `mapRelayProject`), and `MockDeskGatewayClient` (serialized under `withStateLock`, checking `expected_revision`, scene existence, asset UUID format & same-project ownership including output assets from other scenes, studio-type reference limits `2`/`5`, order-preserving deduplication, `changed_fields`, `nodes_to_retry`, and no-op handling).
  - Extended `desk revise` with `--reference-asset-ids <csv>` (`""` clears), repeatable `--add-ref <assetId>` / `--remove-ref <assetId>`, `--clear-refs`, `--duration-seconds <int>`, `--continuity-notes <text>` (`""` clears), and `--expected-revision <int>`, with early conflict/empty-flag validation and capabilities duration checks.
  - Updated `revise` output JSON with `sceneId`, `totalDurationSeconds`, `changedFields`, `nodesToRetry`, and `noop` without auto-retrying jobs.
- **Single-scene manifest reconciliation, rollback safety & `status --sync` recovery (`src/manifest.ts`, `src/workflow/planner.ts`, `src/workflow/recovery.ts`):**
  - Added `reconcileSceneRevision` (`src/manifest.ts`) and `reviseScene` (`src/workflow/planner.ts`; keeping `reviseScenePrompts` compatibility alias) with divergence check before patching, no file re-uploads or full `PUT /storyboard`, and atomic updates to `project.json` and `storyboard/{storyboard.json,script.md,characters.md}` (supporting current object, legacy `put_request`, root array, and camelCase scene keys).
  - Snapshots the 4 local files before writing and performs best-effort atomic rollback with `local_sync_required` guidance on local write failures; updated `syncProjectSnapshot` (`desk status --sync`) to refresh `storyboard/*` artifacts alongside `project.json`.
- **Contracts, Docs, Skill & Tests (`contracts/desk-v1.openapi.yaml`, `docs/cli-reference.md`, `skills/muse-desk/SKILL.md`, `skills/muse-desk/references/cli-workflow.md`, `tests/desk-revise-scene.test.ts`):**
  - Documented `PATCH /projects/{id}/scenes/{sceneId}` and `ReviseSceneRequest` / `ReviseSceneResponse` schemas in OpenAPI, updated CLI reference and skill docs, and added isolated QA tests in `tests/desk-revise-scene.test.ts`.

## [Unreleased] - `feat/select-frame-new-round`

### Fixed & Added
- **CLI `select-frame` new-round replacement, downstream reset, & snapshot sync (`src/commands/selectFrame.ts`, `src/workflow/orchestrator.ts`, `src/workflow/recovery.ts`, `src/manifest.ts`, `src/client/httpClient.ts`, `src/client/mockAdapter.ts`, `src/types.ts`):**
  - Updated `getCurrentRoundJobsForNode` and `getLatestJobForNode` to separate non-`topUp` rounds (`topUp` vs fresh retry) and exclude `stale` jobs so superseded rounds and reset downstream jobs never block `select-frame` or `resume`.
  - Updated `desk select-frame` to keep approved assets intact during new-round review, allow replacement with verified candidates from the current newer round, reject stale old-round candidates (`frame_candidate_stale`), reject wrong project/scene/node scopes (`frame_candidate_not_found`), preserve idempotency, keep same-round swaps blocked (`frame_already_selected`), and enforce early-review (> 2/3) before committing locally.
  - Reset dependent downstream manifest nodes (`start` -> `end` & `video`; `end` -> `video`) and recomputed `scene.status` after successful replacement, and extended `HttpDeskGatewayClient` + `syncProjectSnapshot` to reconcile canonical `start_frame`, `end_frame`, and `video` states (and `MockDeskGatewayClient` for full parity).
  - Added mock CLI, partial crash sync/resume recovery, and live Gateway HTTP E2E coverage in `tests/select-frame-new-round.test.ts`.

## [Unreleased] - `feat/worker-progress-cli`

### Added & Changed
- **Real-time worker & sub-task progress stream on `stderr` (`src/workflow/progressLogger.ts`, `src/workflow/orchestrator.ts`, `src/workflow/recovery.ts`, `src/commands/context.ts`, `src/cli.ts`):**
  - Added `JobProgressTracker` to stream deduplicated, line-buffered timestamped sub-task updates (`#1..#N`) and progress/distribution summaries immediately to `stderr` during wait loops in `resume` and `retry`, while keeping `stdout` strictly as one final JSON object.
  - Added `--quiet` / `-q` global flag to suppress progress output on `stderr` (with wait-mode progress enabled by default; skipped for `--no-wait` and `--sync-only`).
  - Falls back cleanly for older Gateways lacking `subTasks` or `agentDistribution`.
- **Gateway Job DTO & timeout snapshot (`src/types.ts`, `src/client/httpClient.ts`, `src/manifest.ts`, `src/commands/resume.ts`, `src/commands/retry.ts`, `contracts/desk-v1.openapi.yaml`):**
  - Mapped optional `subTasks` and `agentDistribution` on `GatewayJob` / `ManifestJob` and updated `contracts/desk-v1.openapi.yaml`.
  - Preserved the latest `subTasks` and `agentDistribution` snapshot in `retry` and `resume` (`activeJobs`) JSON outputs when `--timeout-ms` expires.
- **Tests (`tests/worker-progress.test.ts`):**
  - Added unit and CLI integration tests covering snapshot deduplication, 1-based sub-task formatting, worker transitions (`queued`, `running`, `reassigned`, `succeeded`, `failed`, `timeout`), `--quiet`, `--no-wait`, `--sync-only`, `--timeout-ms` snapshot preservation, spawned `stderr`-before-`stdout` streaming, and old-Gateway compatibility.

### Notes
- No database or schema migration in `muse-relay-agent` (local file-based `project.json` manifest).
- Windows `.cmd` bootstrap wrapper test (`tests/bootstrap.test.ts`) is skipped on Linux.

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
