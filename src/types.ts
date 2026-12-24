/**
 * Core domain types for Desk local workspace manifests (`project.json`)
 * and `/api/desk/v1` Gateway DTOs matching `contracts/desk-v1.openapi.yaml`.
 */

export const SCHEMA_VERSION = 1 as const;

export type OrchestratorMode = "desk" | "cinema_manager";
export type ProjectStatus = "active" | "done" | "archived";
export type SceneRole = "hook" | "setup" | "body" | "reward";
export type JobType = "image" | "video";
export type NodeType = "start" | "end" | "video";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type QualityTier = "fast" | "balanced" | "strict";
export type QaMode = "none" | "careful" | "strict";

export interface QualityRequirements {
  capable_image_count: number;
  live_image_count: number;
  capable_video_count: number;
  live_video_count: number;
  image_min_workers: number;
  video_min_workers: number;
  image_threshold_reachable: boolean;
  video_threshold_reachable: boolean;
}

export interface QualityPresetTier {
  tier: QualityTier;
  label_vi: string;
  image_count: number;
  video_count: number;
  qa_mode: QaMode;
  review_candidates: boolean;
  min_qa_pass_score?: number;
  image_min_workers: number;
  video_min_workers: number;
  image_threshold_reachable: boolean;
  video_threshold_reachable: boolean;
}

export interface QualityPresets {
  question_vi: string;
  worker_summary: {
    capable_image_count: number;
    live_image_count: number;
    capable_video_count: number;
    live_video_count: number;
  };
  tiers: QualityPresetTier[];
}
export type SubTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timeout"
  | "reassigned";

export interface GatewaySubTask {
  index: number;
  taskId: string;
  agentId: string | null;
  agentName: string | null;
  status: SubTaskStatus;
  updatedAt: string;
  errorCode: string | null;
  errorMessage: string | null;
}
export type AssetKind = "reference" | "image" | "video" | "audio" | "export";
export type GroupMemberKind = "owner" | "agent";

// ---------------------------------------------------------------------------
// Local Workspace Manifest Types (`project.json`)
// ---------------------------------------------------------------------------

export type StudioType = "start_end_frames" | "ingredients";

export interface ProjectBrief {
  title: string;
  topic: string;
  summary: string;
  targetDurationSeconds: number;
  aspectRatio: string;
  studioType?: StudioType;
  style?: string;
  openaiAgentId?: string;
  museRecipients?: string[];
  /** Relative paths under `refs/` */
  referenceFiles: string[];
  createdAt: string;
}

export type ManifestSceneStatus =
  | "planned"
  | "generating"
  | "ready"
  | "failed"
  | "cancelled";

export interface ManifestScene {
  id: string;
  index: number;
  name: string;
  role: SceneRole;
  durationSeconds: number;
  startPrompt: string;
  endPrompt: string;
  videoPrompt: string;
  editorialTrimNotes?: string;
  scaleAnchorDesc?: string;
  stateChange?: string;
  requiresExternalFirstLastFrame?: boolean;
  externalServiceNote?: string;
  referenceAssetIds: string[];
  /** Local relative path for start keyframe (e.g. `assets/scene-1/start.png`) */
  startImagePath?: string;
  startAssetId?: string;
  startSelectedJobId?: string;
  startSelectedRoundJobIds?: string[];
  /** Local relative path for end keyframe (e.g. `assets/scene-1/end.png`) */
  endImagePath?: string;
  endAssetId?: string;
  endSelectedJobId?: string;
  endSelectedRoundJobIds?: string[];
  /** Local relative path for video clip (e.g. `assets/scene-1/clip.mp4`) */
  videoPath?: string;
  videoAssetId?: string;
  videoSelectedJobId?: string;
  videoSelectedRoundJobIds?: string[];
  imageCount?: number;
  videoCount?: number;
  status: ManifestSceneStatus;
}

export type PendingIntentKind =
  | "create_project"
  | "put_storyboard"
  | "create_job"
  | "upload_asset"
  | "create_group"
  | "post_group_message";

export type PendingIntentStatus = "pending" | "committed" | "failed" | "superseded";

export interface PendingIntent {
  skipCharacterReferences?: boolean;
  intentId: string;
  kind: PendingIntentKind;
  idempotencyKey: string;
  payloadHash: string;
  sceneId?: string;
  nodeType?: NodeType;
  resolvedId?: string;
  reviewCandidates?: boolean;
  topUp?: boolean;
  status: PendingIntentStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  key: string;
  kind: PendingIntentKind;
  payloadHash: string;
  intentId: string;
  resolvedId?: string;
  status: PendingIntentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AssignedAgent {
  id: string;
  name: string;
}

export function normalizeAssignedAgent(value: unknown): AssignedAgent | null {
  if (value && typeof value === "object") {
    const obj = value as { id?: unknown; name?: unknown };
    const id = typeof obj.id === "string" && obj.id.trim().length > 0 ? obj.id.trim() : undefined;
    const name =
      typeof obj.name === "string" && obj.name.trim().length > 0 ? obj.name.trim() : undefined;
    if (id) {
      return { id, name: name ?? id };
    }
    if (name) {
      return { id: name, name };
    }
    return null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const trimmed = value.trim();
    return { id: trimmed, name: trimmed };
  }
  return null;
}

export interface ManifestJob {
  jobId: string;
  projectId: string;
  sceneId: string;
  jobType: JobType;
  nodeType: NodeType;
  idempotencyKey: string;
  status: JobStatus;
  phase?: "production" | "qa" | "approved" | "rejected" | "superseded";
  cancelRequested: boolean;
  assetIds: string[];
  reviewCandidates?: boolean;
  topUp?: boolean;
  stale?: boolean;
  workerCount?: number;
  earlyReviewSeenCount?: number;
  qualityTier?: QualityTier;
  qaMode?: QaMode;
  distinctWorkerCount?: number;
  requiredMinWorkers?: number;
  qualityThresholdMet?: boolean;
  qualityWarning?: string;
  errorCode: string | null;
  errorMessage: string | null;
  retryable: boolean;
  assignedAgent: AssignedAgent | null;
  subTasks?: GatewaySubTask[];
  agentDistribution?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface ManifestAsset {
  assetId: string;
  projectId: string;
  sceneId: string | null;
  jobId: string | null;
  kind: AssetKind;
  /** Workspace-relative POSIX path (never absolute or escaping workspace) */
  relativePath: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  verified: boolean;
  downloadedAt: string | null;
  uploadedAt: string | null;
}

export interface ManifestExport {
  exportId: string;
  assetId: string | null;
  /** Workspace-relative POSIX path (e.g. `exports/final.mp4`) */
  relativePath: string;
  durationSeconds: number;
  videoCodec: string;
  audioCodec: string | null;
  width: number;
  height: number;
  sha256: string;
  verified: boolean;
  createdAt: string;
}

export interface ProjectManifest {
  schemaVersion: typeof SCHEMA_VERSION;
  brief: ProjectBrief;
  projectId: string | null;
  webUrl: string | null;
  orchestrator: OrchestratorMode;
  manager?: GatewayProject["manager"];
  studio_type?: StudioType;
  productionConfig?: {
    aspectRatio?: string;
    imageCount?: number;
    videoCount?: number;
    videoDuration?: number;
    qualityTier?: QualityTier;
    qaMode?: QaMode;
    qualityRequirements?: QualityRequirements;
  };
  stateRevision: number;
  storyboardRevision: number;
  groupId: string | null;
  scenes: ManifestScene[];
  pendingIntents: PendingIntent[];
  idempotencyKeys: Record<string, IdempotencyRecord>;
  jobs: Record<string, ManifestJob>;
  assets: Record<string, ManifestAsset>;
  assetNodes?: Record<string, DeskAssetNode>;
  exports: ManifestExport[];
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Gateway DTOs (`/api/desk/v1`)
// ---------------------------------------------------------------------------

export interface AgentCapabilitySummary {
  id: string;
  name: string;
  capabilities: Array<"chat" | "image" | "video">;
  live?: boolean;
}

export interface ProjectGrantSummary {
  project_id: string;
  scope: "read" | "write";
}

export interface GatewayCapabilities {
  supports_frame_candidate_review?: boolean;
  supports_character_reference?: boolean;
  supports_asset_nodes?: boolean;
  quality_presets?: QualityPresets;
  api_version: string;
  can_create_projects?: boolean;
  project_grants?: ProjectGrantSummary[];
  orchestrators: OrchestratorMode[];
  image: {
    enabled: boolean;
    supported_aspect_ratios: string[];
    max_reference_assets: number;
    max_file_size_mb: number;
    max_prompt_chars?: number;
  };
  video: {
    enabled: boolean;
    supported_durations_seconds: number[];
    max_duration_seconds: number;
    supported_aspect_ratios: string[];
    max_reference_assets: number;
    max_file_size_mb: number;
    supports_start_end_frames?: boolean;
    supports_frame_references?: boolean;
    supports_text?: boolean;
  };
  groups_enabled: boolean;
  polling_interval_ms: number;
  idempotency_ttl_seconds: number;
  available_agents?: AgentCapabilitySummary[];
}

export interface StoryboardAssetRef {
  id: string;
  name: string;
  kind: "product" | "prop" | "setting" | "character" | "other";
  prompt: string;
  uses_character_ref?: boolean;
  reference_asset_ids?: string[];
}

export interface StoryboardScene {
  id: string;
  name: string;
  role: SceneRole;
  duration_seconds: number;
  editorial_trim_notes?: string;
  start_prompt: string;
  end_prompt: string;
  video_prompt: string;
  scale_anchor_desc?: string;
  screen_direction?: string;
  state_change?: string;
  requires_external_first_last_frame?: boolean;
  external_service_note?: string;
  reference_asset_ids?: string[];
  start_asset_id?: string;
  end_asset_id?: string;
  start_frame?: {
    asset_id?: string | null;
    file_path?: string | null;
    selected_job_id?: string | null;
    selected_round_job_ids?: string[];
  };
  end_frame?: {
    asset_id?: string | null;
    file_path?: string | null;
    selected_job_id?: string | null;
    selected_round_job_ids?: string[];
  };
  video?: {
    asset_id?: string | null;
    file_path?: string | null;
    selected_job_id?: string | null;
    selected_round_job_ids?: string[];
  };
}

export interface CreateProjectRequest {
  name: string;
  description?: string;
  topic: string;
  aspect_ratio?: string;
  orchestrator?: OrchestratorMode;
  studio_type?: StudioType;
  openai_agent_id?: string;
  muse_recipients?: string[];
  quality_tier?: QualityTier;
  qa_mode?: QaMode;
  brief?: Record<string, unknown>;
}

export interface UpdateProjectRequest {
  name?: string;
  description?: string;
  status?: ProjectStatus;
  orchestrator?: OrchestratorMode;
  studio_type?: StudioType;
  openai_agent_id?: string;
  muse_recipients?: string[];
  expected_revision?: number;
}

export interface GatewayProject {
  id: string;
  name: string;
  description: string;
  topic: string;
  aspect_ratio: string;
  orchestrator: OrchestratorMode;
  manager?: { enabled: boolean; status: string; last_error?: string };
  desk_operator?: {
    credential_id: string | null;
    credential_name: string | null;
    agent_name: string | null;
    model: string | null;
  } | null;
  studio_type?: StudioType;
  status: ProjectStatus;
  state_revision: number;
  storyboard_revision: number;
  web_url: string;
  group_id: string | null;
  production_config?: {
    aspect_ratio?: string;
    image_count?: number;
    video_count?: number;
    video_duration?: number;
    quality_tier?: QualityTier;
    qa_mode?: QaMode;
    quality_requirements?: QualityRequirements;
  };
  openai_agent_id?: string;
  muse_recipients?: string[];
  scenes: StoryboardScene[];
  created_at: string;
  updated_at: string;
}

export interface GatewayProjectSummary {
  id: string;
  name: string;
  description: string;
  tool_id: string;
  studio_type: StudioType;
  topic: string;
  scene_count: number;
  status: ProjectStatus;
  orchestrator: OrchestratorMode;
  state_revision: number;
  web_url: string;
  created_at: string;
  updated_at: string;
}

export interface PutStoryboardRequest {
  expected_revision: number;
  topic: string;
  category?: string;
  total_duration_seconds: number;
  dependency_explanation?: string;
  assets?: StoryboardAssetRef[];
  scenes: StoryboardScene[];
}

export interface PutStoryboardResponse {
  project_id: string;
  storyboard_revision: number;
  state_revision: number;
  topic?: string;
  category?: string;
  total_duration_seconds: number;
  dependency_explanation?: string;
  assets?: StoryboardAssetRef[];
  scenes: StoryboardScene[];
  updated_at: string;
}

export type ReviseChangedField =
  | "start_prompt"
  | "end_prompt"
  | "video_prompt"
  | "duration_seconds"
  | "continuity_notes"
  | "reference_asset_ids";

export interface ReviseSceneRequest {
  expected_revision: number;
  start_prompt?: string;
  end_prompt?: string;
  video_prompt?: string;
  duration_seconds?: number;
  continuity_notes?: string;
  reference_asset_ids?: string[];
  add_reference_asset_ids?: string[];
  remove_reference_asset_ids?: string[];
  clear_references?: boolean;
}

export interface ReviseSceneResponse {
  project_id: string;
  scene_id: string;
  scene: StoryboardScene;
  storyboard_revision: number;
  state_revision: number;
  total_duration_seconds: number;
  changed_fields: ReviseChangedField[];
  nodes_to_retry: NodeType[];
  updated_at: string;
}

export interface CreateJobRequest {
  skip_character_references?: boolean;
  scene_id: string;
  job_type: JobType;
  node_type: NodeType;
  prompt: string;
  duration_seconds?: number;
  video_mode?: "frames" | "ingredients";
  aspect_ratio?: string;
  reference_asset_ids?: string[];
  preferred_agent?: string;
  exclude_agent_ids?: string[];
  count?: number;
  review_candidates?: boolean;
  top_up?: boolean;
}

export interface GatewayJob {
  id: string;
  project_id: string;
  scene_id: string;
  job_type: JobType;
  node_type: NodeType;
  status: JobStatus;
  phase?: ManifestJob["phase"];
  idempotency_key: string;
  asset_ids: string[];
  candidates?: Array<{
    asset_id?: string;
    assetId?: string;
    file_path?: string;
    [key: string]: unknown;
  }>;
  review_candidates?: boolean;
  top_up?: boolean;
  worker_count?: number;
  quality_tier?: QualityTier;
  qa_mode?: QaMode;
  distinct_worker_count?: number;
  required_min_workers?: number;
  quality_threshold_met?: boolean;
  quality_warning?: string;
  error_code: string | null;
  error_message: string | null;
  retryable: boolean;
  cancel_requested: boolean;
  assigned_agent?: AssignedAgent | null;
  subTasks?: GatewaySubTask[];
  agentDistribution?: Record<string, number>;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface JobListResponse {
  items: GatewayJob[];
  next_cursor?: string | null;
  has_more: boolean;
}

export interface GatewayAsset {
  id: string;
  project_id: string;
  scene_id: string | null;
  job_id: string | null;
  kind: AssetKind;
  filename: string;
  file_path?: string;
  storage_path?: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  is_export: boolean;
  content_url: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  target_key?: string;
  state_revision?: number;
}

export type CharacterReferenceRequest =
  | { asset_id: string; prompt?: string }
  | { prompt: string; prompt_only: true }
  | { prompt: string; agent_id?: string; count?: number };

export interface CharacterReferenceResponse {
  asset_id?: string;
  prompt?: string;
  state_revision: number;
}

export interface ProjectConfigRequest {
  aspect_ratio?: string;
  image_count?: number;
  video_count?: number;
  video_duration?: number;
  quality_tier?: QualityTier;
  qa_mode?: QaMode;
}

export interface ProjectConfigResponse {
  aspect_ratio?: string;
  image_count?: number;
  video_count?: number;
  video_duration?: number;
  quality_tier?: QualityTier;
  qa_mode?: QaMode;
  quality_requirements?: QualityRequirements;
  state_revision: number;
  updated_at: string;
}

export interface UploadAssetRequest {
  scene_id?: string | null;
  job_id?: string | null;
  kind: AssetKind;
  filename: string;
  file_path?: string;
  storage_path?: string;
  content_type: string;
  sha256?: string;
  is_export?: boolean;
  content_base64: string;
  target_key?: string;
  expected_revision?: number;
  metadata?: Record<string, unknown>;
}

export interface AssetListResponse {
  items: GatewayAsset[];
  next_cursor?: string | null;
  has_more: boolean;
}

export interface GroupMember {
  id: string;
  name: string;
  kind: GroupMemberKind;
  role?: string;
}

export interface GatewayGroup {
  id: string;
  project_id: string;
  name: string;
  system_prompt: string;
  members: GroupMember[];
  created_at: string;
  updated_at: string;
}

export interface GroupListResponse {
  items: GatewayGroup[];
}

export interface CreateGroupRequest {
  name: string;
  system_prompt?: string;
  members: GroupMember[];
}

export interface UpdateGroupRequest {
  name?: string;
  system_prompt?: string;
  members?: GroupMember[];
}

export interface GroupMessage {
  id: string;
  group_id: string;
  project_id: string;
  sender_kind: GroupMemberKind;
  sender_name: string;
  content: string;
  mentions: string[];
  dispatched_to: string[];
  reference_asset_ids: string[];
  created_at: string;
}

export interface PostGroupMessageRequest {
  content: string;
  sender_kind?: GroupMemberKind;
  sender_name?: string;
  reference_asset_ids?: string[];
}

export interface PostGroupMessageResponse {
  group_id?: string;
  message_ids?: string[];
  status?: "recorded" | "pending" | "done";
  expires_at?: string;
  message: GroupMessage;
  woken_agents: string[];
  replies?: GroupMessage[];
}

export interface GroupMessageCursor {
  before: string;
  before_id: string;
}

export interface GroupMessagesPage {
  items: GroupMessage[];
  next_cursor?: string | GroupMessageCursor | null;
  has_more: boolean;
}

export type DeskAssetNodeKind = "prop" | "product" | "background" | "character" | "setting" | "other";

export interface DeskAssetNode {
  id: string;
  node_key: string;
  kind: DeskAssetNodeKind;
  name: string;
  prompt: string;
  asset_id: string | null;
  file_path: string | null;
  scene_ids: string[];
}

export interface CreateAssetNodeRequest {
  kind?: DeskAssetNodeKind;
  name?: string;
  prompt?: string;
  asset_id?: string;
  scene_ids?: string[];
}

export interface UpdateAssetNodeRequest {
  kind?: DeskAssetNodeKind;
  name?: string;
  prompt?: string;
  asset_id?: string;
  scene_ids?: string[];
}

export interface DeskSceneReferenceSnapshot {
  scene_id: string;
  reference_asset_ids: string[];
}

export interface AssetNodeResponse {
  project_id: string;
  state_revision: number;
  asset_node: DeskAssetNode;
  asset_nodes?: DeskAssetNode[];
  scene_references?: DeskSceneReferenceSnapshot[];
  attached_scene_ids?: string[];
}

export interface ListAssetNodesResponse {
  project_id: string;
  state_revision: number;
  asset_nodes: DeskAssetNode[];
  scene_references?: DeskSceneReferenceSnapshot[];
}

export interface DeleteAssetNodeResponse {
  ok: boolean;
  project_id: string;
  deleted_node_id: string;
  state_revision: number;
  asset_nodes: DeskAssetNode[];
  scene_references?: DeskSceneReferenceSnapshot[];
}

export interface GatewayErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  request_id?: string;
}
