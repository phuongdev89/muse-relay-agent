import { redactObject } from "../config.js";
import { createIdempotencyKey } from "../manifest.js";
import {
  type AssetKind,
  type AssetListResponse,
  type AssetNodeResponse,
  type AssignedAgent,
  type CharacterReferenceRequest,
  type CharacterReferenceResponse,
  type CreateAssetNodeRequest,
  type CreateGroupRequest,
  type CreateJobRequest,
  type CreateProjectRequest,
  type DeleteAssetNodeResponse,
  type GatewayAsset,
  type GatewayCapabilities,
  type GatewayErrorBody,
  type GatewayGroup,
  type GatewayJob,
  type GatewayProject,
  type GatewayProjectSummary,
  type GatewaySubTask,
  type GroupListResponse,
  type GroupMessage,
  type GroupMessageCursor,
  type GroupMessagesPage,
  type JobListResponse,
  type ListAssetNodesResponse,
  type NodeType,
  normalizeAssignedAgent,
  type PostGroupMessageRequest,
  type PostGroupMessageResponse,
  type ProjectConfigRequest,
  type ProjectConfigResponse,
  type ProjectGrantSummary,
  type PutStoryboardRequest,
  type PutStoryboardResponse,
  type QaMode,
  type QualityPresets,
  type QualityPresetTier,
  type QualityRequirements,
  type QualityTier,
  type ReviseChangedField,
  type ReviseSceneRequest,
  type UpdateAssetNodeRequest,
  type ReviseSceneResponse,
  type SceneRole,
  type StoryboardScene,
  type SubTaskStatus,
  type UpdateGroupRequest,
  type UpdateProjectRequest,
  type UploadAssetRequest,
} from "../types.js";
import type {
  ProductionGateway,
  ProductionHeartbeat,
  ProductionHeartbeatRequest,
  ProductionOwnerMessage,
  ProductionState,
} from "./productionTypes.js";
import {
  type CinemaManagerRetryResponse,
  type DeskGatewayClient,
  type DownloadedAssetContent,
  GatewayError,
  type ListAssetsQuery,
  type ListGroupMessagesQuery,
  type ListJobsQuery,
} from "./types.js";

export interface HttpDeskGatewayClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  agentName?: string;
  agentModel?: string;
  productionSessionId?: string;
  ownerMessageId?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const SUPPORTED_ASPECT_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4"];
const SUPPORTED_VIDEO_DURATIONS = [4, 5, 6, 7, 8, 9, 10];
const VALID_SCENE_ROLES = new Set<SceneRole>(["hook", "setup", "body", "reward"]);

// ---------------------------------------------------------------------------
// Relay `/api/desk/v1` Wire Types
// ---------------------------------------------------------------------------

interface RelayCapabilitiesResponse {
  supports_frame_candidate_review?: boolean;
  supports_character_reference?: boolean;
  supports_asset_nodes?: boolean;
  quality_presets?: unknown;
  can_create_projects?: boolean;
  groups_enabled?: boolean;
  orchestrators?: Array<"desk" | "cinema_manager">;
  polling_interval_ms?: number;
  idempotency_ttl_seconds?: number;
  image?: {
    enabled?: boolean;
    supported_aspect_ratios?: string[];
    max_reference_assets?: number;
    max_file_size_mb?: number;
    max_prompt_chars?: number;
  };
  video?: {
    enabled?: boolean;
    supported_durations_seconds?: number[];
    max_duration_seconds?: number;
    supported_aspect_ratios?: string[];
    max_reference_assets?: number;
    max_file_size_mb?: number;
    supports_start_end_frames?: boolean;
    supports_frame_references?: boolean;
    supports_text?: boolean;
  };
  projects?: ProjectGrantSummary[];
  media?: Array<"image" | "video">;
  muses?: Array<{
    recipient: string;
    name?: string;
    cap_image?: boolean;
    cap_video?: boolean;
    cap_chat?: boolean;
    capabilities?: string[];
    online?: boolean;
    setup_done?: boolean;
  }>;
}

interface RelayScene {
  id?: string;
  nameVi?: string;
  name?: string;
  role?: string;
  durationSeconds?: number;
  editorialTrimNotes?: string;
  startPrompt?: string;
  endPrompt?: string;
  videoPrompt?: string;
  scaleAnchorDesc?: string;
  stateChange?: string;
  requiresExternalFirstLastFrame?: boolean;
  externalServiceNote?: string;
  referenceAssetIds?: string[];
  startAssetId?: string;
  endAssetId?: string;
  startFrame?: {
    prompt?: string;
    selected?: {
      asset_id?: string | null;
      file_path?: string | null;
      [key: string]: unknown;
    } | null;
    selectedJobId?: string | null;
    selectedRoundJobIds?: string[];
    [key: string]: unknown;
  };
  endFrame?: {
    prompt?: string;
    selected?: {
      asset_id?: string | null;
      file_path?: string | null;
      [key: string]: unknown;
    } | null;
    selectedJobId?: string | null;
    selectedRoundJobIds?: string[];
    [key: string]: unknown;
  };
  video?: {
    asset_id?: string | null;
    file_path?: string | null;
    customVideoPrompt?: string;
    selectedJobId?: string | null;
    selectedRoundJobIds?: string[];
    [key: string]: unknown;
  };
}

interface RelayProject {
  id: string;
  tool_id?: string;
  scene_count?: number;
  name: string;
  description?: string;
  openai_agent_id?: string;
  state_revision: number;
  orchestrator: "desk" | "cinema_manager";
  manager?: { enabled: boolean | number; status: string; last_error?: string };
  desk_operator?: GatewayProject["desk_operator"];
  config?: {
    aspect_ratio?: string;
    image_count?: number;
    video_count?: number;
    video_duration?: number;
    quality_tier?: unknown;
    qa_mode?: unknown;
    quality_requirements?: unknown;
  };
  production_config?: {
    aspect_ratio?: string;
    image_count?: number;
    video_count?: number;
    video_duration?: number;
    quality_tier?: unknown;
    qa_mode?: unknown;
    quality_requirements?: unknown;
  };
  state?: {
    topic?: string;
    topicInput?: string;
    aspectRatio?: string;
    aspect_ratio?: string;
    genCountPerNode?: number;
    videoGenCountPerNode?: number;
    defaultVideoDuration?: number;
    videoDuration?: number;
    image_count?: number;
    video_count?: number;
    video_duration?: number;
    imageCount?: number;
    videoCount?: number;
    deskQualityTier?: unknown;
    deskQaMode?: unknown;
    storyboard?: {
      topic?: string;
      category?: string;
      totalDurationSeconds?: number;
      scenes?: RelayScene[];
    };
    scenes?: Array<
      RelayScene & {
        plan?: RelayScene;
      }
    >;
    [key: string]: unknown;
  };
  status?: "active" | "done";
  muse_recipients?: string[];
  created_at: string;
  updated_at: string;
}

interface RelayJob {
  id: string;
  project_id: string;
  scene_id: string | null;
  kind: "image" | "video";
  node_type: "start" | "end" | "video";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  cancellation_requested: boolean;
  assigned_agent?: AssignedAgent | string | null;
  phase?: GatewayJob["phase"];
  result_asset_ids: string[];
  candidates?: Array<{
    asset_id?: string;
    assetId?: string;
    file_path?: string;
    [key: string]: unknown;
  }>;
  review_candidates?: boolean;
  top_up?: boolean;
  worker_count?: number;
  quality_tier?: unknown;
  qa_mode?: unknown;
  distinct_worker_count?: unknown;
  required_min_workers?: unknown;
  quality_threshold_met?: unknown;
  quality_warning?: unknown;
  subTasks?: Array<{
    index?: unknown;
    taskId?: unknown;
    agentId?: unknown;
    agentName?: unknown;
    status?: unknown;
    updatedAt?: unknown;
    errorCode?: unknown;
    errorMessage?: unknown;
  }>;
  agentDistribution?: Record<string, unknown>;
  error: { code: string; message?: string; retryable: boolean } | null;
  created_at: string;
  updated_at: string;
}

interface RelayAsset {
  id: string;
  filename: string;
  file_path?: string;
  storage_path?: string;
  mime_type: string;
  scene_id: string | null;
  kind: "reference" | "output" | "export";
  created_at: string;
  size_bytes: number;
  sha256: string | null;
  target_key?: string;
  state_revision?: number;
}

interface RelayGroup {
  id: string;
  name: string;
  members: Array<{ muse_recipient: string; name: string }>;
  rules: string | null;
  created_at: string;
}

interface RelayMessage {
  id: string;
  text: string;
  from_kind: string;
  from_name: string;
  turn: number;
  batch_id: string | null;
  created_at: string;
  status: string;
}

interface RelayMessagePage {
  items: RelayMessage[];
  has_more: boolean;
  next_cursor: GroupMessageCursor | null;
}

interface RelayMessageAccepted {
  group_id: string;
  message_ids: string[];
  status: "recorded" | "pending" | "done";
  sender_name?: string;
  expires_at?: string;
}

/**
 * HTTP client for Relay `/api/desk/v1` using Node 22 native `fetch`.
 */
export class HttpDeskGatewayClient implements DeskGatewayClient, ProductionGateway {
  private readonly apiBase: string;
  private readonly originBase: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly agentName?: string;
  private readonly agentModel?: string;
  private readonly productionSessionId?: string;
  private readonly ownerMessageId?: string;

  constructor(options: HttpDeskGatewayClientOptions) {
    if (!options.baseUrl.trim()) {
      throw new Error("HttpDeskGatewayClient requires a non-empty baseUrl");
    }
    if (!options.token.trim()) {
      throw new Error("HttpDeskGatewayClient requires a non-empty bearer token");
    }
    const cleanBase = options.baseUrl.replace(/\/+$/, "");
    this.apiBase = cleanBase.endsWith("/api/desk/v1")
      ? cleanBase
      : `${cleanBase}/api/desk/v1`;
    this.originBase = deriveOriginBase(this.apiBase);
    this.token = options.token.trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.agentName = (options.agentName ?? process.env.MUSE_DESK_AGENT_NAME)?.trim();
    this.agentModel = (options.agentModel ?? process.env.MUSE_DESK_AGENT_MODEL)?.trim();
    this.productionSessionId = options.productionSessionId;
    this.ownerMessageId = options.ownerMessageId;
  }

  async startProduction(
    projectId: string,
    request: { launch_id: string; group_id?: string },
  ): Promise<ProductionHeartbeat> {
    return this.requestJson("POST", `/projects/${encodeURIComponent(projectId)}/production/start`, {
      body: request,
      timeoutMs: 8_000,
    });
  }

  async heartbeatProduction(
    projectId: string,
    request: ProductionHeartbeatRequest,
  ): Promise<ProductionHeartbeat> {
    return this.requestJson("POST", `/projects/${encodeURIComponent(projectId)}/production/heartbeat`, {
      body: request,
      timeoutMs: 8_000,
    });
  }

  async pauseProduction(
    projectId: string,
    sessionId: string,
    messageId: string,
  ): Promise<ProductionState> {
    const response = await this.requestJson<{ production: ProductionState }>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/production/control`,
      { body: { session_id: sessionId, action: "pause", message_id: messageId } },
    );
    return response.production;
  }

  async claimProductionMessage(
    projectId: string,
    messageId: string,
  ): Promise<ProductionOwnerMessage> {
    const response = await this.requestJson<{ message: ProductionOwnerMessage }>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/production/messages/${encodeURIComponent(messageId)}/claim`,
      { body: {} },
    );
    return response.message;
  }

  async completeProductionMessage(
    projectId: string,
    messageId: string,
    text?: string,
  ): Promise<{ complete: true }> {
    return this.requestJson(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/production/messages/${encodeURIComponent(messageId)}/complete`,
      { body: text === undefined ? {} : { text } },
    );
  }

  async getCapabilities(): Promise<GatewayCapabilities> {
    const raw = await this.requestJson<RelayCapabilitiesResponse>(
      "GET",
      "/capabilities",
    );
    const media = Array.isArray(raw.media) ? raw.media : [];
    const muses = Array.isArray(raw.muses) ? raw.muses : [];
    const availableAgents = muses
      .filter(
        (m) => typeof m.recipient === "string" && m.recipient.trim().length > 0,
      )
      .map((m) => {
        const caps: Array<"image" | "video" | "chat"> = [];
        if (m.cap_image) caps.push("image");
        if (m.cap_video) caps.push("video");
        if (m.cap_chat) caps.push("chat");
        if (caps.length === 0 && Array.isArray(m.capabilities)) {
          for (const c of m.capabilities) {
            if (c === "image" || c === "video" || c === "chat") {
              caps.push(c);
            }
          }
        }
        return {
          id: m.recipient,
          name: m.name?.trim() || m.recipient,
          capabilities: caps,
          live: Boolean(m.online && m.setup_done),
        };
      });
    const qualityPresets = parseQualityPresets(raw.quality_presets);
    const maxVideoDuration =
      typeof raw.video?.max_duration_seconds === "number" &&
      Number.isFinite(raw.video.max_duration_seconds) &&
      raw.video.max_duration_seconds > 0
        ? Math.round(raw.video.max_duration_seconds)
        : 10;
    const rawDurations = Array.isArray(raw.video?.supported_durations_seconds)
      ? raw.video.supported_durations_seconds.filter(
          (d): d is number =>
            typeof d === "number" && Number.isFinite(d) && d > 0 && d <= maxVideoDuration,
        )
      : [];
    const supportedDurations =
      rawDurations.length > 0
        ? rawDurations
        : SUPPORTED_VIDEO_DURATIONS.filter((d) => d <= maxVideoDuration);

    return {
      api_version: "1.0.0",
      can_create_projects: Boolean(raw.can_create_projects),
      supports_frame_candidate_review: raw.supports_frame_candidate_review === true,
      supports_character_reference: raw.supports_character_reference === true,
      supports_asset_nodes: raw.supports_asset_nodes === true,
      ...(qualityPresets ? { quality_presets: qualityPresets } : {}),
      project_grants: Array.isArray(raw.projects) ? raw.projects : [],
      orchestrators:
        Array.isArray(raw.orchestrators) && raw.orchestrators.length > 0
          ? raw.orchestrators
          : ["desk", "cinema_manager"],
      available_agents: availableAgents,
      image: {
        enabled:
          typeof raw.image?.enabled === "boolean"
            ? raw.image.enabled
            : media.includes("image"),
        supported_aspect_ratios:
          Array.isArray(raw.image?.supported_aspect_ratios) &&
          raw.image.supported_aspect_ratios.length > 0
            ? raw.image.supported_aspect_ratios
            : [...SUPPORTED_ASPECT_RATIOS],
        max_reference_assets:
          typeof raw.image?.max_reference_assets === "number" &&
          Number.isFinite(raw.image.max_reference_assets)
            ? raw.image.max_reference_assets
            : 4,
        max_file_size_mb:
          typeof raw.image?.max_file_size_mb === "number" &&
          Number.isFinite(raw.image.max_file_size_mb)
            ? raw.image.max_file_size_mb
            : 100,
        max_prompt_chars:
          typeof raw.image?.max_prompt_chars === "number" &&
          Number.isFinite(raw.image.max_prompt_chars)
            ? raw.image.max_prompt_chars
            : 6000,
      },
      video: {
        enabled:
          typeof raw.video?.enabled === "boolean"
            ? raw.video.enabled
            : media.includes("video"),
        supported_durations_seconds: supportedDurations,
        max_duration_seconds: maxVideoDuration,
        supported_aspect_ratios:
          Array.isArray(raw.video?.supported_aspect_ratios) &&
          raw.video.supported_aspect_ratios.length > 0
            ? raw.video.supported_aspect_ratios
            : [...SUPPORTED_ASPECT_RATIOS],
        max_reference_assets:
          typeof raw.video?.max_reference_assets === "number" &&
          Number.isFinite(raw.video.max_reference_assets)
            ? raw.video.max_reference_assets
            : 6,
        max_file_size_mb:
          typeof raw.video?.max_file_size_mb === "number" &&
          Number.isFinite(raw.video.max_file_size_mb)
            ? raw.video.max_file_size_mb
            : 100,
        supports_start_end_frames:
          typeof raw.video?.supports_start_end_frames === "boolean"
            ? raw.video.supports_start_end_frames
            : true,
        ...(typeof raw.video?.supports_frame_references === "boolean"
          ? { supports_frame_references: raw.video.supports_frame_references }
          : {}),
        ...(typeof raw.video?.supports_text === "boolean"
          ? { supports_text: raw.video.supports_text }
          : {}),
      },
      groups_enabled:
        typeof raw.groups_enabled === "boolean" ? raw.groups_enabled : true,
      polling_interval_ms:
        typeof raw.polling_interval_ms === "number" &&
        Number.isFinite(raw.polling_interval_ms) &&
        raw.polling_interval_ms > 0
          ? raw.polling_interval_ms
          : 2000,
      idempotency_ttl_seconds:
        typeof raw.idempotency_ttl_seconds === "number" &&
        Number.isFinite(raw.idempotency_ttl_seconds) &&
        raw.idempotency_ttl_seconds > 0
          ? raw.idempotency_ttl_seconds
          : 86400,
    };
  }

  async createProject(
    request: CreateProjectRequest,
    idempotencyKey?: string,
  ): Promise<GatewayProject> {
    const key = idempotencyKey?.trim() || createIdempotencyKey("proj");
    const wireBody = {
      name: request.name.trim().slice(0, 80),
      ...(request.description !== undefined
        ? { description: request.description.trim().slice(0, 500) }
        : {}),
      orchestrator: request.orchestrator ?? "desk",
      ...(request.studio_type
        ? { tool_id: request.studio_type === "ingredients" ? "ingredients" : "cinemaflow" }
        : {}),
      ...(request.openai_agent_id
        ? { openai_agent_id: request.openai_agent_id }
        : {}),
      ...(request.muse_recipients?.length
        ? { muse_recipients: request.muse_recipients }
        : {}),
      ...(request.quality_tier !== undefined
        ? { quality_tier: request.quality_tier }
        : {}),
      ...(request.qa_mode !== undefined ? { qa_mode: request.qa_mode } : {}),
    };
    const res = await this.requestJson<{ project: RelayProject }>(
      "POST",
      "/projects",
      { body: wireBody, idempotencyKey: key },
    );
    return mapRelayProject(res.project, this.originBase);
  }

  async listProjects(options?: { toolId?: string }): Promise<GatewayProjectSummary[]> {
    const query = options?.toolId ? `?tool_id=${encodeURIComponent(options.toolId)}` : "";
    const res = await this.requestJson<{ projects: RelayProject[] }>("GET", `/projects${query}`);
    return (res.projects ?? []).map((project) => {
      const mapped = mapRelayProject(project, this.originBase);
      const rawToolId = project.tool_id === "ingredients" || project.tool_id === "cinemaflow"
        ? project.tool_id
        : mapped.studio_type === "ingredients"
          ? "ingredients"
          : "cinemaflow";
      const sceneCount = typeof project.scene_count === "number"
        ? project.scene_count
        : mapped.scenes.length;
      return {
        id: mapped.id,
        name: mapped.name,
        description: mapped.description,
        tool_id: rawToolId,
        studio_type: mapped.studio_type ?? (rawToolId === "ingredients" ? "ingredients" : "start_end_frames"),
        topic: mapped.topic,
        scene_count: sceneCount,
        status: mapped.status,
        orchestrator: mapped.orchestrator,
        state_revision: mapped.state_revision,
        web_url: mapped.web_url,
        created_at: mapped.created_at,
        updated_at: mapped.updated_at,
      };
    });
  }

  async getProject(projectId: string): Promise<GatewayProject> {
    const res = await this.requestJson<{ project: RelayProject }>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}`,
    );
    return mapRelayProject(res.project, this.originBase);
  }

  async startCinemaManager(projectId: string): Promise<void> {
    await this.requestJson("POST", `/projects/${encodeURIComponent(projectId)}/manager`, {
      body: { action: "start" },
    });
  }

  async updateProject(
    projectId: string,
    request: UpdateProjectRequest,
  ): Promise<GatewayProject> {
    const wireBody = {
      ...(request.name !== undefined
        ? { name: request.name.trim().slice(0, 80) }
        : {}),
      ...(request.description !== undefined
        ? { description: request.description.trim().slice(0, 500) }
        : {}),
      ...(request.orchestrator !== undefined
        ? { orchestrator: request.orchestrator }
        : {}),
      ...(request.openai_agent_id !== undefined
        ? { openai_agent_id: request.openai_agent_id }
        : {}),
      ...(request.muse_recipients !== undefined
        ? { muse_recipients: request.muse_recipients }
        : {}),
    };
    const res = await this.requestJson<{ project: RelayProject }>(
      "PATCH",
      `/projects/${encodeURIComponent(projectId)}`,
      { body: wireBody },
    );
    return mapRelayProject(res.project, this.originBase);
  }

  async setCharacterReference(
    projectId: string,
    request: CharacterReferenceRequest,
    timeoutMs?: number,
  ): Promise<CharacterReferenceResponse> {
    return this.requestJson(
      "POST", `/projects/${encodeURIComponent(projectId)}/character-reference`,
      { body: request, timeoutMs },
    );
  }

  async clearCharacterReference(
    projectId: string,
    assetId?: string,
  ): Promise<{ candidates: unknown[]; state_revision: number; updated_at: string }> {
    const query = assetId ? `?asset_id=${encodeURIComponent(assetId)}` : "";
    return this.requestJson(
      "DELETE", `/projects/${encodeURIComponent(projectId)}/character-reference${query}`,
    );
  }

  async listAssetNodes(projectId: string): Promise<ListAssetNodesResponse> {
    return this.requestJson<ListAssetNodesResponse>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/asset-nodes`,
    );
  }

  async createAssetNode(
    projectId: string,
    request: CreateAssetNodeRequest,
    idempotencyKey: string,
  ): Promise<AssetNodeResponse> {
    return this.requestJson<AssetNodeResponse>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/asset-nodes`,
      { body: request, idempotencyKey },
    );
  }

  async updateAssetNode(
    projectId: string,
    nodeId: string,
    request: UpdateAssetNodeRequest,
  ): Promise<AssetNodeResponse> {
    return this.requestJson<AssetNodeResponse>(
      "PATCH",
      `/projects/${encodeURIComponent(projectId)}/asset-nodes/${encodeURIComponent(nodeId)}`,
      { body: request },
    );
  }

  async deleteAssetNode(
    projectId: string,
    nodeId: string,
  ): Promise<DeleteAssetNodeResponse> {
    return this.requestJson<DeleteAssetNodeResponse>(
      "DELETE",
      `/projects/${encodeURIComponent(projectId)}/asset-nodes/${encodeURIComponent(nodeId)}`,
    );
  }

  async updateConfig(
    projectId: string,
    request: ProjectConfigRequest,
  ): Promise<ProjectConfigResponse> {
    return this.requestJson<ProjectConfigResponse>(
      "PATCH", `/projects/${encodeURIComponent(projectId)}/config`,
      { body: request },
    );
  }

  async putStoryboard(
    projectId: string,
    request: PutStoryboardRequest,
  ): Promise<PutStoryboardResponse> {
    const wireBody = {
      expected_revision: request.expected_revision,
      ...(request.topic !== undefined ? { topic: request.topic } : {}),
      scenes: request.scenes.map(mapStoryboardSceneToRelay),
    };
    const res = await this.requestJson<{ project: RelayProject }>(
      "PUT",
      `/projects/${encodeURIComponent(projectId)}/storyboard`,
      { body: wireBody },
    );
    const mapped = mapRelayProject(res.project, this.originBase);
    const reqRefMap = new Map(
      request.scenes.map((s) => [s.id, s.reference_asset_ids]),
    );
    const scenes = mapped.scenes.map((scene) => {
      const reqRefs = reqRefMap.get(scene.id);
      return !scene.reference_asset_ids?.length && reqRefs?.length
        ? { ...scene, reference_asset_ids: [...reqRefs] }
        : scene;
    });
    const sb = res.project.state?.storyboard;
    const totalDurationSeconds =
      typeof sb?.totalDurationSeconds === "number"
        ? sb.totalDurationSeconds
        : scenes.reduce((sum, s) => sum + s.duration_seconds, 0);

    return {
      project_id: res.project.id,
      storyboard_revision: res.project.state_revision,
      state_revision: res.project.state_revision,
      topic: mapped.topic || request.topic,
      category: nonEmptyStr(sb?.category) ?? request.category,
      total_duration_seconds: totalDurationSeconds,
      dependency_explanation: request.dependency_explanation,
      assets: request.assets,
      scenes,
      updated_at: res.project.updated_at,
    };
  }

  async reviseScene(
    projectId: string,
    sceneId: string,
    request: ReviseSceneRequest,
  ): Promise<ReviseSceneResponse> {
    const wireBody: ReviseSceneRequest = {
      expected_revision: request.expected_revision,
      ...(request.start_prompt !== undefined ? { start_prompt: request.start_prompt } : {}),
      ...(request.end_prompt !== undefined ? { end_prompt: request.end_prompt } : {}),
      ...(request.video_prompt !== undefined ? { video_prompt: request.video_prompt } : {}),
      ...(request.duration_seconds !== undefined ? { duration_seconds: request.duration_seconds } : {}),
      ...(request.continuity_notes !== undefined ? { continuity_notes: request.continuity_notes } : {}),
      ...(request.reference_asset_ids !== undefined ? { reference_asset_ids: request.reference_asset_ids } : {}),
      ...(request.add_reference_asset_ids !== undefined
        ? { add_reference_asset_ids: request.add_reference_asset_ids }
        : {}),
      ...(request.remove_reference_asset_ids !== undefined
        ? { remove_reference_asset_ids: request.remove_reference_asset_ids }
        : {}),
      ...(request.clear_references !== undefined ? { clear_references: request.clear_references } : {}),
    };
    const res = await this.requestJson<{
      project?: RelayProject;
      scene_id?: string;
      changed_fields?: ReviseChangedField[];
      nodes_to_retry?: NodeType[];
      total_duration_seconds?: number;
      state_revision?: number;
      storyboard_revision?: number;
      updated_at?: string;
    }>(
      "PATCH",
      `/projects/${encodeURIComponent(projectId)}/scenes/${encodeURIComponent(sceneId)}`,
      { body: wireBody },
    );

    const mappedProject = res.project
      ? mapRelayProject(res.project, this.originBase)
      : undefined;
    const resolvedSceneId = nonEmptyStr(res.scene_id) ?? sceneId;
    const mappedScene = mappedProject?.scenes.find((s) => s.id === resolvedSceneId);
    if (!mappedProject || !mappedScene) {
      throw new GatewayError(502, {
        code: "invalid_response",
        message: `Gateway PATCH /projects/${projectId}/scenes/${sceneId} response missing project or scene '${resolvedSceneId}'`,
        retryable: false,
      });
    }

    const totalDurationSeconds =
      typeof res.total_duration_seconds === "number" && Number.isFinite(res.total_duration_seconds)
        ? res.total_duration_seconds
        : mappedProject.scenes.reduce((sum, s) => sum + s.duration_seconds, 0);

    return {
      project_id: mappedProject.id,
      scene_id: resolvedSceneId,
      scene: mappedScene,
      storyboard_revision:
        typeof res.storyboard_revision === "number"
          ? res.storyboard_revision
          : mappedProject.storyboard_revision,
      state_revision:
        typeof res.state_revision === "number"
          ? res.state_revision
          : mappedProject.state_revision,
      total_duration_seconds: totalDurationSeconds,
      changed_fields: Array.isArray(res.changed_fields) ? res.changed_fields : [],
      nodes_to_retry: Array.isArray(res.nodes_to_retry) ? res.nodes_to_retry : [],
      updated_at: nonEmptyStr(res.updated_at) ?? mappedProject.updated_at,
    };
  }

  async createJob(
    projectId: string,
    request: CreateJobRequest,
    idempotencyKey: string,
  ): Promise<GatewayJob> {
    if (!idempotencyKey.trim()) {
      throw new Error("createJob requires a non-empty idempotencyKey");
    }
    const wireBody = {
      kind: request.job_type,
      scene_id: request.scene_id,
      node_type: request.node_type,
      ...(request.reference_asset_ids?.length
        ? { reference_asset_ids: request.reference_asset_ids }
        : {}),
      ...(request.aspect_ratio ? { aspect_ratio: request.aspect_ratio } : {}),
      ...(request.duration_seconds !== undefined
        ? { duration_seconds: request.duration_seconds }
        : {}),
      ...(request.job_type === "video" && request.video_mode
        ? { video_mode: request.video_mode }
        : {}),
      ...(request.count !== undefined ? { count: request.count } : {}),
      ...(request.review_candidates ? { review_candidates: true } : {}),
      ...(request.skip_character_references ? { skip_character_references: true } : {}),
      ...(request.top_up ? { top_up: true } : {}),
      ...(request.preferred_agent?.trim()
        ? { preferred_agent: request.preferred_agent.trim() }
        : {}),
      ...(request.exclude_agent_ids?.length
        ? { exclude_agent_ids: request.exclude_agent_ids }
        : {}),
    };
    const accepted = await this.requestJson<{ job_id: string }>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/jobs`,
      { body: wireBody, idempotencyKey },
    );
    const now = new Date().toISOString();
    return {
      id: accepted.job_id,
      project_id: projectId,
      scene_id: request.scene_id,
      job_type: request.job_type,
      node_type: request.node_type,
      status: "queued",
      idempotency_key: idempotencyKey,
      asset_ids: [],
      ...(request.review_candidates
        ? { review_candidates: true, ...(request.count !== undefined ? { worker_count: request.count } : {}) }
        : request.count && request.count > 1
          ? { worker_count: request.count }
          : {}),
      error_code: null,
      error_message: null,
      retryable: false,
      cancel_requested: false,
      assigned_agent: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      completed_at: null,
    };
  }

  async listJobs(projectId: string, query?: ListJobsQuery): Promise<JobListResponse> {
    const res = await this.requestJson<{ jobs: RelayJob[] }>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/jobs`,
    );
    let items = (Array.isArray(res.jobs) ? res.jobs : []).map(mapRelayJob);
    if (query?.scene_id) {
      items = items.filter((j) => j.scene_id === query.scene_id);
    }
    if (query?.status) {
      items = items.filter((j) => j.status === query.status);
    }
    return {
      items,
      next_cursor: null,
      has_more: false,
    };
  }

  async getJob(projectId: string, jobId: string): Promise<GatewayJob> {
    const res = await this.requestJson<{ job: RelayJob }>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}`,
    );
    return mapRelayJob(res.job);
  }

  async selectFrame(projectId: string, jobId: string, assetId: string): Promise<void> {
    await this.requestJson(
      "PUT", `/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/selection`,
      { body: { asset_id: assetId } },
    );
  }

  private async resolveSceneIndex(projectId: string, sceneId: string): Promise<number> {
    const project = await this.getProject(projectId);
    const sceneIndex = project.scenes.findIndex((s) => s.id === sceneId);
    if (sceneIndex < 0) {
      throw new GatewayError(404, {
        code: "scene_not_found",
        message: `Scene '${sceneId}' not found in project '${projectId}'.`,
        retryable: false,
      });
    }
    return sceneIndex;
  }

  async rejectFrame(projectId: string, jobId: string, assetId?: string): Promise<void> {
    const job = await this.getJob(projectId, jobId);
    if (!job.scene_id) {
      throw new GatewayError(400, {
        code: "invalid_job",
        message: `Job '${jobId}' has no scene_id.`,
        retryable: false,
      });
    }
    const sceneIndex = await this.resolveSceneIndex(projectId, job.scene_id);
    const targetKey = `${sceneIndex}:${toServerNodeKey(job.node_type)}`;
    let filePath: string | undefined;
    if (assetId) {
      const candidateMatch = (
        job as unknown as {
          candidates?: Array<{ asset_id?: string; assetId?: string; file_path?: string }>;
        }
      ).candidates?.find(
        (c) => c.asset_id === assetId || c.assetId === assetId,
      );
      if (candidateMatch?.file_path) {
        filePath = candidateMatch.file_path;
      } else {
        const asset = await this.getAsset(projectId, assetId);
        const assetObj = asset as unknown as {
          file_path?: string;
          storage_path?: string;
          filename?: string;
        };
        filePath = assetObj.file_path ?? assetObj.storage_path ?? asset.filename;
      }
    }
    await this.requestJson(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/reject`,
      {
        body: {
          target_key: targetKey,
          ...(filePath ? { file_path: filePath } : {}),
        },
      },
    );
  }

  async retryCinemaManagerNode(
    projectId: string,
    sceneId: string,
    nodeType: string,
    options?: {
      preferredAgent?: string;
      excludeAgentIds?: string[];
    },
  ): Promise<CinemaManagerRetryResponse> {
    const sceneIndex = await this.resolveSceneIndex(projectId, sceneId);
    const targetKey = `${sceneIndex}:${toServerNodeKey(nodeType)}`;
    const body: Record<string, unknown> = {
      target_key: targetKey,
      ...(options?.preferredAgent ? { preferred_agent: options.preferredAgent } : {}),
      ...(options?.excludeAgentIds?.length ? { exclude_agent_ids: options.excludeAgentIds } : {}),
    };
    return await this.requestJson<CinemaManagerRetryResponse>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/retry`,
      { body },
    );
  }

  async cancelJob(projectId: string, jobId: string): Promise<GatewayJob> {
    const res = await this.requestJson<{ job: RelayJob }>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
    );
    return mapRelayJob(res.job);
  }

  async listAssets(
    projectId: string,
    query?: ListAssetsQuery,
  ): Promise<AssetListResponse> {
    const res = await this.requestJson<{ items: RelayAsset[] }>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/assets`,
    );
    let items = (Array.isArray(res.items) ? res.items : []).map((a) =>
      mapRelayAsset(a, projectId),
    );
    if (query?.scene_id) {
      items = items.filter((a) => a.scene_id === query.scene_id);
    }
    if (query?.kind) {
      items = items.filter((a) => a.kind === query.kind);
    }
    return {
      items,
      next_cursor: null,
      has_more: false,
    };
  }

  async uploadAsset(
    projectId: string,
    request: UploadAssetRequest,
    idempotencyKey?: string,
  ): Promise<GatewayAsset> {
    const key = idempotencyKey?.trim() || createIdempotencyKey("asset");
    const bytes = Buffer.from(request.content_base64, "base64");
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(request.filename),
      "X-Asset-Kind":
        request.is_export || request.kind === "export" ? "export" : "reference",
    };
    if (request.content_type) {
      headers["X-Mime-Type"] = request.content_type;
    }
    if (request.scene_id) {
      headers["X-Scene-Id"] = request.scene_id;
    }
    if (request.target_key) {
      headers["X-Target-Key"] = request.target_key;
    }
    if (request.expected_revision !== undefined) {
      headers["X-Expected-Revision"] = String(request.expected_revision);
    }

    const response = await this.executeFetch(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/assets`,
      {
        rawBody: bytes,
        headers,
        idempotencyKey: key,
        accept: "application/json",
      },
    );
    const raw = await parseJsonResponse<RelayAsset>(
      response,
      "POST",
      `/projects/${encodeURIComponent(projectId)}/assets`,
    );
    return mapRelayAsset(raw, projectId);
  }

  async getAsset(projectId: string, assetId: string): Promise<GatewayAsset> {
    const list = await this.listAssets(projectId);
    const found = list.items.find((a) => a.id === assetId);
    if (!found) {
      throw new GatewayError(404, {
        code: "asset_not_found",
        message: `Asset '${assetId}' not found in project '${projectId}'`,
        retryable: false,
      });
    }
    return found;
  }

  async downloadAssetContent(
    projectId: string,
    assetId: string,
  ): Promise<DownloadedAssetContent> {
    const route = `/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}`;
    const response = await this.executeFetch("GET", route, { accept: "*/*" });

    let buf: Buffer;
    try {
      buf = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new GatewayError(
        0,
        {
          code: "network_error",
          message: `Gateway download GET ${route} interrupted: ${msg}`,
          retryable: true,
        },
        err,
      );
    }

    const contentType =
      response.headers.get("content-type") ?? "application/octet-stream";
    const etagMatch = /^(?:W\/)?"?([0-9a-f]{64})"?$/i.exec(
      response.headers.get("etag") ?? "",
    );
    const sha256 =
      response.headers.get("x-asset-sha256") ?? etagMatch?.[1] ?? undefined;
    const disposition = response.headers.get("content-disposition") ?? "";

    return {
      data: buf,
      contentType,
      sha256,
      filename: parseDispositionFilename(disposition),
    };
  }

  async listGroups(projectId: string): Promise<GroupListResponse> {
    const res = await this.requestJson<{ items: RelayGroup[] }>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/groups`,
    );
    return {
      items: (Array.isArray(res.items) ? res.items : []).map((g) =>
        mapRelayGroup(g, projectId),
      ),
    };
  }

  async createGroup(
    projectId: string,
    request: CreateGroupRequest,
    idempotencyKey?: string,
  ): Promise<GatewayGroup> {
    const key = idempotencyKey?.trim() || createIdempotencyKey("grp");
    const wireBody = {
      name: request.name,
      rules: request.system_prompt ?? null,
      members: request.members
        .filter((m) => m.kind !== "owner")
        .map((m) => ({ muse_recipient: m.id, name: m.name })),
    };
    const raw = await this.requestJson<RelayGroup>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/groups`,
      { body: wireBody, idempotencyKey: key },
    );
    return mapRelayGroup(raw, projectId);
  }

  async getGroup(projectId: string, groupId: string): Promise<GatewayGroup> {
    const raw = await this.requestJson<RelayGroup>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}`,
    );
    return mapRelayGroup(raw, projectId);
  }

  async updateGroup(
    projectId: string,
    groupId: string,
    request: UpdateGroupRequest,
  ): Promise<GatewayGroup> {
    const wireBody = {
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.system_prompt !== undefined
        ? { rules: request.system_prompt }
        : {}),
      ...(request.members !== undefined
        ? {
            members: request.members
              .filter((m) => m.kind !== "owner")
              .map((m) => ({ muse_recipient: m.id, name: m.name })),
          }
        : {}),
    };
    const raw = await this.requestJson<RelayGroup>(
      "PATCH",
      `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}`,
      { body: wireBody },
    );
    return mapRelayGroup(raw, projectId);
  }

  async listGroupMessages(
    projectId: string,
    groupId: string,
    query?: ListGroupMessagesQuery,
  ): Promise<GroupMessagesPage> {
    const qs = buildQuery({
      limit: query?.limit,
      before: query?.before,
      before_id: query?.before_id,
    });
    const raw = await this.requestJson<RelayMessagePage>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}/messages${qs}`,
    );
    return {
      items: (Array.isArray(raw.items) ? raw.items : []).map((m) =>
        mapRelayMessage(m, projectId, groupId),
      ),
      next_cursor: raw.next_cursor ?? null,
      has_more: Boolean(raw.has_more),
    };
  }

  async postGroupMessage(
    projectId: string,
    groupId: string,
    request: PostGroupMessageRequest,
    idempotencyKey?: string,
  ): Promise<PostGroupMessageResponse> {
    const key = idempotencyKey?.trim() || createIdempotencyKey("msg");
    const wireBody = {
      text: request.content,
      ...(request.reference_asset_ids?.length
        ? { reference_asset_ids: request.reference_asset_ids }
        : {}),
    };
    const raw = await this.requestJson<RelayMessageAccepted>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}/messages`,
      { body: wireBody, idempotencyKey: key },
    );
    const messageIds = Array.isArray(raw.message_ids) ? raw.message_ids : [];
    const message: GroupMessage = {
      id: messageIds[0] ?? "",
      group_id: raw.group_id || groupId,
      project_id: projectId,
      sender_kind: "agent",
      sender_name: raw.sender_name ?? this.agentName ?? "Desk",
      content: request.content,
      mentions: [],
      dispatched_to: [],
      reference_asset_ids: [...(request.reference_asset_ids ?? [])],
      created_at: new Date().toISOString(),
    };
    return {
      group_id: raw.group_id || groupId,
      message_ids: messageIds,
      status: raw.status,
      ...(raw.expires_at ? { expires_at: raw.expires_at } : {}),
      message,
      woken_agents: [],
      replies: [],
    };
  }

  private async requestJson<T>(
    method: string,
    route: string,
    options?: { body?: unknown; idempotencyKey?: string; timeoutMs?: number },
  ): Promise<T> {
    const response = await this.executeFetch(method, route, {
      body: options?.body,
      idempotencyKey: options?.idempotencyKey,
      timeoutMs: options?.timeoutMs,
      accept: "application/json",
    });
    return parseJsonResponse<T>(response, method, route);
  }

  private async executeFetch(
    method: string,
    route: string,
    options: {
      body?: unknown;
      rawBody?: Uint8Array | Buffer;
      headers?: Record<string, string>;
      idempotencyKey?: string;
      accept: string;
      timeoutMs?: number;
    },
  ): Promise<Response> {
    const url = `${this.apiBase}${route}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: options.accept,
      ...(options.headers ?? {}),
    };
    if (route.startsWith("/projects/")) {
      if (this.productionSessionId) headers["X-Desk-Session"] = this.productionSessionId;
      if (this.ownerMessageId) headers["X-Desk-Owner-Message"] = this.ownerMessageId;
    }
    if ((method === "POST" && (route === "/projects" || route.endsWith("/production/start"))) ||
        (method === "PATCH" && /^\/projects\/[^/]+$/.test(route))) {
      if (this.agentName) headers["X-Desk-Agent"] = this.agentName;
      if (this.agentModel) headers["X-Desk-Model"] = this.agentModel;
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    let requestBody: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      if (!headers["Content-Type"]) {
        headers["Content-Type"] = "application/octet-stream";
      }
      requestBody = new Uint8Array(options.rawBody);
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new GatewayError(
        0,
        {
          code: "network_error",
          message: `Gateway request ${method} ${route} failed: ${msg}`,
          retryable: true,
        },
        err,
      );
    }

    if (!response.ok) {
      throw await parseGatewayErrorResponse(response, method, route);
    }
    return response;
  }
}

async function parseJsonResponse<T>(
  response: Response,
  method: string,
  route: string,
): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (err) {
    const isSyntax = err instanceof SyntaxError;
    const msg = err instanceof Error ? err.message : String(err);
    throw new GatewayError(
      isSyntax ? response.status : 0,
      {
        code: isSyntax ? "invalid_json_response" : "network_error",
        message: `Gateway ${method} ${route} failed reading JSON response: ${msg}`,
        retryable: !isSyntax,
      },
      err,
    );
  }
}

async function parseGatewayErrorResponse(
  response: Response,
  method: string,
  route: string,
): Promise<GatewayError> {
  const retryableDefault = RETRYABLE_HTTP_STATUS.has(response.status);
  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    rawText = "";
  }

  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as Partial<GatewayErrorBody> & {
        error?: unknown;
      };
      const nestedError =
        parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
          ? (parsed.error as Partial<GatewayErrorBody>)
          : undefined;
      const code =
        typeof parsed.code === "string" && parsed.code
          ? parsed.code
          : typeof nestedError?.code === "string" && nestedError.code
            ? nestedError.code
            : typeof parsed.error === "string" && parsed.error
              ? parsed.error
              : undefined;
      if (code) {
        const rawMessage =
          typeof parsed.message === "string" && parsed.message
            ? parsed.message
            : typeof nestedError?.message === "string" && nestedError.message
              ? nestedError.message
              : undefined;
        const message =
          rawMessage ??
          `Gateway ${method} ${route} failed with '${code}' (HTTP ${response.status})`;
        const retryable =
          typeof parsed.retryable === "boolean"
            ? parsed.retryable
            : typeof nestedError?.retryable === "boolean"
              ? nestedError.retryable
              : retryableDefault;
        const requestId =
          typeof parsed.request_id === "string"
            ? parsed.request_id
            : typeof nestedError?.request_id === "string"
              ? nestedError.request_id
              : undefined;
        const rawDetails = parsed.details ?? nestedError?.details;
        return new GatewayError(response.status, {
          code,
          message,
          retryable,
          request_id: requestId,
          details: rawDetails ? redactObject(rawDetails) : undefined,
        });
      }
    } catch {
      // Fall through to plain-text error mapping
    }
  }

  return new GatewayError(response.status, {
    code: `http_${response.status}`,
    message:
      rawText.slice(0, 400) ||
      `Gateway ${method} ${route} returned HTTP ${response.status}`,
    retryable: retryableDefault,
  });
}

function mapRelayProject(project: RelayProject, originBase: string): GatewayProject {
  const state = project.state ?? {};
  const sbScenes = Array.isArray(state.storyboard?.scenes)
    ? state.storyboard.scenes
    : null;
  const rawStateScenes: RelayScene[] = Array.isArray(state.scenes)
    ? state.scenes.map((item) => {
        if (!item || typeof item !== "object") return {} as RelayScene;
        const record = item as RelayScene & { plan?: RelayScene };
        const base: RelayScene =
          record.plan && typeof record.plan === "object"
            ? { ...record.plan }
            : { ...record };
        if (record.startFrame !== undefined) {
          base.startFrame = base.startFrame
            ? { ...base.startFrame, ...record.startFrame }
            : record.startFrame;
        }
        if (record.endFrame !== undefined) {
          base.endFrame = base.endFrame
            ? { ...base.endFrame, ...record.endFrame }
            : record.endFrame;
        }
        if (record.video !== undefined) {
          base.video = base.video
            ? { ...base.video, ...record.video }
            : record.video;
        }
        return base;
      })
    : [];
  const stateById = new Map(
    rawStateScenes
      .filter((s) => typeof s.id === "string" && s.id.trim().length > 0)
      .map((s) => [s.id as string, s]),
  );
  const relayScenes =
    sbScenes && sbScenes.length > 0
      ? sbScenes.map((sbScene, idx) => {
          const stateScene =
            (typeof sbScene.id === "string" ? stateById.get(sbScene.id) : undefined) ??
            rawStateScenes[idx];
          if (!stateScene) return sbScene;
          const startPrompt =
            nonEmptyStr(stateScene.startFrame?.prompt) ??
            nonEmptyStr(sbScene.startFrame?.prompt) ??
            nonEmptyStr(stateScene.startPrompt) ??
            nonEmptyStr(sbScene.startPrompt);
          const endPrompt =
            nonEmptyStr(stateScene.endFrame?.prompt) ??
            nonEmptyStr(sbScene.endFrame?.prompt) ??
            nonEmptyStr(stateScene.endPrompt) ??
            nonEmptyStr(sbScene.endPrompt);
          const videoPrompt =
            nonEmptyStr(stateScene.video?.customVideoPrompt) ??
            nonEmptyStr(sbScene.video?.customVideoPrompt) ??
            nonEmptyStr(stateScene.videoPrompt) ??
            nonEmptyStr(sbScene.videoPrompt);
          return {
            ...sbScene,
            ...(startPrompt !== undefined ? { startPrompt } : {}),
            ...(endPrompt !== undefined ? { endPrompt } : {}),
            ...(videoPrompt !== undefined ? { videoPrompt } : {}),
            ...(stateScene.startFrame !== undefined
              ? { startFrame: { ...sbScene.startFrame, ...stateScene.startFrame } }
              : {}),
            ...(stateScene.endFrame !== undefined
              ? { endFrame: { ...sbScene.endFrame, ...stateScene.endFrame } }
              : {}),
            ...(stateScene.video !== undefined
              ? { video: { ...sbScene.video, ...stateScene.video } }
              : {}),
          };
        })
      : rawStateScenes;
  const scenes = relayScenes.map(mapRelaySceneToStoryboardScene);
  const topic =
    nonEmptyStr(state.storyboard?.topic) ??
    nonEmptyStr(state.topic) ??
    nonEmptyStr(state.topicInput) ??
    nonEmptyStr(project.description) ??
    project.name;
  const aspectRatio =
    nonEmptyStr(state.aspectRatio) ??
    nonEmptyStr(state.aspect_ratio) ??
    nonEmptyStr(project.production_config?.aspect_ratio) ??
    nonEmptyStr(project.config?.aspect_ratio) ??
    "9:16";
  const imageCount = readPositiveInt(
    state.genCountPerNode,
    state.image_count,
    state.imageCount,
    project.production_config?.image_count,
    project.config?.image_count,
  );
  const videoCount = readPositiveInt(
    state.videoGenCountPerNode,
    state.video_count,
    state.videoCount,
    project.production_config?.video_count,
    project.config?.video_count,
  );
  const videoDuration = readPositiveInt(
    state.defaultVideoDuration,
    state.videoDuration,
    state.video_duration,
    project.production_config?.video_duration,
    project.config?.video_duration,
  );
  const explicitAspectRatio =
    nonEmptyStr(state.aspectRatio) ??
    nonEmptyStr(state.aspect_ratio) ??
    nonEmptyStr(project.production_config?.aspect_ratio) ??
    nonEmptyStr(project.config?.aspect_ratio);
  const hasStateObj = project.state !== undefined && project.state !== null;
  const rawQualityTier = hasStateObj
    ? state.deskQualityTier
    : (project.production_config?.quality_tier ?? project.config?.quality_tier);
  const rawQaMode = hasStateObj
    ? state.deskQaMode
    : (project.production_config?.qa_mode ?? project.config?.qa_mode);
  const qualityTier = normalizeQualityTier(rawQualityTier);
  const qaMode =
    normalizeQaMode(rawQaMode) ??
    (qualityTier ? defaultQaModeForTier(qualityTier) : undefined);
  const qualityRequirements = parseQualityRequirements(
    project.production_config?.quality_requirements ?? project.config?.quality_requirements,
  );
  const hasProductionConfig =
    imageCount !== undefined ||
    videoCount !== undefined ||
    videoDuration !== undefined ||
    explicitAspectRatio !== undefined ||
    qualityTier !== undefined ||
    qaMode !== undefined ||
    qualityRequirements !== undefined;

  return {
    id: project.id,
    name: project.name,
    description: project.description ?? "",
    topic,
    aspect_ratio: aspectRatio,
    ...(hasProductionConfig
      ? {
          production_config: {
            ...(explicitAspectRatio ? { aspect_ratio: explicitAspectRatio } : {}),
            ...(imageCount !== undefined ? { image_count: imageCount } : {}),
            ...(videoCount !== undefined ? { video_count: videoCount } : {}),
            ...(videoDuration !== undefined ? { video_duration: videoDuration } : {}),
            ...(qualityTier !== undefined ? { quality_tier: qualityTier } : {}),
            ...(qaMode !== undefined ? { qa_mode: qaMode } : {}),
            ...(qualityRequirements !== undefined ? { quality_requirements: qualityRequirements } : {}),
          },
        }
      : {}),
    orchestrator: project.orchestrator,
    ...(project.manager ? { manager: {
      enabled: Boolean(project.manager.enabled),
      status: project.manager.status,
      ...(project.manager.last_error ? { last_error: project.manager.last_error } : {}),
    } } : {}),
    ...(project.desk_operator !== undefined ? { desk_operator: project.desk_operator } : {}),
    ...(project.tool_id === "ingredients"
      ? { studio_type: "ingredients" as const }
      : project.tool_id === "cinemaflow"
        ? { studio_type: "start_end_frames" as const }
        : {}),
    status: project.status === "done" ? "done" : "active",
    state_revision: project.state_revision,
    storyboard_revision: scenes.length > 0 ? project.state_revision : 0,
    web_url: `${originBase}/studio/projects/${encodeURIComponent(project.id)}`,
    group_id: null,
    ...(project.openai_agent_id
      ? { openai_agent_id: project.openai_agent_id }
      : {}),
    ...(Array.isArray(project.muse_recipients)
      ? { muse_recipients: project.muse_recipients }
      : {}),
    scenes,
    created_at: project.created_at,
    updated_at: project.updated_at,
  };
}

function mapRelaySceneToStoryboardScene(
  scene: RelayScene,
  index: number,
): StoryboardScene {
  const role: SceneRole =
    typeof scene.role === "string" && VALID_SCENE_ROLES.has(scene.role as SceneRole)
      ? (scene.role as SceneRole)
      : index === 0
        ? "hook"
        : "body";

  return {
    id: nonEmptyStr(scene.id) ?? `scene-${index + 1}`,
    name: nonEmptyStr(scene.nameVi) ?? nonEmptyStr(scene.name) ?? `Scene ${index + 1}`,
    role,
    duration_seconds:
      typeof scene.durationSeconds === "number" && Number.isFinite(scene.durationSeconds)
        ? scene.durationSeconds
        : 8,
    ...(nonEmptyStr(scene.editorialTrimNotes)
      ? { editorial_trim_notes: scene.editorialTrimNotes }
      : {}),
    start_prompt:
      nonEmptyStr(scene.startFrame?.prompt) ??
      (typeof scene.startPrompt === "string" ? scene.startPrompt : ""),
    end_prompt:
      nonEmptyStr(scene.endFrame?.prompt) ??
      (typeof scene.endPrompt === "string" ? scene.endPrompt : ""),
    video_prompt:
      nonEmptyStr(scene.video?.customVideoPrompt) ??
      (typeof scene.videoPrompt === "string" ? scene.videoPrompt : ""),
    ...(nonEmptyStr(scene.scaleAnchorDesc)
      ? { scale_anchor_desc: scene.scaleAnchorDesc }
      : {}),
    ...(nonEmptyStr(scene.stateChange)
      ? { state_change: scene.stateChange }
      : {}),
    ...(scene.requiresExternalFirstLastFrame === true
      ? { requires_external_first_last_frame: true }
      : {}),
    ...(nonEmptyStr(scene.externalServiceNote)
      ? { external_service_note: scene.externalServiceNote }
      : {}),
    ...(Array.isArray(scene.referenceAssetIds)
      ? { reference_asset_ids: scene.referenceAssetIds }
      : {}),
    ...(scene.startFrame && typeof scene.startFrame === "object"
      ? {
          start_frame: {
            asset_id:
              typeof scene.startFrame.selected?.asset_id === "string"
                ? scene.startFrame.selected.asset_id
                : null,
            file_path:
              typeof scene.startFrame.selected?.file_path === "string"
                ? scene.startFrame.selected.file_path
                : null,
            ...(typeof scene.startFrame.selectedJobId === "string"
              ? { selected_job_id: scene.startFrame.selectedJobId }
              : {}),
            ...(Array.isArray(scene.startFrame.selectedRoundJobIds)
              ? { selected_round_job_ids: scene.startFrame.selectedRoundJobIds.filter((v): v is string => typeof v === "string") }
              : {}),
          },
        }
      : {}),
    ...(scene.endFrame && typeof scene.endFrame === "object"
      ? {
          end_frame: {
            asset_id:
              typeof scene.endFrame.selected?.asset_id === "string"
                ? scene.endFrame.selected.asset_id
                : null,
            file_path:
              typeof scene.endFrame.selected?.file_path === "string"
                ? scene.endFrame.selected.file_path
                : null,
            ...(typeof scene.endFrame.selectedJobId === "string"
              ? { selected_job_id: scene.endFrame.selectedJobId }
              : {}),
            ...(Array.isArray(scene.endFrame.selectedRoundJobIds)
              ? { selected_round_job_ids: scene.endFrame.selectedRoundJobIds.filter((v): v is string => typeof v === "string") }
              : {}),
          },
        }
      : {}),
    ...(scene.video && typeof scene.video === "object"
      ? {
          video: {
            asset_id:
              typeof scene.video.asset_id === "string"
                ? scene.video.asset_id
                : null,
            file_path:
              typeof scene.video.file_path === "string"
                ? scene.video.file_path
                : null,
            ...(typeof scene.video.selectedJobId === "string"
              ? { selected_job_id: scene.video.selectedJobId }
              : {}),
            ...(Array.isArray(scene.video.selectedRoundJobIds)
              ? { selected_round_job_ids: scene.video.selectedRoundJobIds.filter((v): v is string => typeof v === "string") }
              : {}),
          },
        }
      : {}),
  };
}

function mapStoryboardSceneToRelay(scene: StoryboardScene): RelayScene {
  return {
    id: scene.id,
    nameVi: scene.name,
    role: scene.role,
    durationSeconds: scene.duration_seconds,
    editorialTrimNotes: scene.editorial_trim_notes ?? "",
    startPrompt: scene.start_prompt,
    endPrompt: scene.end_prompt,
    videoPrompt: scene.video_prompt,
    scaleAnchorDesc: scene.scale_anchor_desc ?? "",
    stateChange: scene.state_change ?? "",
    ...(scene.requires_external_first_last_frame === true
      ? { requiresExternalFirstLastFrame: true }
      : {}),
    ...(scene.external_service_note ? { externalServiceNote: scene.external_service_note } : {}),
    ...(Array.isArray(scene.reference_asset_ids)
      ? { referenceAssetIds: scene.reference_asset_ids }
      : {}),
    ...(scene.start_asset_id !== undefined ? { start_asset_id: scene.start_asset_id } : {}),
    ...(scene.end_asset_id !== undefined ? { end_asset_id: scene.end_asset_id } : {}),
  };
}

const VALID_SUBTASK_STATUSES = new Set<SubTaskStatus>([
  "queued",
  "running",
  "succeeded",
  "failed",
  "timeout",
  "reassigned",
]);

function normalizeSubTaskStatus(value: unknown): SubTaskStatus {
  if (typeof value === "string" && VALID_SUBTASK_STATUSES.has(value as SubTaskStatus)) {
    return value as SubTaskStatus;
  }
  return "queued";
}

function normalizeNonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSubTasks(
  raw: RelayJob["subTasks"],
  fallbackUpdatedAt: string,
): GatewaySubTask[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is NonNullable<typeof item> => Boolean(item) && typeof item === "object")
    .map((item, idx) => ({
      index: typeof item.index === "number" && Number.isFinite(item.index) ? item.index : idx,
      taskId: typeof item.taskId === "string" ? item.taskId : String(item.taskId ?? ""),
      agentId: normalizeNonEmptyStringOrNull(item.agentId),
      agentName: normalizeNonEmptyStringOrNull(item.agentName),
      status: normalizeSubTaskStatus(item.status),
      updatedAt:
        typeof item.updatedAt === "string" && item.updatedAt.trim().length > 0
          ? item.updatedAt
          : fallbackUpdatedAt,
      errorCode: normalizeNonEmptyStringOrNull(item.errorCode),
      errorMessage: normalizeNonEmptyStringOrNull(item.errorMessage),
    }));
}

function normalizeAgentDistribution(
  raw: RelayJob["agentDistribution"],
): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const dist: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "number" && Number.isFinite(val)) {
      dist[key] = val;
    }
  }
  return dist;
}

function mapRelayJob(job: RelayJob): GatewayJob {
  const isTerminal =
    job.status === "succeeded" ||
    job.status === "failed" ||
    job.status === "cancelled";
  const subTasks = normalizeSubTasks(job.subTasks, job.updated_at);
  const agentDistribution = normalizeAgentDistribution(job.agentDistribution);
  const qualityTier = normalizeQualityTier(job.quality_tier);
  const qaMode = normalizeQaMode(job.qa_mode);
  const distinctWorkerCount = readNonNegativeInt(job.distinct_worker_count);
  const requiredMinWorkers = readPositiveInt(job.required_min_workers);
  const qualityThresholdMet =
    typeof job.quality_threshold_met === "boolean" ? job.quality_threshold_met : undefined;
  const qualityWarning = nonEmptyStr(job.quality_warning);
  return {
    id: job.id,
    project_id: job.project_id,
    scene_id: job.scene_id ?? "",
    job_type: job.kind,
    node_type: job.node_type,
    status: job.status,
    ...(job.phase ? { phase: job.phase } : {}),
    idempotency_key: "",
    asset_ids: Array.isArray(job.result_asset_ids) ? job.result_asset_ids : [],
    ...(Array.isArray(job.candidates) ? { candidates: job.candidates } : {}),
    ...(job.review_candidates
      ? { review_candidates: true, worker_count: job.worker_count }
      : job.worker_count !== undefined
        ? { worker_count: job.worker_count }
        : {}),
    ...(job.top_up ? { top_up: true } : {}),
    ...(qualityTier !== undefined ? { quality_tier: qualityTier } : {}),
    ...(qaMode !== undefined ? { qa_mode: qaMode } : {}),
    ...(distinctWorkerCount !== undefined ? { distinct_worker_count: distinctWorkerCount } : {}),
    ...(requiredMinWorkers !== undefined ? { required_min_workers: requiredMinWorkers } : {}),
    ...(qualityThresholdMet !== undefined ? { quality_threshold_met: qualityThresholdMet } : {}),
    ...(qualityWarning !== undefined ? { quality_warning: qualityWarning } : {}),
    error_code: job.error?.code ?? null,
    error_message: job.error?.message ?? job.error?.code ?? null,
    retryable: Boolean(job.error?.retryable),
    cancel_requested: Boolean(job.cancellation_requested),
    assigned_agent: normalizeAssignedAgent(job.assigned_agent),
    ...(subTasks !== undefined ? { subTasks } : {}),
    ...(agentDistribution !== undefined ? { agentDistribution } : {}),
    created_at: job.created_at,
    updated_at: job.updated_at,
    started_at: null,
    completed_at: isTerminal ? job.updated_at : null,
  };
}

function toServerNodeKey(nodeType: string): string {
  if (nodeType === "start") return "startFrame";
  if (nodeType === "end") return "endFrame";
  return nodeType;
}

function mapRelayAsset(asset: RelayAsset, projectId: string): GatewayAsset {
  const kind: AssetKind =
    asset.kind === "export"
      ? "export"
      : asset.kind === "reference"
        ? "reference"
        : asset.mime_type.startsWith("video/")
          ? "video"
          : "image";
  return {
    id: asset.id,
    project_id: projectId,
    scene_id: asset.scene_id ?? null,
    job_id: null,
    kind,
    filename: asset.filename,
    ...(asset.file_path !== undefined ? { file_path: asset.file_path } : {}),
    ...(asset.storage_path !== undefined ? { storage_path: asset.storage_path } : {}),
    content_type: asset.mime_type,
    size_bytes: asset.size_bytes,
    sha256: asset.sha256 ?? "",
    is_export: asset.kind === "export",
    content_url: `/api/desk/v1/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(asset.id)}`,
    created_at: asset.created_at,
    ...(asset.target_key !== undefined ? { target_key: asset.target_key } : {}),
    ...(asset.state_revision !== undefined ? { state_revision: asset.state_revision } : {}),
  };
}

function mapRelayGroup(group: RelayGroup, projectId: string): GatewayGroup {
  return {
    id: group.id,
    project_id: projectId,
    name: group.name,
    system_prompt: group.rules ?? "",
    members: (Array.isArray(group.members) ? group.members : []).map((m) => ({
      id: m.muse_recipient,
      name: m.name,
      kind: "agent" as const,
    })),
    created_at: group.created_at,
    updated_at: group.created_at,
  };
}

function mapRelayMessage(
  msg: RelayMessage,
  projectId: string,
  groupId: string,
): GroupMessage {
  return {
    id: msg.id,
    group_id: groupId,
    project_id: projectId,
    sender_kind: msg.from_kind === "owner" ? "owner" : "agent",
    sender_name: msg.from_name,
    content: msg.text,
    mentions: [],
    dispatched_to: [],
    reference_asset_ids: [],
    created_at: msg.created_at,
  };
}

function parseDispositionFilename(disposition: string): string | undefined {
  const starMatch = /filename\*=(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(disposition);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].replace(/^"|"$/g, ""));
    } catch {
      // Fall through to plain filename match
    }
  }
  const plainMatch = /filename="([^"]+)"|filename=([^;\s]+)/i.exec(disposition);
  return (plainMatch?.[1] ?? plainMatch?.[2])?.trim() || undefined;
}

function deriveOriginBase(apiBase: string): string {
  try {
    return new URL(apiBase).origin;
  } catch {
    return apiBase.replace(/\/api\/desk\/v1$/, "");
  }
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function readPositiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      return Math.round(value);
    }
  }
  return undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function normalizeQualityTier(raw: unknown): QualityTier | undefined {
  return raw === "fast" || raw === "balanced" || raw === "strict" ? raw : undefined;
}

function normalizeQaMode(raw: unknown): QaMode | undefined {
  return raw === "none" || raw === "careful" || raw === "strict" ? raw : undefined;
}

function defaultQaModeForTier(tier: QualityTier): QaMode {
  if (tier === "strict") return "strict";
  if (tier === "balanced") return "careful";
  return "none";
}

function parseQualityRequirements(raw: unknown): QualityRequirements | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const capableImage = readNonNegativeInt(r.capable_image_count);
  const liveImage = readNonNegativeInt(r.live_image_count);
  const capableVideo = readNonNegativeInt(r.capable_video_count);
  const liveVideo = readNonNegativeInt(r.live_video_count);
  const imageMinWorkers = readPositiveInt(r.image_min_workers);
  const videoMinWorkers = readPositiveInt(r.video_min_workers);
  if (
    capableImage === undefined ||
    liveImage === undefined ||
    capableVideo === undefined ||
    liveVideo === undefined ||
    imageMinWorkers === undefined ||
    videoMinWorkers === undefined ||
    typeof r.image_threshold_reachable !== "boolean" ||
    typeof r.video_threshold_reachable !== "boolean"
  ) {
    return undefined;
  }
  return {
    capable_image_count: capableImage,
    live_image_count: liveImage,
    capable_video_count: capableVideo,
    live_video_count: liveVideo,
    image_min_workers: imageMinWorkers,
    video_min_workers: videoMinWorkers,
    image_threshold_reachable: r.image_threshold_reachable,
    video_threshold_reachable: r.video_threshold_reachable,
  };
}

function parseQualityPresets(raw: unknown): QualityPresets | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.question_vi !== "string" || !Array.isArray(r.tiers)) return undefined;
  const ws = r.worker_summary;
  if (!ws || typeof ws !== "object" || Array.isArray(ws)) return undefined;
  const wsObj = ws as Record<string, unknown>;
  const capableImage = readNonNegativeInt(wsObj.capable_image_count);
  const liveImage = readNonNegativeInt(wsObj.live_image_count);
  const capableVideo = readNonNegativeInt(wsObj.capable_video_count);
  const liveVideo = readNonNegativeInt(wsObj.live_video_count);
  if (
    capableImage === undefined ||
    liveImage === undefined ||
    capableVideo === undefined ||
    liveVideo === undefined
  ) {
    return undefined;
  }

  const tiers: QualityPresetTier[] = [];
  for (const item of r.tiers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const tier = normalizeQualityTier(t.tier);
    const qaMode = normalizeQaMode(t.qa_mode);
    const imageCount = readPositiveInt(t.image_count);
    const videoCount = readPositiveInt(t.video_count);
    const imageMinWorkers = readPositiveInt(t.image_min_workers);
    const videoMinWorkers = readPositiveInt(t.video_min_workers);
    if (
      !tier ||
      !qaMode ||
      typeof t.label_vi !== "string" ||
      imageCount === undefined ||
      videoCount === undefined ||
      typeof t.review_candidates !== "boolean" ||
      imageMinWorkers === undefined ||
      videoMinWorkers === undefined ||
      typeof t.image_threshold_reachable !== "boolean" ||
      typeof t.video_threshold_reachable !== "boolean"
    ) {
      continue;
    }
    const minQaScore = readPositiveInt(t.min_qa_pass_score);
    tiers.push({
      tier,
      label_vi: t.label_vi,
      image_count: imageCount,
      video_count: videoCount,
      qa_mode: qaMode,
      review_candidates: t.review_candidates,
      ...(minQaScore !== undefined ? { min_qa_pass_score: minQaScore } : {}),
      image_min_workers: imageMinWorkers,
      video_min_workers: videoMinWorkers,
      image_threshold_reachable: t.image_threshold_reachable,
      video_threshold_reachable: t.video_threshold_reachable,
    });
  }
  if (tiers.length === 0) return undefined;

  return {
    question_vi: r.question_vi,
    worker_summary: {
      capable_image_count: capableImage,
      live_image_count: liveImage,
      capable_video_count: capableVideo,
      live_video_count: liveVideo,
    },
    tiers,
  };
}

function buildQuery(
  params: Record<string, string | number | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : "";
}
