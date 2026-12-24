import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile, atomicWriteJson } from "../fsAtomic.js";
import { computePayloadFingerprint } from "../manifest.js";
import type {
  AssetListResponse,
  AssetNodeResponse,
  CreateAssetNodeRequest,
  CreateGroupRequest,
  CreateJobRequest,
  CreateProjectRequest,
  DeleteAssetNodeResponse,
  DeskAssetNode,
  GatewayAsset,
  GatewayCapabilities,
  GatewayGroup,
  GatewayJob,
  GatewayProject,
  GatewayProjectSummary,
  GroupListResponse,
  GroupMember,
  GroupMessage,
  GroupMessagesPage,
  JobListResponse,
  ListAssetNodesResponse,
  NodeType,
  PostGroupMessageRequest,
  PostGroupMessageResponse,
  ProjectConfigRequest,
  ProjectConfigResponse,
  PutStoryboardRequest,
  PutStoryboardResponse,
  QaMode,
  QualityPresets,
  QualityRequirements,
  QualityTier,
  ReviseChangedField,
  ReviseSceneRequest,
  ReviseSceneResponse,
  StoryboardAssetRef,
  StoryboardScene,
  UpdateAssetNodeRequest,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UploadAssetRequest,
} from "../types.js";
import {
  pickMockSceneColor,
  synthesizeMockMp4,
  synthesizeMockPng,
} from "./mockMedia.js";
import {
  type DeskGatewayClient,
  type DownloadedAssetContent,
  GatewayError,
  type ListAssetsQuery,
  type ListGroupMessagesQuery,
  type ListJobsQuery,
} from "./types.js";

export interface MockFailureRule {
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  /** Number of jobs for this target to fail before succeeding; defaults to 1. */
  remainingFailures?: number;
}

export interface MockAgent {
  id: string;
  name: string;
  capabilities: Array<"chat" | "image" | "video">;
  live: boolean;
  freeQuota?: number;
  email?: string;
  extraTokens?: number;
  recentSpeedMs?: number;
  qaScore?: number;
  cooldownUntil?: string | null;
  consecutiveFailures?: number;
}

export interface MockAdapterOptions {
  statePath: string;
  /** Number of `getJob` polls before a queued job reaches terminal state (default: 2). */
  pollsToComplete?: number;
  /** Whether to synthesize real PNG/MP4 via ffmpeg (default: true). */
  useFfmpeg?: boolean;
  /** Optional initial agent roster for dispatch/failover testing. */
  agents?: MockAgent[];
}

interface StoredIdempotencyEntry {
  scope: string;
  key: string;
  payloadHash: string;
  resourceId: string;
  response: unknown;
  createdAt: string;
}

interface InternalJobMeta {
  pollCount: number;
  durationSeconds: number;
  enqueuedStateRevision?: number;
  excludeAgentIds?: string[];
  triedAgentIds?: string[];
  failoverCount?: number;
  preferredAgent?: string;
  distinctWorkerIds?: string[];
  requiredMinWorkers?: number;
}

interface MockProjectState {
  project: GatewayProject;
  storyboardAssets: StoryboardAssetRef[];
  storyboardCategory?: string;
  dependencyExplanation?: string;
  totalDurationSeconds?: number;
  selectedStateRevisions?: Record<string, Partial<Record<NodeType, number>>>;
  jobs: Record<string, GatewayJob>;
  jobMeta: Record<string, InternalJobMeta>;
  assets: Record<string, GatewayAsset>;
  assetNodes?: DeskAssetNode[];
  groups: Record<string, GatewayGroup>;
  messagesByGroup: Record<string, GroupMessage[]>;
}

interface MockPersistedState {
  version: 1;
  projects: Record<string, MockProjectState>;
  idempotency: Record<string, StoredIdempotencyEntry>;
  dropNextAckCount: number;
  failureRules: Record<string, MockFailureRule>;
  agentFailureRules?: Record<string, MockFailureRule>;
  agents?: MockAgent[];
}

const DEFAULT_AGENTS: MockAgent[] = [
  {
    id: "agent-visual-01",
    name: "Visual Agent",
    capabilities: ["chat", "image"],
    live: true,
    freeQuota: 100,
    email: "visual@example.com",
  },
  {
    id: "agent-motion-01",
    name: "Motion Agent",
    capabilities: ["chat", "video"],
    live: true,
    freeQuota: 100,
    email: "motion@example.com",
  },
  {
    id: "agent-motion-02",
    name: "Motion Agent 2",
    capabilities: ["chat", "video"],
    live: true,
    freeQuota: 50,
    email: "motion2@example.com",
  },
];

/**
 * Persistent file-backed stateful mock adapter implementing the entire
 * `/api/desk/v1` OpenAPI contract for local development and acceptance testing.
 */
export class MockDeskGatewayClient implements DeskGatewayClient {
  private readonly statePath: string;
  private readonly blobDir: string;
  private readonly pollsToComplete: number;
  private readonly useFfmpeg: boolean;
  private readonly initialAgents?: MockAgent[];
  private stateQueue: Promise<void> = Promise.resolve();

  private async withStateLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.stateQueue;
    let release!: () => void;
    this.stateQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  constructor(options: MockAdapterOptions) {
    this.statePath = path.resolve(options.statePath);
    this.blobDir = path.join(path.dirname(this.statePath), "mock-blobs");
    this.pollsToComplete = Math.max(1, options.pollsToComplete ?? 2);
    this.useFfmpeg = options.useFfmpeg ?? true;
    this.initialAgents = options.agents;
  }

  /**
   * Test hook: causes the next `count` mutating `createProject`/`createJob`
   * calls to persist durably on the mock gateway and then throw a retryable 503
   * before returning the response, simulating a crash before client ACK save.
   */
  async armSimulatedConnectionDrop(count = 1): Promise<void> {
    const state = await this.loadState();
    state.dropNextAckCount = Math.max(0, count);
    await this.saveState(state);
  }

  /**
   * Test hook: configures a synthetic failure for a target key (`sceneId:nodeType`,
   * e.g. `scene-3:video`, or `sceneId:jobType`) for `remainingFailures` attempts.
   */
  async setTargetFailure(
    targetKey: string,
    rule: MockFailureRule,
  ): Promise<void> {
    const state = await this.loadState();
    state.failureRules[targetKey] = {
      ...rule,
      remainingFailures: rule.remainingFailures ?? 1,
    };
    await this.saveState(state);
  }

  async clearTargetFailure(targetKey: string): Promise<void> {
    const state = await this.loadState();
    delete state.failureRules[targetKey];
    await this.saveState(state);
  }

  async setAgents(agents: MockAgent[]): Promise<void> {
    const state = await this.loadState();
    state.agents = structuredClone(agents);
    await this.saveState(state);
  }

  async setAgentFailure(agentId: string, rule: MockFailureRule): Promise<void> {
    const state = await this.loadState();
    state.agentFailureRules = state.agentFailureRules ?? {};
    state.agentFailureRules[agentId] = {
      ...rule,
      remainingFailures: rule.remainingFailures ?? 1,
    };
    await this.saveState(state);
  }

  async getAgentState(agentId: string): Promise<MockAgent | undefined> {
    const state = await this.loadState();
    const agents = state.agents ?? this.initialAgents ?? DEFAULT_AGENTS;
    return structuredClone(agents.find((a) => a.id === agentId));
  }

  async getCapabilities(): Promise<GatewayCapabilities> {
    const state = await this.loadState();
    const agents = state.agents ?? this.initialAgents ?? DEFAULT_AGENTS;
    return {
      api_version: "1.0.0",
      orchestrators: ["desk", "cinema_manager"],
      supports_frame_candidate_review: true,
      supports_character_reference: true,
      supports_asset_nodes: true,
      quality_presets: buildMockQualityPresets(agents),
      image: {
        enabled: true,
        supported_aspect_ratios: ["16:9", "9:16", "1:1", "4:5", "3:4"],
        max_reference_assets: 4,
        max_file_size_mb: 20,
        max_prompt_chars: 6000,
      },
      video: {
        enabled: true,
        supported_durations_seconds: [4, 5, 6, 8],
        max_duration_seconds: 8,
        supported_aspect_ratios: ["16:9", "9:16", "1:1"],
        max_reference_assets: 2,
        max_file_size_mb: 50,
        supports_start_end_frames: true,
        supports_frame_references: true,
        supports_text: true,
      },
      groups_enabled: true,
      polling_interval_ms: 500,
      idempotency_ttl_seconds: 86400,
      available_agents: agents.map((a) => ({
        id: a.id,
        name: a.name,
        capabilities: a.capabilities,
        live: a.live,
      })),
    };
  }

  async createProject(
    request: CreateProjectRequest,
    idempotencyKey?: string,
  ): Promise<GatewayProject> {
    if (!request.name?.trim() || !request.topic?.trim()) {
      throw new GatewayError(422, {
        code: "validation_error",
        message: "Project 'name' and 'topic' are required",
        retryable: false,
      });
    }

    let parsedTier: QualityTier | undefined;
    if (request.quality_tier !== undefined) {
      parsedTier = normalizeQualityTier(request.quality_tier);
      if (!parsedTier) {
        throw new GatewayError(400, {
          code: "invalid_quality_tier",
          message: `Invalid quality_tier '${String(request.quality_tier)}'`,
          retryable: false,
        });
      }
    }
    let parsedQaMode: QaMode | undefined;
    if (request.qa_mode !== undefined) {
      parsedQaMode = normalizeQaMode(request.qa_mode);
      if (!parsedQaMode) {
        throw new GatewayError(400, {
          code: "invalid_qa_mode",
          message: `Invalid qa_mode '${String(request.qa_mode)}'`,
          retryable: false,
        });
      }
    }

    const state = await this.loadState();
    const scope = "POST:/projects";
    if (idempotencyKey) {
      const replayed = this.lookupIdempotency<GatewayProject>(
        state,
        scope,
        idempotencyKey,
        request,
      );
      if (replayed) return replayed;
    }

    const agents = state.agents ?? this.initialAgents ?? DEFAULT_AGENTS;
    const projectAgents = resolveProjectAgents(agents, request.muse_recipients);
    const counts = computeQualityWorkerCounts(projectAgents);

    let productionConfig: GatewayProject["production_config"];
    if (parsedTier !== undefined || parsedQaMode !== undefined) {
      const effectiveTier = parsedTier ?? "fast";
      const effectiveQaMode = parsedQaMode ?? defaultQaModeForTier(effectiveTier);
      const imageCount =
        parsedTier === "balanced"
          ? 8
          : parsedTier === "strict"
            ? computeStrictMinWorkers(counts.capableImageCount)
            : 4;
      const videoCount =
        parsedTier === "balanced"
          ? 4
          : parsedTier === "strict"
            ? computeStrictMinWorkers(counts.capableVideoCount)
            : 1;
      productionConfig = {
        aspect_ratio: request.aspect_ratio ?? "16:9",
        ...(parsedTier !== undefined ? { image_count: imageCount, video_count: videoCount } : {}),
        video_duration: 8,
        ...(parsedTier !== undefined ? { quality_tier: parsedTier } : {}),
        qa_mode: effectiveQaMode,
        quality_requirements: buildQualityRequirements(counts, effectiveTier),
      };
    }

    const now = new Date().toISOString();
    const id = `proj_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const project: GatewayProject = {
      id,
      name: request.name.trim(),
      description: request.description ?? "",
      topic: request.topic.trim(),
      aspect_ratio: request.aspect_ratio ?? "16:9",
      orchestrator: request.orchestrator ?? "desk",
      ...(request.studio_type ? { studio_type: request.studio_type } : {}),
      ...(request.muse_recipients?.length ? { muse_recipients: [...request.muse_recipients] } : {}),
      ...(productionConfig ? { production_config: productionConfig } : {}),
      status: "active",
      state_revision: 0,
      storyboard_revision: 0,
      web_url: `https://mock.relay.local/studio/projects/${id}`,
      group_id: null,
      scenes: [],
      created_at: now,
      updated_at: now,
    };

    state.projects[id] = {
      project,
      storyboardAssets: [],
      jobs: {},
      jobMeta: {},
      assets: {},
      groups: {},
      messagesByGroup: {},
    };

    if (idempotencyKey) {
      this.storeIdempotency(state, scope, idempotencyKey, request, id, project);
    }

    const shouldDrop = this.consumeDropFlag(state);
    await this.saveState(state);
    if (shouldDrop) {
      throw new GatewayError(503, {
        code: "simulated_connection_drop",
        message: "Simulated transport drop after gateway persisted project",
        retryable: true,
      });
    }
    return structuredClone(project);
  }

  async listProjects(options?: { toolId?: string }): Promise<GatewayProjectSummary[]> {
    const state = await this.loadState();
    return Object.values(state.projects)
      .map((entry) => {
        const p = entry.project;
        const toolId = p.studio_type === "ingredients" ? "ingredients" : "cinemaflow";
        return {
          id: p.id,
          name: p.name,
          description: p.description,
          tool_id: toolId,
          studio_type: p.studio_type ?? "start_end_frames",
          topic: p.topic,
          scene_count: p.scenes.length,
          status: p.status,
          orchestrator: p.orchestrator,
          state_revision: p.state_revision,
          web_url: p.web_url,
          created_at: p.created_at,
          updated_at: p.updated_at,
        };
      })
      .filter((p) => !options?.toolId || p.tool_id === options.toolId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async getProject(projectId: string): Promise<GatewayProject> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    return structuredClone(entry.project);
  }

  async updateProject(
    projectId: string,
    request: UpdateProjectRequest,
  ): Promise<GatewayProject> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    if (
      request.expected_revision !== undefined &&
      request.expected_revision !== entry.project.state_revision
    ) {
      throw new GatewayError(409, {
        code: "revision_conflict",
        message: `Expected state_revision ${request.expected_revision} does not match current ${entry.project.state_revision}`,
        retryable: false,
        details: {
          expected_revision: request.expected_revision,
          current_revision: entry.project.state_revision,
        },
      });
    }

    if (
      request.orchestrator &&
      request.orchestrator !== entry.project.orchestrator
    ) {
      const hasActiveJobs = Object.values(entry.jobs).some(
        (j) => j.status === "queued" || j.status === "running",
      );
      if (hasActiveJobs) {
        throw new GatewayError(409, {
          code: "orchestrator_busy",
          message:
            "Cannot switch orchestrator while queued or running jobs remain active",
          retryable: false,
        });
      }
      entry.project.orchestrator = request.orchestrator;
    }

    if (request.name !== undefined) entry.project.name = request.name;
    if (request.description !== undefined) {
      entry.project.description = request.description;
    }
    if (request.status !== undefined) entry.project.status = request.status;

    entry.project.state_revision += 1;
    entry.project.updated_at = new Date().toISOString();

    await this.saveState(state);
    return structuredClone(entry.project);
  }

  async listAssetNodes(projectId: string): Promise<ListAssetNodesResponse> {
    const state = await this.loadState();
    const proj = this.requireProject(state, projectId);
    return {
      project_id: projectId,
      state_revision: proj.project.state_revision,
      asset_nodes: (proj.assetNodes ?? []).map((n) => ({ ...n, scene_ids: [...n.scene_ids] })),
      scene_references: proj.project.scenes.map((s) => ({
        scene_id: s.id,
        reference_asset_ids: [...(s.reference_asset_ids ?? [])],
      })),
    };
  }

  async createAssetNode(
    projectId: string,
    request: CreateAssetNodeRequest,
    idempotencyKey: string,
  ): Promise<AssetNodeResponse> {
    const state = await this.loadState();
    const proj = this.requireProject(state, projectId);
    const scope = `asset_node.create:${projectId}`;
    const cacheKey = `${scope}:${idempotencyKey}`;
    const payloadHash = computePayloadFingerprint(request);
    const existing = state.idempotency[cacheKey];
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new GatewayError(409, {
          code: "idempotency_conflict",
          message: "Idempotency key reused with a different payload",
          retryable: false,
        });
      }
      return existing.response as AssetNodeResponse;
    }

    const assetId = request.asset_id ?? null;
    if (!assetId && !request.prompt?.trim()) {
      throw new GatewayError(400, {
        code: "invalid_asset_node_request",
        message: "Pass asset_id or prompt",
        retryable: false,
      });
    }
    if (request.scene_ids?.length && !assetId) {
      throw new GatewayError(400, {
        code: "asset_required_for_scenes",
        message: "scene_ids requires an attached asset_id",
        retryable: false,
      });
    }
    let filePath: string | null = null;
    if (assetId) {
      const asset = proj.assets[assetId];
      if (!asset) {
        throw new GatewayError(404, {
          code: "asset_not_found",
          message: "Referenced asset was not found in this project",
          retryable: false,
        });
      }
      filePath = asset.file_path ?? `gw://${asset.id}/${asset.filename}`;
    }

    const nodes = proj.assetNodes ?? (proj.assetNodes = []);
    if (nodes.length >= 8) {
      throw new GatewayError(400, {
        code: "asset_limit_exceeded",
        message: "At most 8 asset nodes are supported",
        retryable: false,
      });
    }

    const attachedSceneIds = this.attachMockAssetToScenes(proj, assetId, request.scene_ids);
    const nodeKey = `asset_${nodes.length}`;
    const node: DeskAssetNode = {
      id: randomUUID(),
      node_key: nodeKey,
      kind: request.kind ?? "other",
      name: request.name?.trim() || `Tài sản ${nodes.length + 1}`,
      prompt: request.prompt?.trim() ?? "",
      asset_id: assetId,
      file_path: filePath,
      scene_ids: [...attachedSceneIds],
    };
    nodes.push(node);
    proj.project.state_revision += 1;
    proj.project.updated_at = new Date().toISOString();

    const response: AssetNodeResponse = {
      project_id: projectId,
      state_revision: proj.project.state_revision,
      asset_node: { ...node, scene_ids: [...node.scene_ids] },
      asset_nodes: nodes.map((n) => ({ ...n, scene_ids: [...n.scene_ids] })),
      scene_references: proj.project.scenes.map((s) => ({
        scene_id: s.id,
        reference_asset_ids: [...(s.reference_asset_ids ?? [])],
      })),
      attached_scene_ids: attachedSceneIds,
    };
    state.idempotency[cacheKey] = {
      scope,
      key: idempotencyKey,
      payloadHash,
      resourceId: node.id,
      response,
      createdAt: new Date().toISOString(),
    };
    await this.saveState(state);
    return response;
  }

  async updateAssetNode(
    projectId: string,
    nodeId: string,
    request: UpdateAssetNodeRequest,
  ): Promise<AssetNodeResponse> {
    const state = await this.loadState();
    const proj = this.requireProject(state, projectId);
    const nodes = proj.assetNodes ?? [];
    const node = nodes.find(
      (n) => n.id.toLowerCase() === nodeId.toLowerCase() || n.node_key.toLowerCase() === nodeId.toLowerCase(),
    );
    if (!node) {
      throw new GatewayError(404, {
        code: "asset_node_not_found",
        message: "Asset node was not found",
        retryable: false,
      });
    }
    if (request.asset_id !== undefined) {
      const asset = proj.assets[request.asset_id];
      if (!asset) {
        throw new GatewayError(404, {
          code: "asset_not_found",
          message: "Referenced asset was not found in this project",
          retryable: false,
        });
      }
      const prevAssetId = node.asset_id;
      node.asset_id = request.asset_id;
      node.file_path = asset.file_path ?? `gw://${asset.id}/${asset.filename}`;
      if (prevAssetId && prevAssetId !== request.asset_id && !nodes.some((n) => n.id !== node.id && n.asset_id === prevAssetId)) {
        for (const scene of proj.project.scenes) {
          if (!scene.reference_asset_ids?.includes(prevAssetId)) continue;
          scene.reference_asset_ids = [
            ...new Set(scene.reference_asset_ids.map((id) => (id === prevAssetId ? request.asset_id! : id))),
          ];
        }
      }
    }
    if (request.kind !== undefined) node.kind = request.kind;
    if (request.name !== undefined) node.name = request.name.trim() || node.name;
    if (request.prompt !== undefined) node.prompt = request.prompt.trim();

    let attachedSceneIds: string[] = [];
    if (request.scene_ids !== undefined) {
      if (!node.asset_id) {
        throw new GatewayError(400, {
          code: "asset_required_for_scenes",
          message: "scene_ids requires an attached asset_id",
          retryable: false,
        });
      }
      attachedSceneIds = this.attachMockAssetToScenes(proj, node.asset_id, request.scene_ids);
      node.scene_ids = [...new Set([...node.scene_ids, ...attachedSceneIds])];
    }

    proj.project.state_revision += 1;
    proj.project.updated_at = new Date().toISOString();
    await this.saveState(state);
    return {
      project_id: projectId,
      state_revision: proj.project.state_revision,
      asset_node: { ...node, scene_ids: [...node.scene_ids] },
      asset_nodes: nodes.map((n) => ({ ...n, scene_ids: [...n.scene_ids] })),
      scene_references: proj.project.scenes.map((s) => ({
        scene_id: s.id,
        reference_asset_ids: [...(s.reference_asset_ids ?? [])],
      })),
      attached_scene_ids: attachedSceneIds,
    };
  }

  async deleteAssetNode(
    projectId: string,
    nodeId: string,
  ): Promise<DeleteAssetNodeResponse> {
    const state = await this.loadState();
    const proj = this.requireProject(state, projectId);
    const nodes = proj.assetNodes ?? [];
    const idx = nodes.findIndex(
      (n) => n.id.toLowerCase() === nodeId.toLowerCase() || n.node_key.toLowerCase() === nodeId.toLowerCase(),
    );
    if (idx < 0) {
      throw new GatewayError(404, {
        code: "asset_node_not_found",
        message: "Asset node was not found",
        retryable: false,
      });
    }
    const removed = nodes.splice(idx, 1)[0]!;
    nodes.forEach((n, i) => { n.node_key = `asset_${i}`; });
    if (removed.asset_id && !nodes.some((n) => n.asset_id === removed.asset_id)) {
      for (const scene of proj.project.scenes) {
        if (!scene.reference_asset_ids?.length) continue;
        scene.reference_asset_ids = scene.reference_asset_ids.filter((id) => id !== removed.asset_id);
      }
    }
    proj.project.state_revision += 1;
    proj.project.updated_at = new Date().toISOString();
    await this.saveState(state);
    return {
      ok: true,
      project_id: projectId,
      deleted_node_id: removed.id,
      state_revision: proj.project.state_revision,
      asset_nodes: nodes.map((n) => ({ ...n, scene_ids: [...n.scene_ids] })),
      scene_references: proj.project.scenes.map((s) => ({
        scene_id: s.id,
        reference_asset_ids: [...(s.reference_asset_ids ?? [])],
      })),
    };
  }

  private attachMockAssetToScenes(
    proj: MockProjectState,
    assetId: string | null,
    sceneIds?: string[],
  ): string[] {
    if (!sceneIds?.length || !assetId) return [];
    const maxRefs = proj.project.studio_type === "start_end_frames" ? 2 : 5;
    const attached: string[] = [];
    for (const sid of sceneIds) {
      const scene = proj.project.scenes.find((s) => s.id === sid);
      if (!scene) {
        throw new GatewayError(404, {
          code: "scene_not_found",
          message: `Scene '${sid}' was not found in this project`,
          retryable: false,
        });
      }
      const refs = scene.reference_asset_ids ?? (scene.reference_asset_ids = []);
      if (!refs.includes(assetId)) {
        if (refs.length + 1 > maxRefs) {
          throw new GatewayError(400, {
            code: "reference_asset_limit_exceeded",
            message: `Reference asset count (${refs.length + 1}) exceeds max_reference_assets (${maxRefs})`,
            retryable: false,
          });
        }
        refs.push(assetId);
      }
      if (!attached.includes(scene.id)) attached.push(scene.id);
    }
    return attached;
  }

  async updateConfig(
    projectId: string,
    request: ProjectConfigRequest,
  ): Promise<ProjectConfigResponse> {
    return this.withStateLock(async () => {
      const state = await this.loadState();
      const entry = this.requireProject(state, projectId);
      if (entry.project.orchestrator !== "desk") {
        throw new GatewayError(409, {
          code: "cinema_manager_controls_production",
          message: "Cinema Manager controls production settings for this project.",
          retryable: false,
        });
      }

      let parsedTier: QualityTier | undefined;
      if (request.quality_tier !== undefined) {
        parsedTier = normalizeQualityTier(request.quality_tier);
        if (!parsedTier) {
          throw new GatewayError(400, {
            code: "invalid_quality_tier",
            message: `Invalid quality_tier '${String(request.quality_tier)}'; expected 'fast', 'balanced', or 'strict'.`,
            retryable: false,
          });
        }
      }

      let parsedQaMode: QaMode | undefined;
      if (request.qa_mode !== undefined) {
        parsedQaMode = normalizeQaMode(request.qa_mode);
        if (!parsedQaMode) {
          throw new GatewayError(400, {
            code: "invalid_qa_mode",
            message: `Invalid qa_mode '${String(request.qa_mode)}'; expected 'none', 'careful', or 'strict'.`,
            retryable: false,
          });
        }
      }

      if (request.aspect_ratio !== undefined && !["9:16", "16:9", "1:1", "4:5", "3:4"].includes(request.aspect_ratio)) {
        throw new GatewayError(400, {
          code: "invalid_aspect_ratio",
          message: `Invalid aspect_ratio '${request.aspect_ratio}'`,
          retryable: false,
        });
      }
      const countLimit = Math.max(10, entry.project.muse_recipients?.length ?? 0);
      if (
        request.image_count !== undefined &&
        (!Number.isInteger(request.image_count) || request.image_count < 1 || request.image_count > countLimit)
      ) {
        throw new GatewayError(400, {
          code: "invalid_image_count",
          message: `Invalid image_count '${String(request.image_count)}'`,
          retryable: false,
        });
      }
      if (
        request.video_count !== undefined &&
        (!Number.isInteger(request.video_count) || request.video_count < 1 || request.video_count > countLimit)
      ) {
        throw new GatewayError(400, {
          code: "invalid_video_count",
          message: `Invalid video_count '${String(request.video_count)}'`,
          retryable: false,
        });
      }
      if (
        request.video_duration !== undefined &&
        (!Number.isInteger(request.video_duration) || request.video_duration < 1 || request.video_duration > 60)
      ) {
        throw new GatewayError(400, {
          code: "invalid_video_duration",
          message: `Invalid video_duration '${String(request.video_duration)}'`,
          retryable: false,
        });
      }

      const agents = state.agents ?? (this.initialAgents ? structuredClone(this.initialAgents) : structuredClone(DEFAULT_AGENTS));
      const projectAgents = resolveProjectAgents(agents, entry.project.muse_recipients);
      const counts = computeQualityWorkerCounts(projectAgents);

      const prevCfg = entry.project.production_config;
      let nextImageCount = prevCfg?.image_count;
      let nextVideoCount = prevCfg?.video_count;
      let nextQualityTier = prevCfg?.quality_tier;
      let nextQaMode = prevCfg?.qa_mode;

      if (parsedTier !== undefined) {
        nextQualityTier = parsedTier;
        nextQaMode = parsedQaMode ?? defaultQaModeForTier(parsedTier);
        if (parsedTier === "fast") {
          nextImageCount = 4;
          nextVideoCount = 1;
        } else if (parsedTier === "balanced") {
          nextImageCount = 8;
          nextVideoCount = 4;
        } else {
          nextImageCount = computeStrictMinWorkers(counts.capableImageCount);
          nextVideoCount = computeStrictMinWorkers(counts.capableVideoCount);
        }
      } else if (parsedQaMode !== undefined) {
        nextQaMode = parsedQaMode;
      }

      if (request.aspect_ratio) entry.project.aspect_ratio = request.aspect_ratio;
      if (request.image_count !== undefined) nextImageCount = request.image_count;
      if (request.video_count !== undefined) nextVideoCount = request.video_count;
      const nextVideoDuration = request.video_duration ?? prevCfg?.video_duration;

      const effectiveTier: QualityTier = nextQualityTier ?? "fast";
      const effectiveQaMode: QaMode = nextQaMode ?? defaultQaModeForTier(effectiveTier);
      const qualityRequirements = buildQualityRequirements(counts, effectiveTier);
      const hasExplicitQuality = nextQualityTier !== undefined || nextQaMode !== undefined;

      const now = new Date().toISOString();
      entry.project.production_config = {
        ...prevCfg,
        ...(request.aspect_ratio ? { aspect_ratio: request.aspect_ratio } : {}),
        ...(nextImageCount !== undefined ? { image_count: nextImageCount } : {}),
        ...(nextVideoCount !== undefined ? { video_count: nextVideoCount } : {}),
        ...(nextVideoDuration !== undefined ? { video_duration: nextVideoDuration } : {}),
        ...(nextQualityTier !== undefined ? { quality_tier: nextQualityTier } : {}),
        ...(nextQaMode !== undefined ? { qa_mode: nextQaMode } : {}),
        ...(hasExplicitQuality ? { quality_requirements: qualityRequirements } : {}),
      };
      entry.project.state_revision += 1;
      entry.project.updated_at = now;
      await this.saveState(state);

      return {
        aspect_ratio: entry.project.aspect_ratio,
        ...(nextImageCount !== undefined ? { image_count: nextImageCount } : {}),
        ...(nextVideoCount !== undefined ? { video_count: nextVideoCount } : {}),
        ...(nextVideoDuration !== undefined ? { video_duration: nextVideoDuration } : {}),
        ...(hasExplicitQuality
          ? {
              quality_tier: effectiveTier,
              qa_mode: effectiveQaMode,
              quality_requirements: qualityRequirements,
            }
          : {}),
        state_revision: entry.project.state_revision,
        updated_at: now,
      };
    });
  }

  async putStoryboard(
    projectId: string,
    request: PutStoryboardRequest,
  ): Promise<PutStoryboardResponse> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    if (request.expected_revision !== entry.project.state_revision) {
      throw new GatewayError(409, {
        code: "revision_conflict",
        message: `Expected state revision ${request.expected_revision} does not match current revision ${entry.project.state_revision}`,
        retryable: false,
        details: {
          expected_revision: request.expected_revision,
          current_revision: entry.project.state_revision,
        },
      });
    }

    if (!Array.isArray(request.scenes) || request.scenes.length === 0) {
      throw new GatewayError(422, {
        code: "validation_error",
        message: "Storyboard must contain at least one scene",
        retryable: false,
      });
    }

    const now = new Date().toISOString();
    const maxRefAssets = entry.project.studio_type === "ingredients" ? 5 : 2;
    const validateFrameAssetId = (
      rawId: unknown,
      sceneId: string,
      nodeType: "start" | "end",
    ): GatewayAsset => {
      if (typeof rawId !== "string" || !isMockValidAssetId(rawId)) {
        throw new GatewayError(400, {
          code: "invalid_asset_id",
          message: `${nodeType}_asset_id must be a valid asset ID`,
          retryable: false,
          details: { asset_id: rawId, scene_id: sceneId, node_type: nodeType },
        });
      }
      const asset = entry.assets[rawId];
      if (!asset) {
        throw new GatewayError(404, {
          code: "asset_not_found",
          message: `Referenced frame asset '${rawId}' was not found in project '${projectId}'`,
          retryable: false,
          details: { asset_id: rawId, scene_id: sceneId, node_type: nodeType },
        });
      }
      if (asset.kind === "export" || !/^image\/(png|jpeg|webp|gif|bmp|tiff|avif|heic|heif)$/i.test(asset.content_type)) {
        throw new GatewayError(400, {
          code: "invalid_frame_asset",
          message: "Referenced frame asset must be a valid image",
          retryable: false,
          details: { asset_id: rawId, scene_id: sceneId, node_type: nodeType },
        });
      }
      return asset;
    };

    const validatedSelections: Array<{
      startAsset?: GatewayAsset;
      endAsset?: GatewayAsset;
    }> = [];
    for (const scene of request.scenes) {
      if (Array.isArray(scene.reference_asset_ids) && scene.reference_asset_ids.length > maxRefAssets) {
        throw new GatewayError(400, {
          code: "reference_asset_limit_exceeded",
          message: `Reference asset count (${scene.reference_asset_ids.length}) exceeds max_reference_assets (${maxRefAssets})`,
          retryable: false,
          details: { max_reference_assets: maxRefAssets, received_count: scene.reference_asset_ids.length, scene_id: scene.id },
        });
      }
      const rawObj = scene as unknown as Record<string, unknown>;
      const rawStart = rawObj.start_asset_id ?? rawObj.startAssetId;
      const rawEnd = rawObj.end_asset_id ?? rawObj.endAssetId;
      if (rawObj.start_asset_id !== undefined && rawObj.startAssetId !== undefined && rawObj.start_asset_id !== rawObj.startAssetId) {
        throw new GatewayError(400, { code: "invalid_asset_id", message: "start_asset_id and startAssetId conflict", retryable: false });
      }
      if (rawObj.end_asset_id !== undefined && rawObj.endAssetId !== undefined && rawObj.end_asset_id !== rawObj.endAssetId) {
        throw new GatewayError(400, { code: "invalid_asset_id", message: "end_asset_id and endAssetId conflict", retryable: false });
      }
      validatedSelections.push({
        ...(rawStart !== undefined ? { startAsset: validateFrameAssetId(rawStart, scene.id, "start") } : {}),
        ...(rawEnd !== undefined ? { endAsset: validateFrameAssetId(rawEnd, scene.id, "end") } : {}),
      });
    }

    const nextRevision = entry.project.state_revision + 1;
    entry.selectedStateRevisions = entry.selectedStateRevisions ?? {};
    const prevById = new Map(entry.project.scenes.map((s) => [s.id, s]));
    const cancelTargets = new Set<string>();
    entry.project.topic = request.topic;
    entry.project.scenes = structuredClone(request.scenes).map((scene, idx) => {
      const prev = prevById.get(scene.id);
      const sel = validatedSelections[idx]!;
      const rawObj = scene as unknown as Record<string, unknown>;
      delete rawObj.start_asset_id;
      delete rawObj.startAssetId;
      delete rawObj.end_asset_id;
      delete rawObj.endAssetId;

      const sceneRevMap = entry.selectedStateRevisions![scene.id] ?? {};
      const nextScene: StoryboardScene = {
        ...scene,
        ...(scene.start_frame !== undefined ? {} : prev?.start_frame !== undefined ? { start_frame: structuredClone(prev.start_frame) } : {}),
        ...(scene.end_frame !== undefined ? {} : prev?.end_frame !== undefined ? { end_frame: structuredClone(prev.end_frame) } : {}),
        ...(scene.video !== undefined ? {} : prev?.video !== undefined ? { video: structuredClone(prev.video) } : {}),
      };

      const startChanged = Boolean(sel.startAsset && prev?.start_frame?.asset_id !== sel.startAsset.id);
      const endChanged = Boolean(sel.endAsset && prev?.end_frame?.asset_id !== sel.endAsset.id);

      if (sel.startAsset && startChanged) {
        nextScene.start_frame = {
          asset_id: sel.startAsset.id,
          file_path: sel.startAsset.content_url ?? null,
        };
        sceneRevMap.start = nextRevision;
        cancelTargets.add(`${scene.id}:start`);
        cancelTargets.add(`${scene.id}:video`);
        nextScene.video = { asset_id: null, file_path: null };
        const startWasSelected = Boolean(prev?.start_frame?.asset_id || prev?.start_frame?.file_path);
        if (entry.project.studio_type !== "ingredients") {
          cancelTargets.add(`${scene.id}:end`);
          if (startWasSelected && !sel.endAsset) {
            nextScene.end_frame = { asset_id: null, file_path: null };
          }
        }
      }

      if (sel.endAsset && endChanged) {
        nextScene.end_frame = {
          asset_id: sel.endAsset.id,
          file_path: sel.endAsset.content_url ?? null,
        };
        sceneRevMap.end = nextRevision;
        cancelTargets.add(`${scene.id}:end`);
        cancelTargets.add(`${scene.id}:video`);
        nextScene.video = { asset_id: null, file_path: null };
      }

      if (Object.keys(sceneRevMap).length > 0) {
        entry.selectedStateRevisions![scene.id] = sceneRevMap;
      }
      return nextScene;
    });

    for (const job of Object.values(entry.jobs)) {
      if (
        (job.status === "queued" || job.status === "running") &&
        cancelTargets.has(`${job.scene_id}:${job.node_type}`)
      ) {
        job.status = "cancelled";
        job.error_code = "cancelled_by_owner";
        job.error_message = "Cancelled after keyframe update";
        job.completed_at = now;
        job.updated_at = now;
      }
    }

    entry.project.storyboard_revision += 1;
    entry.project.state_revision = nextRevision;
    entry.project.updated_at = now;
    entry.storyboardCategory = request.category;
    entry.dependencyExplanation = request.dependency_explanation;
    entry.totalDurationSeconds = request.total_duration_seconds;
    entry.storyboardAssets = structuredClone(request.assets ?? []);

    const response: PutStoryboardResponse = {
      project_id: projectId,
      storyboard_revision: entry.project.storyboard_revision,
      state_revision: entry.project.state_revision,
      topic: entry.project.topic,
      category: entry.storyboardCategory,
      total_duration_seconds: request.total_duration_seconds,
      dependency_explanation: entry.dependencyExplanation,
      assets: structuredClone(entry.storyboardAssets),
      scenes: structuredClone(entry.project.scenes),
      updated_at: now,
    };

    await this.saveState(state);
    return response;
  }

  async reviseScene(
    projectId: string,
    sceneId: string,
    request: ReviseSceneRequest,
  ): Promise<ReviseSceneResponse> {
    return this.withStateLock(async () => {
      const state = await this.loadState();
      const entry = this.requireProject(state, projectId);

      if (
        typeof request.expected_revision !== "number" ||
        !Number.isSafeInteger(request.expected_revision) ||
        request.expected_revision < 0
      ) {
        throw new GatewayError(400, {
          code: "invalid_expected_revision",
          message: "expected_revision must be a non-negative integer",
          retryable: false,
        });
      }

      if (request.expected_revision !== entry.project.state_revision) {
        throw new GatewayError(409, {
          code: "revision_conflict",
          message: `Expected state revision ${request.expected_revision} does not match current revision ${entry.project.state_revision}`,
          retryable: false,
          details: {
            expected_revision: request.expected_revision,
            current_revision: entry.project.state_revision,
          },
        });
      }

      const sceneIndex = entry.project.scenes.findIndex((s) => s.id === sceneId);
      if (sceneIndex < 0) {
        throw new GatewayError(404, {
          code: "scene_not_found",
          message: `Scene '${sceneId}' was not found in project '${projectId}'`,
          retryable: false,
          details: { scene_id: sceneId },
        });
      }

      const hasRefReplace = request.reference_asset_ids !== undefined;
      const hasRefAdd = request.add_reference_asset_ids !== undefined;
      const hasRefRemove = request.remove_reference_asset_ids !== undefined;
      const hasRefClear = request.clear_references === true;
      const hasAnyEdit =
        request.start_prompt !== undefined ||
        request.end_prompt !== undefined ||
        request.video_prompt !== undefined ||
        request.duration_seconds !== undefined ||
        request.continuity_notes !== undefined ||
        hasRefReplace ||
        hasRefAdd ||
        hasRefRemove ||
        hasRefClear;

      if (!hasAnyEdit) {
        throw new GatewayError(400, {
          code: "invalid_request",
          message: "At least one scene field must be provided to revise",
          retryable: false,
        });
      }

      if (hasRefReplace && hasRefClear) {
        throw new GatewayError(400, {
          code: "conflicting_reference_operations",
          message: "Cannot combine reference_asset_ids with clear_references",
          retryable: false,
        });
      }
      if ((hasRefReplace || hasRefClear) && (hasRefAdd || hasRefRemove)) {
        throw new GatewayError(400, {
          code: "conflicting_reference_operations",
          message:
            "Cannot combine reference_asset_ids or clear_references with add_reference_asset_ids or remove_reference_asset_ids",
          retryable: false,
        });
      }

      const validatePrompt = (val: unknown, fieldName: string): string => {
        if (typeof val !== "string" || val.trim().length === 0 || val.length > 6000) {
          throw new GatewayError(400, {
            code: "invalid_prompt",
            message: `${fieldName} must be a non-empty string (max 6000 chars)`,
            retryable: false,
          });
        }
        return val.trim();
      };

      const nextStartPrompt =
        request.start_prompt !== undefined
          ? validatePrompt(request.start_prompt, "start_prompt")
          : undefined;
      const nextEndPrompt =
        request.end_prompt !== undefined
          ? validatePrompt(request.end_prompt, "end_prompt")
          : undefined;
      const nextVideoPrompt =
        request.video_prompt !== undefined
          ? validatePrompt(request.video_prompt, "video_prompt")
          : undefined;

      let nextDurationSeconds: number | undefined;
      if (request.duration_seconds !== undefined) {
        const supported = (await this.getCapabilities()).video.supported_durations_seconds;
        if (
          typeof request.duration_seconds !== "number" ||
          !Number.isInteger(request.duration_seconds) ||
          request.duration_seconds < 4 ||
          request.duration_seconds > 10 ||
          !supported.includes(request.duration_seconds)
        ) {
          throw new GatewayError(400, {
            code: "invalid_duration_seconds",
            message: `duration_seconds must be an integer in [${supported.join(", ")}]`,
            retryable: false,
            details: { supported_durations_seconds: supported },
          });
        }
        nextDurationSeconds = request.duration_seconds;
      }

      let nextContinuityNotes: string | undefined;
      if (request.continuity_notes !== undefined) {
        if (typeof request.continuity_notes !== "string" || request.continuity_notes.length > 6000) {
          throw new GatewayError(400, {
            code: "invalid_continuity_notes",
            message: "continuity_notes must be a string (max 6000 chars)",
            retryable: false,
          });
        }
        nextContinuityNotes = request.continuity_notes.trim();
      }

      const projectAssetIds = collectMockProjectAssetIds(entry);

      const validateAssetIdFormat = (id: unknown): string => {
        if (typeof id !== "string" || !isMockValidAssetId(id)) {
          throw new GatewayError(400, {
            code: "invalid_asset_id",
            message: `Invalid asset ID '${String(id)}'`,
            retryable: false,
            details: { asset_id: id, scene_id: sceneId },
          });
        }
        return id;
      };

      const assertProjectAssetOwned = (id: string): void => {
        if (!projectAssetIds.has(id)) {
          throw new GatewayError(404, {
            code: "asset_not_found",
            message: `Referenced asset '${id}' was not found in project '${projectId}'`,
            retryable: false,
            details: { asset_id: id, scene_id: sceneId },
          });
        }
      };

      const currentScene = entry.project.scenes[sceneIndex]!;
      const prevRefs = dedupeOrdered(currentScene.reference_asset_ids ?? []);
      let nextRefs = prevRefs;
      const refsModified = hasRefClear || hasRefReplace || hasRefAdd || hasRefRemove;

      if (hasRefClear) {
        nextRefs = [];
      } else if (hasRefReplace) {
        if (!Array.isArray(request.reference_asset_ids)) {
          throw new GatewayError(400, {
            code: "invalid_reference_asset_ids",
            message: "reference_asset_ids must be an array",
            retryable: false,
          });
        }
        const validated: string[] = [];
        for (const rawId of request.reference_asset_ids) {
          const id = validateAssetIdFormat(rawId);
          assertProjectAssetOwned(id);
          validated.push(id);
        }
        nextRefs = dedupeOrdered(validated);
      } else if (hasRefAdd || hasRefRemove) {
        if (hasRefAdd && !Array.isArray(request.add_reference_asset_ids)) {
          throw new GatewayError(400, {
            code: "invalid_reference_asset_ids",
            message: "add_reference_asset_ids must be an array",
            retryable: false,
          });
        }
        if (hasRefRemove && !Array.isArray(request.remove_reference_asset_ids)) {
          throw new GatewayError(400, {
            code: "invalid_reference_asset_ids",
            message: "remove_reference_asset_ids must be an array",
            retryable: false,
          });
        }
        const addIds = (request.add_reference_asset_ids ?? []).map((rawId) => {
          const id = validateAssetIdFormat(rawId);
          assertProjectAssetOwned(id);
          return id;
        });
        const removeIds = (request.remove_reference_asset_ids ?? []).map(validateAssetIdFormat);
        const removeSet = new Set(removeIds);
        for (const id of addIds) {
          if (removeSet.has(id)) {
            throw new GatewayError(400, {
              code: "conflicting_reference_operations",
              message: `Asset '${id}' cannot appear in both add_reference_asset_ids and remove_reference_asset_ids`,
              retryable: false,
              details: { asset_id: id, scene_id: sceneId },
            });
          }
        }
        nextRefs = dedupeOrdered([
          ...prevRefs.filter((id) => !removeSet.has(id)),
          ...addIds,
        ]);
      }

      if (refsModified) {
        const maxRefs = entry.project.studio_type === "ingredients" ? 5 : 2;
        if (nextRefs.length > maxRefs) {
          throw new GatewayError(400, {
            code: "reference_asset_limit_exceeded",
            message: `Reference asset count (${nextRefs.length}) exceeds limit (${maxRefs}) for studio_type '${entry.project.studio_type ?? "start_end_frames"}'`,
            retryable: false,
            details: {
              max_reference_assets: maxRefs,
              received_count: nextRefs.length,
              scene_id: sceneId,
            },
          });
        }
      }

      const changedFields: ReviseChangedField[] = [];
      const updatedScene: StoryboardScene = structuredClone(currentScene);

      if (nextStartPrompt !== undefined && nextStartPrompt !== currentScene.start_prompt) {
        updatedScene.start_prompt = nextStartPrompt;
        changedFields.push("start_prompt");
      }
      if (nextEndPrompt !== undefined && nextEndPrompt !== currentScene.end_prompt) {
        updatedScene.end_prompt = nextEndPrompt;
        changedFields.push("end_prompt");
      }
      if (nextVideoPrompt !== undefined && nextVideoPrompt !== currentScene.video_prompt) {
        updatedScene.video_prompt = nextVideoPrompt;
        changedFields.push("video_prompt");
      }
      if (nextDurationSeconds !== undefined && nextDurationSeconds !== currentScene.duration_seconds) {
        updatedScene.duration_seconds = nextDurationSeconds;
        changedFields.push("duration_seconds");
      }
      if (nextContinuityNotes !== undefined) {
        const prevNotes = currentScene.editorial_trim_notes ?? "";
        if (nextContinuityNotes !== prevNotes) {
          if (nextContinuityNotes.length > 0) {
            updatedScene.editorial_trim_notes = nextContinuityNotes;
          } else {
            delete updatedScene.editorial_trim_notes;
          }
          changedFields.push("continuity_notes");
        }
      }
      if (refsModified && !arraysEqual(prevRefs, nextRefs)) {
        updatedScene.reference_asset_ids = nextRefs;
        changedFields.push("reference_asset_ids");
      }

      const nodesSet = new Set<NodeType>();
      for (const field of changedFields) {
        if (field === "start_prompt") {
          nodesSet.add("start");
          nodesSet.add("end");
          nodesSet.add("video");
        } else if (field === "end_prompt") {
          nodesSet.add("end");
          nodesSet.add("video");
        } else if (field === "video_prompt" || field === "duration_seconds") {
          nodesSet.add("video");
        } else if (field === "reference_asset_ids") {
          if (entry.project.studio_type !== "ingredients") {
            nodesSet.add("start");
            nodesSet.add("end");
          }
          nodesSet.add("video");
        }
      }
      const nodesToRetry = (["start", "end", "video"] as NodeType[]).filter((n) => nodesSet.has(n));

      if (changedFields.length > 0) {
        const now = new Date().toISOString();
        entry.project.scenes[sceneIndex] = updatedScene;
        entry.project.state_revision += 1;
        entry.project.storyboard_revision += 1;
        entry.project.updated_at = now;
        entry.totalDurationSeconds = entry.project.scenes.reduce(
          (sum, s) => sum + s.duration_seconds,
          0,
        );
        await this.saveState(state);
      }

      const totalDurationSeconds = entry.project.scenes.reduce(
        (sum, s) => sum + s.duration_seconds,
        0,
      );

      return {
        project_id: projectId,
        scene_id: sceneId,
        scene: structuredClone(entry.project.scenes[sceneIndex]!),
        storyboard_revision: entry.project.storyboard_revision,
        state_revision: entry.project.state_revision,
        total_duration_seconds: totalDurationSeconds,
        changed_fields: changedFields,
        nodes_to_retry: nodesToRetry,
        updated_at: entry.project.updated_at,
      };
    });
  }

  async createJob(
    projectId: string,
    request: CreateJobRequest,
    idempotencyKey: string,
  ): Promise<GatewayJob> {
    return this.withStateLock(async () => {
    if (!idempotencyKey?.trim()) {
      throw new GatewayError(400, {
        code: "missing_idempotency_key",
        message: "Idempotency-Key header is required for POST /jobs",
        retryable: false,
      });
    }

    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    const scope = `POST:/projects/${projectId}/jobs`;
    const replayed = this.lookupIdempotency<GatewayJob>(
      state,
      scope,
      idempotencyKey,
      request,
    );
    if (replayed) {
      return replayed;
    }

    if (entry.project.orchestrator !== "desk") {
      throw new GatewayError(409, {
        code: "orchestrator_conflict",
        message: `Project orchestrator is '${entry.project.orchestrator}'; switch to 'desk' before enqueuing Desk jobs`,
        retryable: false,
      });
    }

    const scene = entry.project.scenes.find((s) => s.id === request.scene_id);
    if (entry.project.scenes.length > 0 && !scene) {
      throw new GatewayError(422, {
        code: "unknown_scene",
        message: `Scene '${request.scene_id}' does not exist in project storyboard`,
        retryable: false,
      });
    }

    for (const refId of request.reference_asset_ids ?? []) {
      if (!entry.assets[refId]) {
        throw new GatewayError(422, {
          code: "unknown_reference_asset",
          message: `Reference asset '${refId}' not found in project '${projectId}'`,
          retryable: false,
        });
      }
    }

    if (
      request.job_type === "video" &&
      request.video_mode === "frames" &&
      (scene?.start_frame?.asset_id || scene?.end_frame?.asset_id)
    ) {
      const startId = scene?.start_frame?.asset_id;
      const endId = scene?.end_frame?.asset_id;
      const refs = request.reference_asset_ids ?? [];
      if (
        refs.length !== 2 ||
        (startId && refs[0] !== startId) ||
        (endId && refs[1] !== endId)
      ) {
        throw new GatewayError(422, {
          code: "invalid_input",
          message: "video_mode='frames' requires reference_asset_ids to match approved [start_frame, end_frame]",
          retryable: false,
        });
      }
    }

    const existingSameTarget = Object.values(entry.jobs).find(
      (j) =>
        j.scene_id === request.scene_id &&
        j.node_type === request.node_type &&
        (j.status === "queued" || j.status === "running"),
    );
    if (existingSameTarget && !request.top_up) {
      throw new GatewayError(409, {
        code: "scene_job_active",
        message: `An active job already exists for ${request.scene_id}:${request.node_type}`,
        retryable: false,
      });
    }

    const excludeIds = request.exclude_agent_ids ?? [];
    if (request.preferred_agent && excludeIds.includes(request.preferred_agent)) {
      throw new GatewayError(422, {
        code: "invalid_input",
        message: `preferred_agent '${request.preferred_agent}' cannot also be in exclude_agent_ids`,
        retryable: false,
      });
    }

    const now = new Date().toISOString();
    const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const agents = state.agents ?? (this.initialAgents ? structuredClone(this.initialAgents) : structuredClone(DEFAULT_AGENTS));
    state.agents = agents;
    const projectAgents = resolveProjectAgents(agents, entry.project.muse_recipients);
    const chosenAgent = this.selectEligibleAgent(
      projectAgents,
      request.job_type,
      request.preferred_agent,
      excludeIds,
    );
    if (!chosenAgent) {
      throw new GatewayError(422, {
        code: "no_eligible_agent",
        message: `No eligible live '${request.job_type}' agent available`,
        retryable: true,
      });
    }
    const assignedAgent = { id: chosenAgent.id, name: chosenAgent.name };

    const qualityTier: QualityTier = entry.project.production_config?.quality_tier ?? "fast";
    const qaMode: QaMode = entry.project.production_config?.qa_mode ?? defaultQaModeForTier(qualityTier);
    const reviewCandidates =
      request.review_candidates !== undefined
        ? request.review_candidates === true
        : qaMode !== "none";
    const capableForKind = projectAgents.filter((a) => a.capabilities.includes(request.job_type)).length;
    const requiredMinWorkers = qualityTier === "strict" ? computeStrictMinWorkers(capableForKind) : 1;

    let effectiveCount =
      request.count ??
      (request.job_type === "video"
        ? entry.project.production_config?.video_count ?? 1
        : entry.project.production_config?.image_count ?? (reviewCandidates ? 4 : 1));
    if (qualityTier === "strict" && request.count === undefined) {
      effectiveCount = Math.max(effectiveCount, requiredMinWorkers);
    }

    const distinctWorkerIds: string[] = [chosenAgent.id];
    for (let slot = 1; slot < effectiveCount; slot += 1) {
      const nextDistinct = this.selectEligibleAgent(
        projectAgents,
        request.job_type,
        undefined,
        [...excludeIds, ...distinctWorkerIds],
      );
      if (!nextDistinct) break;
      distinctWorkerIds.push(nextDistinct.id);
    }

    const initialQuality = computeQualityFields(
      "queued",
      qualityTier,
      0,
      requiredMinWorkers,
    );

    const job: GatewayJob = {
      id: jobId,
      project_id: projectId,
      scene_id: request.scene_id,
      job_type: request.job_type,
      node_type: request.node_type,
      status: "queued",
      idempotency_key: idempotencyKey,
      asset_ids: [],
      ...(reviewCandidates
        ? { review_candidates: true, worker_count: effectiveCount }
        : effectiveCount > 1
          ? { worker_count: effectiveCount }
          : {}),
      ...(request.top_up ? { top_up: true } : {}),
      quality_tier: qualityTier,
      qa_mode: qaMode,
      distinct_worker_count: initialQuality.distinct_worker_count,
      required_min_workers: initialQuality.required_min_workers,
      quality_threshold_met: initialQuality.quality_threshold_met,
      ...(initialQuality.quality_warning ? { quality_warning: initialQuality.quality_warning } : {}),
      error_code: null,
      error_message: null,
      retryable: false,
      cancel_requested: false,
      assigned_agent: assignedAgent,
      created_at: now,
      updated_at: now,
      started_at: null,
      completed_at: null,
    };

    entry.jobs[jobId] = job;
    entry.jobMeta[jobId] = {
      pollCount: 0,
      durationSeconds: request.duration_seconds ?? scene?.duration_seconds ?? 8,
      enqueuedStateRevision: entry.project.state_revision,
      excludeAgentIds: [...excludeIds],
      triedAgentIds: [chosenAgent.id],
      failoverCount: 0,
      preferredAgent: request.preferred_agent,
      distinctWorkerIds,
      requiredMinWorkers,
    };
    this.storeIdempotency(state, scope, idempotencyKey, request, jobId, job);

    const shouldDrop = this.consumeDropFlag(state);
    await this.saveState(state);
    if (shouldDrop) {
      throw new GatewayError(503, {
        code: "simulated_connection_drop",
        message: "Simulated transport drop after gateway accepted 202 job",
        retryable: true,
      });
    }

    return structuredClone(job);
    });
  }

  async listJobs(
    projectId: string,
    query?: ListJobsQuery,
  ): Promise<JobListResponse> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    let items = Object.values(entry.jobs);
    if (query?.scene_id) {
      items = items.filter((j) => j.scene_id === query.scene_id);
    }
    if (query?.status) {
      items = items.filter((j) => j.status === query.status);
    }
    items.sort((a, b) => a.created_at.localeCompare(b.created_at));

    const page = paginateItems(items, query?.limit, query?.cursor);
    return {
      items: structuredClone(page.items),
      next_cursor: page.nextCursor,
      has_more: page.hasMore,
    };
  }

  async getJob(projectId: string, jobId: string): Promise<GatewayJob> {
    return this.withStateLock(async () => {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const job = entry.jobs[jobId];
    if (!job) {
      throw new GatewayError(404, {
        code: "job_not_found",
        message: `Job '${jobId}' not found in project '${projectId}'`,
        retryable: false,
      });
    }

    if (job.status === "queued" || job.status === "running") {
      await this.advanceJobLifecycle(state, entry, job);
      await this.saveState(state);
    }

    return structuredClone(job);
    });
  }

  async selectFrame(projectId: string, jobId: string, assetId: string): Promise<void> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const job = entry.jobs[jobId];
    if (!job) {
      throw new GatewayError(404, { code: "frame_candidate_not_found", message: "Frame candidate not found", retryable: false });
    }
    if (job.status === "queued" || job.status === "running") {
      await this.advanceJobLifecycle(state, entry, job);
    }
    if ((job.status !== "succeeded" && job.status !== "running") || (!job.review_candidates && !(job.node_type !== "video" && job.asset_ids.length > 1)) || !job.asset_ids.includes(assetId)) {
      throw new GatewayError(404, { code: "frame_candidate_not_found", message: "Frame candidate not found", retryable: false });
    }
    const targetJobsAsc = Object.values(entry.jobs)
      .filter((j) => j.scene_id === job.scene_id && j.node_type === job.node_type)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    let roundStartIdx = 0;
    for (let i = targetJobsAsc.length - 1; i >= 0; i -= 1) {
      const row = targetJobsAsc[i]!;
      if (row.status === "failed" || row.status === "cancelled" || row.phase === "rejected") {
        roundStartIdx = i + 1;
        break;
      }
      if (i > 0 && !row.top_up) {
        roundStartIdx = i;
        break;
      }
    }
    const roundJobs = targetJobsAsc.slice(roundStartIdx).filter((j) => j.review_candidates || (j.node_type !== "video" && (j.worker_count ?? j.asset_ids.length) > 1));
    const inCurrentRound = roundJobs.some((j) => j.id === job.id);

    const mockScene = entry.project.scenes.find((s) => s.id === job.scene_id);
    const approvedRev = entry.selectedStateRevisions?.[job.scene_id]?.[job.node_type];
    const enqueuedRev = entry.jobMeta[job.id]?.enqueuedStateRevision ?? 0;
    if (approvedRev !== undefined && enqueuedRev < approvedRev) {
      throw new GatewayError(409, {
        code: "frame_candidate_stale",
        message: "Candidate belongs to a round prior to keyframe approval.",
        retryable: false,
      });
    }
    const nodeRefKey =
      job.node_type === "start" ? "start_frame" : job.node_type === "end" ? "end_frame" : "video";
    const existingRef = mockScene?.[nodeRefKey];
    const existingAssetId = existingRef?.asset_id ?? null;
    const selectedRoundSet = new Set(
      existingRef?.selected_round_job_ids ?? (existingRef?.selected_job_id ? [existingRef.selected_job_id] : []),
    );

    if (
      existingAssetId === assetId &&
      (!existingRef?.selected_job_id || selectedRoundSet.has(job.id) || inCurrentRound)
    ) {
      return;
    }

    if (!inCurrentRound) {
      throw new GatewayError(409, {
        code: "frame_candidate_stale",
        message: "Candidate belongs to a superseded, cancelled, failed, or rejected round.",
        retryable: false,
      });
    }

    if (existingAssetId && existingAssetId !== assetId) {
      const inSameApprovedRound =
        selectedRoundSet.size > 0
          ? roundJobs.some((r) => selectedRoundSet.has(r.id))
          : roundJobs.some((r) => r.asset_ids.includes(existingAssetId));
      if (inSameApprovedRound) {
        throw new GatewayError(409, {
          code: "frame_already_selected",
          message: "This node already has an approved asset.",
          retryable: false,
        });
      }
    }

    if (roundJobs.some((j) => j.status === "running" || j.status === "queued")) {
      const expectedCount = roundJobs.reduce((sum, j) => sum + (j.worker_count ?? 1), 0);
      const uniqueAssets = new Set(roundJobs.flatMap((j) => j.asset_ids));
      if (uniqueAssets.size * 3 <= expectedCount * 2) {
        throw new GatewayError(409, {
          code: "early_selection_threshold_not_met",
          message: `Cannot select early while round is active: received ${uniqueAssets.size}/${expectedCount} (requires > 2/3).`,
          retryable: false,
        });
      }
    }

    const now = new Date().toISOString();
    const chosenAsset = entry.assets[assetId];
    const roundJobIds = roundJobs.map((j) => j.id);
    if (mockScene) {
      const nextRef = {
        asset_id: assetId,
        file_path: chosenAsset?.content_url ?? null,
        selected_job_id: job.id,
        selected_round_job_ids: roundJobIds,
      };
      if (job.node_type === "start") {
        mockScene.start_frame = nextRef;
      } else if (job.node_type === "end") {
        mockScene.end_frame = nextRef;
      } else {
        mockScene.video = nextRef;
      }

      if (existingAssetId && existingAssetId !== assetId) {
        const isIngredients = entry.project.studio_type === "ingredients";
        const resetNodes = new Set<NodeType>(
          job.node_type === "start" && !isIngredients
            ? ["end", "video"]
            : job.node_type === "end"
              ? ["video"]
              : [],
        );
        if (resetNodes.has("end")) {
          mockScene.end_frame = { asset_id: null, file_path: null };
        }
        if (resetNodes.has("video")) {
          mockScene.video = { asset_id: null, file_path: null };
        }
        for (const other of Object.values(entry.jobs)) {
          if (
            other.scene_id === job.scene_id &&
            resetNodes.has(other.node_type) &&
            (other.status === "queued" || other.status === "running")
          ) {
            other.status = "cancelled";
            other.error_code = "cancelled_by_owner";
            other.error_message = "Reset after upstream candidate change";
            other.completed_at = now;
            other.updated_at = now;
          }
        }
      }
    }

    if (job.status === "running") {
      job.status = "succeeded";
      job.completed_at = now;
      job.updated_at = now;
    }
    for (const other of Object.values(entry.jobs)) {
      if (other.id !== job.id && other.scene_id === job.scene_id && other.node_type === job.node_type &&
          (other.status === "queued" || other.status === "running")) {
        other.status = "cancelled";
        other.error_code = "cancelled_by_owner";
        other.error_message = "Superseded by candidate selection";
        other.completed_at = now;
        other.updated_at = now;
      }
    }
    await this.saveState(state);
  }

  async cancelJob(projectId: string, jobId: string): Promise<GatewayJob> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const job = entry.jobs[jobId];
    if (!job) {
      throw new GatewayError(404, {
        code: "job_not_found",
        message: `Job '${jobId}' not found in project '${projectId}'`,
        retryable: false,
      });
    }

    const now = new Date().toISOString();
    job.cancel_requested = true;
    if (job.status === "queued" || job.status === "running") {
      job.status = "cancelled";
      job.error_code = "cancelled_by_owner";
      job.error_message = "Job cancelled upon owner request";
      job.retryable = true;
      job.completed_at = now;
      applyJobQualityFields(job, entry, 0);
    }
    job.updated_at = now;

    await this.saveState(state);
    return structuredClone(job);
  }

  async listAssets(
    projectId: string,
    query?: ListAssetsQuery,
  ): Promise<AssetListResponse> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    let items = Object.values(entry.assets);
    if (query?.scene_id) {
      items = items.filter((a) => a.scene_id === query.scene_id);
    }
    if (query?.kind) {
      items = items.filter((a) => a.kind === query.kind);
    }
    items.sort((a, b) => a.created_at.localeCompare(b.created_at));

    const page = paginateItems(items, query?.limit, query?.cursor);
    return {
      items: structuredClone(page.items),
      next_cursor: page.nextCursor,
      has_more: page.hasMore,
    };
  }

  async uploadAsset(
    projectId: string,
    request: UploadAssetRequest,
    idempotencyKey?: string,
  ): Promise<GatewayAsset> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    const scope = `POST:/projects/${projectId}/assets`;
    const idempotencyFingerprint = {
      ...request,
      expected_revision: undefined,
    };
    if (idempotencyKey) {
      const replayed = this.lookupIdempotency<GatewayAsset>(
        state,
        scope,
        idempotencyKey,
        idempotencyFingerprint,
      );
      if (replayed) return replayed;
    }

    const bytes = Buffer.from(request.content_base64, "base64");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (request.sha256 && request.sha256.toLowerCase() !== sha256.toLowerCase()) {
      throw new GatewayError(422, {
        code: "checksum_mismatch",
        message: `Uploaded asset SHA-256 mismatch: expected ${request.sha256}, computed ${sha256}`,
        retryable: false,
      });
    }

    const assetId = `asset_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const targetKey = request.target_key?.trim() || undefined;
    let targetSceneIndex: number | undefined;
    let targetFrameNode: "startFrame" | "endFrame" | undefined;
    if (targetKey) {
      if (request.kind !== "reference") {
        throw new GatewayError(400, {
          code: "invalid_asset_kind",
          message: "X-Target-Key requires kind 'reference'.",
          retryable: false,
        });
      }
      const match = /^(\d+):(startFrame|endFrame)$/.exec(targetKey);
      if (!match) {
        throw new GatewayError(400, {
          code: "invalid_target_key",
          message: `Invalid target_key '${targetKey}'. Expected '<sceneIndex>:startFrame' or '<sceneIndex>:endFrame'.`,
          retryable: false,
        });
      }
      targetSceneIndex = Number.parseInt(match[1]!, 10);
      targetFrameNode = match[2] as "startFrame" | "endFrame";
      const targetScene = entry.project.scenes[targetSceneIndex];
      if (!targetScene) {
        throw new GatewayError(404, {
          code: "scene_not_found",
          message: `Scene index ${targetSceneIndex} not found in project '${projectId}'.`,
          retryable: false,
        });
      }
      if (request.scene_id && targetScene.id !== request.scene_id) {
        throw new GatewayError(409, {
          code: "scene_target_mismatch",
          message: `Target key '${targetKey}' points to scene '${targetScene.id}', expected '${request.scene_id}'.`,
          retryable: false,
        });
      }
      if (
        request.expected_revision !== undefined &&
        entry.project.state_revision !== request.expected_revision
      ) {
        throw new GatewayError(409, {
          code: "revision_conflict",
          message: `Expected state_revision ${request.expected_revision}, got ${entry.project.state_revision}.`,
          retryable: true,
        });
      }
    }

    await this.writeBlob(assetId, bytes);

    const now = new Date().toISOString();
    let stateRevision: number | undefined;
    if (targetKey && targetSceneIndex !== undefined && targetFrameNode) {
      const targetScene = entry.project.scenes[targetSceneIndex]!;
      const frameRef = {
        asset_id: assetId,
        file_path: `gw://${assetId}/${request.filename}`,
      };
      if (targetFrameNode === "startFrame") {
        targetScene.start_frame = frameRef;
      } else {
        targetScene.end_frame = frameRef;
      }
      entry.project.state_revision += 1;
      entry.project.updated_at = now;
      stateRevision = entry.project.state_revision;
    }

    const asset: GatewayAsset = {
      id: assetId,
      project_id: projectId,
      scene_id: request.scene_id ?? null,
      job_id: request.job_id ?? null,
      kind: request.kind,
      filename: request.filename,
      content_type: request.content_type,
      size_bytes: bytes.byteLength,
      sha256,
      is_export: Boolean(request.is_export),
      content_url: `/api/desk/v1/projects/${projectId}/assets/${assetId}/content`,
      metadata: request.metadata,
      created_at: now,
      ...(targetKey ? { target_key: targetKey } : {}),
      ...(stateRevision !== undefined ? { state_revision: stateRevision } : {}),
    };

    entry.assets[assetId] = asset;
    if (idempotencyKey) {
      this.storeIdempotency(state, scope, idempotencyKey, idempotencyFingerprint, assetId, asset);
    }
    await this.saveState(state);
    return structuredClone(asset);
  }

  async getAsset(projectId: string, assetId: string): Promise<GatewayAsset> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const asset = entry.assets[assetId];
    if (!asset) {
      throw new GatewayError(404, {
        code: "asset_not_found",
        message: `Asset '${assetId}' not found in project '${projectId}'`,
        retryable: false,
      });
    }
    return structuredClone(asset);
  }

  async downloadAssetContent(
    projectId: string,
    assetId: string,
  ): Promise<DownloadedAssetContent> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const asset = entry.assets[assetId];
    if (!asset) {
      throw new GatewayError(404, {
        code: "asset_not_found",
        message: `Asset '${assetId}' not found in project '${projectId}'`,
        retryable: false,
      });
    }

    const data = await this.readBlob(assetId);
    return {
      data,
      contentType: asset.content_type,
      sha256: asset.sha256,
      filename: asset.filename,
    };
  }

  async listGroups(projectId: string): Promise<GroupListResponse> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    return { items: structuredClone(Object.values(entry.groups)) };
  }

  async createGroup(
    projectId: string,
    request: CreateGroupRequest,
    idempotencyKey?: string,
  ): Promise<GatewayGroup> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);

    const scope = `POST:/projects/${projectId}/groups`;
    if (idempotencyKey) {
      const replayed = this.lookupIdempotency<GatewayGroup>(
        state,
        scope,
        idempotencyKey,
        request,
      );
      if (replayed) return replayed;
    }

    assertNeutralMembers(request.members);

    const now = new Date().toISOString();
    const groupId = `grp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const group: GatewayGroup = {
      id: groupId,
      project_id: projectId,
      name: request.name.trim(),
      system_prompt:
        request.system_prompt ??
        "Collaborate concisely on project deliverables. Address at most one agent with @Name when passing work.",
      members: structuredClone(request.members),
      created_at: now,
      updated_at: now,
    };

    entry.groups[groupId] = group;
    entry.messagesByGroup[groupId] = [];
    entry.project.group_id = groupId;
    entry.project.updated_at = now;

    if (idempotencyKey) {
      this.storeIdempotency(state, scope, idempotencyKey, request, groupId, group);
    }
    await this.saveState(state);
    return structuredClone(group);
  }

  async getGroup(projectId: string, groupId: string): Promise<GatewayGroup> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const group = this.requireGroup(entry, groupId);
    return structuredClone(group);
  }

  async updateGroup(
    projectId: string,
    groupId: string,
    request: UpdateGroupRequest,
  ): Promise<GatewayGroup> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const group = this.requireGroup(entry, groupId);

    if (request.members) {
      assertNeutralMembers(request.members);
      group.members = structuredClone(request.members);
    }
    if (request.name !== undefined) group.name = request.name.trim();
    if (request.system_prompt !== undefined) {
      group.system_prompt = request.system_prompt;
    }
    group.updated_at = new Date().toISOString();

    await this.saveState(state);
    return structuredClone(group);
  }

  async listGroupMessages(
    projectId: string,
    groupId: string,
    query?: ListGroupMessagesQuery,
  ): Promise<GroupMessagesPage> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    this.requireGroup(entry, groupId);

    const history = entry.messagesByGroup[groupId] ?? [];
    const limit = Math.min(Math.max(query?.limit ?? 50, 1), 100);
    const beforeCursor = query?.before_id ?? query?.before;

    let slice = history;
    if (query?.after) {
      const idx = history.findIndex((m) => m.id === query.after);
      slice = idx >= 0 ? history.slice(idx + 1) : history;
    } else if (beforeCursor) {
      const idx = history.findIndex(
        (m) => m.id === beforeCursor || m.created_at === beforeCursor,
      );
      slice = idx >= 0 ? history.slice(0, idx) : history;
    }

    const hasMore = slice.length > limit;
    const items = beforeCursor
      ? slice.slice(Math.max(0, slice.length - limit))
      : slice.slice(0, limit);
    const nextCursor = hasMore
      ? beforeCursor
        ? (items[0]?.id ?? null)
        : (items[items.length - 1]?.id ?? null)
      : null;

    return {
      items: structuredClone(items),
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  }

  async postGroupMessage(
    projectId: string,
    groupId: string,
    request: PostGroupMessageRequest,
    idempotencyKey?: string,
  ): Promise<PostGroupMessageResponse> {
    const state = await this.loadState();
    const entry = this.requireProject(state, projectId);
    const group = this.requireGroup(entry, groupId);

    const scope = `POST:/projects/${projectId}/groups/${groupId}/messages`;
    if (idempotencyKey) {
      const replayed = this.lookupIdempotency<PostGroupMessageResponse>(
        state,
        scope,
        idempotencyKey,
        request,
      );
      if (replayed) return replayed;
    }

    const senderKind = request.sender_kind ?? "owner";
    const senderName =
      request.sender_name?.trim() || (senderKind === "owner" ? "Owner" : "Agent");

    const parsed = parseGroupMentions(
      request.content,
      group.members,
      senderKind,
      senderName,
    );

    const now = new Date().toISOString();
    const msgId = `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const message: GroupMessage = {
      id: msgId,
      group_id: groupId,
      project_id: projectId,
      sender_kind: senderKind,
      sender_name: senderName,
      content: request.content,
      mentions: parsed.mentionNames,
      dispatched_to: parsed.targets.map((t) => t.id),
      reference_asset_ids: [...(request.reference_asset_ids ?? [])],
      created_at: now,
    };

    const messages = entry.messagesByGroup[groupId] ?? [];
    messages.push(message);

    const replies: GroupMessage[] = [];
    for (const target of parsed.targets) {
      const reply: GroupMessage = {
        id: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        group_id: groupId,
        project_id: projectId,
        sender_kind: "agent",
        sender_name: target.name,
        content: `Acknowledged by ${target.name} (${target.role ?? "agent"}) for project '${entry.project.name}'. Ready to proceed with the requested action.`,
        mentions: [],
        dispatched_to: [],
        reference_asset_ids: [],
        created_at: new Date(Date.now() + replies.length + 1).toISOString(),
      };
      messages.push(reply);
      replies.push(reply);
    }

    entry.messagesByGroup[groupId] = messages;

    const response: PostGroupMessageResponse = {
      message,
      woken_agents: parsed.targets.map((t) => t.id),
      replies,
    };

    if (idempotencyKey) {
      this.storeIdempotency(state, scope, idempotencyKey, request, msgId, response);
    }

    await this.saveState(state);
    return structuredClone(response);
  }

  // -------------------------------------------------------------------------
  // Internal State & Lifecycle Helpers
  // -------------------------------------------------------------------------

  private async advanceJobLifecycle(
    state: MockPersistedState,
    entry: MockProjectState,
    job: GatewayJob,
  ): Promise<void> {
    const meta = entry.jobMeta[job.id] ?? { pollCount: 0, durationSeconds: 8 };
    meta.pollCount += 1;
    entry.jobMeta[job.id] = meta;

    const now = new Date().toISOString();
    const activeDistinctCount =
      meta.distinctWorkerIds?.length ?? (job.assigned_agent ? 1 : 0);
    if (job.status === "queued") {
      job.status = "running";
      job.started_at = job.started_at ?? now;
      job.updated_at = now;
      applyJobQualityFields(job, entry, activeDistinctCount);
      if (meta.pollCount < this.pollsToComplete) {
        return;
      }
    }

    if (meta.pollCount < this.pollsToComplete) {
      applyJobQualityFields(job, entry, activeDistinctCount);
      return;
    }

    // Check agent-level failure rules with Gateway-side failover & cooldown
    const currentAgentId = job.assigned_agent?.id;
    const agentRule = currentAgentId ? state.agentFailureRules?.[currentAgentId] : undefined;
    if (agentRule && (agentRule.remainingFailures ?? 0) > 0 && currentAgentId) {
      agentRule.remainingFailures = Math.max(0, (agentRule.remainingFailures ?? 1) - 1);
      if (agentRule.remainingFailures === 0 && state.agentFailureRules) {
        delete state.agentFailureRules[currentAgentId];
      }

      const isNonRetryablePolicyOrInput =
        !agentRule.retryable ||
        agentRule.errorCode === "content_policy_rejected" ||
        agentRule.errorCode === "invalid_input";

      if (isNonRetryablePolicyOrInput) {
        job.status = "failed";
        job.error_code = agentRule.errorCode;
        job.error_message = agentRule.errorMessage;
        job.retryable = false;
        job.completed_at = now;
        job.updated_at = now;
        applyJobQualityFields(job, entry, 0);
        return;
      }

      // Transient worker/infra failure: put failed agent in cooldown and failover if eligible
      const agents = state.agents ?? structuredClone(this.initialAgents ?? DEFAULT_AGENTS);
      state.agents = agents;
      const failedAgent = agents.find((a) => a.id === currentAgentId);
      if (failedAgent) {
        failedAgent.consecutiveFailures = (failedAgent.consecutiveFailures ?? 0) + 1;
        failedAgent.cooldownUntil = new Date(Date.now() + 60_000).toISOString();
      }

      const tried = new Set([...(meta.excludeAgentIds ?? []), ...(meta.triedAgentIds ?? [])]);
      const nextAgent =
        (meta.failoverCount ?? 0) < 2
          ? this.selectEligibleAgent(
              agents,
              job.job_type,
              meta.preferredAgent,
              Array.from(tried),
            )
          : null;

      if (nextAgent) {
        meta.failoverCount = (meta.failoverCount ?? 0) + 1;
        meta.triedAgentIds = [...(meta.triedAgentIds ?? []), nextAgent.id];
        if (meta.distinctWorkerIds) {
          meta.distinctWorkerIds = dedupeOrdered(
            meta.distinctWorkerIds.map((id) => (id === currentAgentId ? nextAgent.id : id)),
          );
        }
        job.assigned_agent = { id: nextAgent.id, name: nextAgent.name };
        job.updated_at = now;
        // Re-check if the newly assigned agent also has a failure rule
        const nextRule = state.agentFailureRules?.[nextAgent.id];
        if (nextRule && (nextRule.remainingFailures ?? 0) > 0) {
          nextRule.remainingFailures = Math.max(0, (nextRule.remainingFailures ?? 1) - 1);
          if (nextRule.remainingFailures === 0 && state.agentFailureRules) {
            delete state.agentFailureRules[nextAgent.id];
          }
          job.status = "failed";
          job.error_code = nextRule.errorCode;
          job.error_message = nextRule.errorMessage;
          job.retryable = nextRule.retryable;
          job.completed_at = now;
          job.updated_at = now;
          applyJobQualityFields(job, entry, 0);
          return;
        }
      } else {
        job.status = "failed";
        job.error_code = agentRule.errorCode;
        job.error_message = agentRule.errorMessage;
        job.retryable = agentRule.retryable;
        job.completed_at = now;
        job.updated_at = now;
        applyJobQualityFields(job, entry, 0);
        return;
      }
    }

    // Check failure hooks (`sceneId:nodeType` then `sceneId:jobType`)
    const ruleKey = [`${job.scene_id}:${job.node_type}`, `${job.scene_id}:${job.job_type}`].find(
      (k) => {
        const rule = state.failureRules[k];
        return rule && (rule.remainingFailures ?? 0) > 0;
      },
    );

    if (ruleKey) {
      const rule = state.failureRules[ruleKey]!;
      rule.remainingFailures = Math.max(0, (rule.remainingFailures ?? 1) - 1);
      if (rule.remainingFailures === 0) {
        delete state.failureRules[ruleKey];
      }
      job.status = "failed";
      job.error_code = rule.errorCode;
      job.error_message = rule.errorMessage;
      job.retryable = rule.retryable;
      job.completed_at = now;
      job.updated_at = now;
      applyJobQualityFields(job, entry, 0);
      return;
    }

    // Generate synthetic media asset and attach to job
    const isVideo = job.job_type === "video";
    const assetIds: string[] = [];
    for (let index = 0; index < (job.worker_count ?? 1); index += 1) {
      const color = pickMockSceneColor(
        job.review_candidates || (job.worker_count ?? 1) > 1
          ? `${job.scene_id}-${index}`
          : job.scene_id,
      );
      const bytes = isVideo
        ? await synthesizeMockMp4({
            durationSeconds: meta.durationSeconds,
            color,
            useFfmpeg: this.useFfmpeg,
          })
        : await synthesizeMockPng({ color, useFfmpeg: this.useFfmpeg });

      const assetId = `asset_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      await this.writeBlob(assetId, bytes);

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const ext = isVideo ? "mp4" : "png";
      const contentType = isVideo ? "video/mp4" : "image/png";
      const asset: GatewayAsset = {
        id: assetId,
        project_id: job.project_id,
        scene_id: job.scene_id,
        job_id: job.id,
        kind: isVideo ? "video" : "image",
        filename: `${job.scene_id}-${job.node_type}.${ext}`,
        content_type: contentType,
        size_bytes: bytes.byteLength,
        sha256,
        is_export: false,
        content_url: `/api/desk/v1/projects/${job.project_id}/assets/${assetId}/content`,
        metadata: isVideo ? { duration_seconds: meta.durationSeconds } : undefined,
        created_at: now,
      };

      entry.assets[assetId] = asset;
      assetIds.push(assetId);
    }
    job.asset_ids = assetIds;
    job.status = "succeeded";
    job.completed_at = now;
    job.updated_at = now;
    const finalDistinctCount =
      meta.distinctWorkerIds?.length ?? (job.assigned_agent ? 1 : 0);
    applyJobQualityFields(job, entry, finalDistinctCount);

    if (!job.review_candidates && (assetIds.length === 1 || (job.node_type === "video" && assetIds.length >= 1))) {
      const scene = entry.project.scenes.find((s) => s.id === job.scene_id);
      const promotedAssetId = assetIds[0]!;
      const promotedAsset = entry.assets[promotedAssetId];
      if (scene) {
        const ref = {
          asset_id: promotedAssetId,
          file_path: promotedAsset?.content_url ?? null,
          selected_job_id: job.id,
          selected_round_job_ids: [job.id],
        };
        if (job.node_type === "start" && !scene.start_frame?.asset_id) {
          scene.start_frame = ref;
        } else if (job.node_type === "end" && !scene.end_frame?.asset_id) {
          scene.end_frame = ref;
        } else if (job.node_type === "video") {
          scene.video = ref;
        }
      }
    }
  }

  private async loadState(): Promise<MockPersistedState> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as MockPersistedState;
      if (parsed && parsed.version === 1) {
        return parsed;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    return {
      version: 1,
      projects: {},
      idempotency: {},
      dropNextAckCount: 0,
      failureRules: {},
      agentFailureRules: {},
      agents: this.initialAgents ? structuredClone(this.initialAgents) : structuredClone(DEFAULT_AGENTS),
    };
  }

  private selectEligibleAgent(
    agents: MockAgent[],
    capability: "image" | "video",
    preferredAgent: string | undefined,
    excludeAgentIds: string[],
  ): MockAgent | null {
    const excludeSet = new Set(excludeAgentIds);
    const nowMs = Date.now();
    const eligible = agents.filter((a) => {
      if (a.live === false) return false;
      if (!a.capabilities.includes(capability)) return false;
      if (excludeSet.has(a.id)) return false;
      if (a.cooldownUntil && Date.parse(a.cooldownUntil) > nowMs) return false;
      return true;
    });
    if (eligible.length === 0) return null;

    const isNonGmail = (a: MockAgent): number => {
      const email = (a.email ?? "").trim().toLowerCase();
      if (!email) return 1;
      return email.endsWith("@gmail.com") ? 0 : 1;
    };

    eligible.sort((a, b) => {
      const quotaDiff = (b.freeQuota ?? 100) - (a.freeQuota ?? 100);
      if (quotaDiff !== 0) return quotaDiff;

      const emailDiff = isNonGmail(b) - isNonGmail(a);
      if (emailDiff !== 0) return emailDiff;

      const prefDiff =
        (b.id === preferredAgent ? 1 : 0) - (a.id === preferredAgent ? 1 : 0);
      if (prefDiff !== 0) return prefDiff;

      const tokenDiff = (b.extraTokens ?? 0) - (a.extraTokens ?? 0);
      if (tokenDiff !== 0) return tokenDiff;

      const speedDiff = (a.recentSpeedMs ?? 1000) - (b.recentSpeedMs ?? 1000);
      if (speedDiff !== 0) return speedDiff;

      return (b.qaScore ?? 1) - (a.qaScore ?? 1);
    });

    return eligible[0] ?? null;
  }

  private async saveState(state: MockPersistedState): Promise<void> {
    await atomicWriteJson(this.statePath, state);
  }

  private async writeBlob(assetId: string, bytes: Buffer): Promise<void> {
    await mkdir(this.blobDir, { recursive: true });
    await atomicWriteFile(path.join(this.blobDir, `${assetId}.bin`), bytes);
  }

  private async readBlob(assetId: string): Promise<Buffer> {
    return readFile(path.join(this.blobDir, `${assetId}.bin`));
  }

  private requireProject(
    state: MockPersistedState,
    projectId: string,
  ): MockProjectState {
    const entry = state.projects[projectId];
    if (!entry) {
      throw new GatewayError(404, {
        code: "project_not_found",
        message: `Project '${projectId}' was not found`,
        retryable: false,
      });
    }
    return entry;
  }

  private requireGroup(
    entry: MockProjectState,
    groupId: string,
  ): GatewayGroup {
    const group = entry.groups[groupId];
    if (!group) {
      throw new GatewayError(404, {
        code: "group_not_found",
        message: `Group '${groupId}' was not found in project '${entry.project.id}'`,
        retryable: false,
      });
    }
    return group;
  }

  private lookupIdempotency<T>(
    state: MockPersistedState,
    scope: string,
    key: string,
    payload: unknown,
  ): T | null {
    const compositeKey = `${scope}::${key}`;
    const existing = state.idempotency[compositeKey];
    if (!existing) return null;

    const fingerprint = computePayloadFingerprint(payload);
    if (existing.payloadHash !== fingerprint) {
      throw new GatewayError(409, {
        code: "idempotency_conflict",
        message: `Idempotency-Key '${key}' was already used with a different request payload`,
        retryable: false,
        details: {
          idempotency_key: key,
          existing_resource_id: existing.resourceId,
        },
      });
    }
    return structuredClone(existing.response) as T;
  }

  private storeIdempotency(
    state: MockPersistedState,
    scope: string,
    key: string,
    payload: unknown,
    resourceId: string,
    response: unknown,
  ): void {
    const compositeKey = `${scope}::${key}`;
    state.idempotency[compositeKey] = {
      scope,
      key,
      payloadHash: computePayloadFingerprint(payload),
      resourceId,
      response: structuredClone(response),
      createdAt: new Date().toISOString(),
    };
  }

  private consumeDropFlag(state: MockPersistedState): boolean {
    if (state.dropNextAckCount > 0) {
      state.dropNextAckCount -= 1;
      return true;
    }
    return false;
  }
}

const FORBIDDEN_TOPOLOGY_RE = /\b(muses?|bots?|siblings?|fleet)\b/i;

function assertNeutralMembers(members: GroupMember[]): void {
  for (const member of members) {
    if (FORBIDDEN_TOPOLOGY_RE.test(member.name) || (member.role && FORBIDDEN_TOPOLOGY_RE.test(member.role))) {
      throw new GatewayError(422, {
        code: "invalid_member_naming",
        message: "Member names and roles must use neutral 'agent' terminology",
        retryable: false,
      });
    }
  }
}

function parseGroupMentions(
  content: string,
  members: GroupMember[],
  senderKind: "owner" | "agent",
  senderName: string,
): { mentionNames: string[]; targets: GroupMember[] } {
  const lowered = content.toLowerCase();
  const speakerName = senderName.trim().toLowerCase();
  const agents = members
    .filter((m) => m.kind === "agent" && m.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  const isBoundary = (ch: string | undefined): boolean =>
    ch === undefined || !/[a-z0-9_]/.test(ch);

  let wantsAll = false;
  const picked = new Map<string, GroupMember>();

  for (let i = lowered.indexOf("@"); i !== -1; i = lowered.indexOf("@", i + 1)) {
    const rest = lowered.slice(i + 1, i + 65);
    if (rest.startsWith("all") && isBoundary(lowered[i + 4])) {
      if (senderKind === "agent") {
        throw new GatewayError(422, {
          code: "forbidden_mention",
          message: "Agents are not permitted to use @all (owner-only)",
          retryable: false,
        });
      }
      wantsAll = true;
      continue;
    }

    const exact = agents.find(
      (member) =>
        rest.startsWith(member.name.trim().toLowerCase()) &&
        isBoundary(lowered[i + 1 + member.name.trim().length]),
    );
    if (exact && exact.name.trim().toLowerCase() !== speakerName) {
      picked.set(exact.id, exact);
    }
  }

  if (wantsAll) {
    return {
      mentionNames: ["all"],
      targets: agents,
    };
  }

  const targets = [...picked.values()];
  if (senderKind === "agent" && targets.length > 1) {
    // Non-owner speakers tagging >1 agent do not fan out (chain stops)
    return {
      mentionNames: targets.map((t) => t.name),
      targets: [],
    };
  }

  return {
    mentionNames: targets.map((t) => t.name),
    targets,
  };
}

function paginateItems<T extends { id: string }>(
  items: T[],
  limitInput?: number,
  cursor?: string,
): { items: T[]; nextCursor: string | null; hasMore: boolean } {
  const limit = Math.min(Math.max(limitInput ?? 50, 1), 100);
  let startIdx = 0;
  if (cursor) {
    const idx = items.findIndex((item) => item.id === cursor);
    if (idx >= 0) startIdx = idx + 1;
  }
  const sliced = items.slice(startIdx, startIdx + limit);
  const hasMore = startIdx + limit < items.length;
  const nextCursor = hasMore ? (sliced[sliced.length - 1]?.id ?? null) : null;
  return { items: sliced, nextCursor, hasMore };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOCK_ASSET_ID_RE = /^asset_[0-9a-f]{12}$/i;

function isMockValidAssetId(id: string): boolean {
  return UUID_RE.test(id) || MOCK_ASSET_ID_RE.test(id);
}

function dedupeOrdered(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function collectMockProjectAssetIds(entry: MockProjectState): Set<string> {
  const ids = new Set<string>(Object.keys(entry.assets));
  for (const job of Object.values(entry.jobs)) {
    for (const id of job.asset_ids) {
      ids.add(id);
    }
    for (const cand of job.candidates ?? []) {
      const candId = cand.asset_id ?? cand.assetId;
      if (typeof candId === "string" && candId) {
        ids.add(candId);
      }
    }
  }
  for (const scene of entry.project.scenes) {
    if (scene.start_frame?.asset_id) ids.add(scene.start_frame.asset_id);
    if (scene.end_frame?.asset_id) ids.add(scene.end_frame.asset_id);
    if (scene.video?.asset_id) ids.add(scene.video.asset_id);
  }
  return ids;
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

function computeStrictMinWorkers(capableCount: number): number {
  return Math.max(1, Math.ceil(Math.max(0, capableCount) / 2));
}

function resolveProjectAgents(agents: MockAgent[], museRecipients?: string[]): MockAgent[] {
  if (!museRecipients || museRecipients.length === 0) return agents;
  const matched = agents.filter((a) => museRecipients.includes(a.id));
  return matched.length > 0 ? matched : agents;
}

function computeQualityWorkerCounts(agents: MockAgent[]): {
  capableImageCount: number;
  liveImageCount: number;
  capableVideoCount: number;
  liveVideoCount: number;
} {
  const capableImage = agents.filter((a) => a.capabilities.includes("image"));
  const capableVideo = agents.filter((a) => a.capabilities.includes("video"));
  return {
    capableImageCount: capableImage.length,
    liveImageCount: capableImage.filter((a) => a.live !== false).length,
    capableVideoCount: capableVideo.length,
    liveVideoCount: capableVideo.filter((a) => a.live !== false).length,
  };
}

function buildQualityRequirements(
  counts: ReturnType<typeof computeQualityWorkerCounts>,
  tier: QualityTier,
): QualityRequirements {
  const image_min_workers =
    tier === "strict" ? computeStrictMinWorkers(counts.capableImageCount) : 1;
  const video_min_workers =
    tier === "strict" ? computeStrictMinWorkers(counts.capableVideoCount) : 1;
  return {
    capable_image_count: counts.capableImageCount,
    live_image_count: counts.liveImageCount,
    capable_video_count: counts.capableVideoCount,
    live_video_count: counts.liveVideoCount,
    image_min_workers,
    video_min_workers,
    image_threshold_reachable:
      counts.capableImageCount > 0 && counts.liveImageCount >= image_min_workers,
    video_threshold_reachable:
      counts.capableVideoCount > 0 && counts.liveVideoCount >= video_min_workers,
  };
}

function buildMockQualityPresets(agents: MockAgent[]): QualityPresets {
  const counts = computeQualityWorkerCounts(agents);
  const strictImageMin = computeStrictMinWorkers(counts.capableImageCount);
  const strictVideoMin = computeStrictMinWorkers(counts.capableVideoCount);
  const imageReachableBase = counts.capableImageCount > 0 && counts.liveImageCount >= 1;
  const videoReachableBase = counts.capableVideoCount > 0 && counts.liveVideoCount >= 1;
  return {
    question_vi: "anh muốn chất lượng đầu ra thế nào?",
    worker_summary: {
      capable_image_count: counts.capableImageCount,
      live_image_count: counts.liveImageCount,
      capable_video_count: counts.capableVideoCount,
      live_video_count: counts.liveVideoCount,
    },
    tiers: [
      {
        tier: "fast",
        label_vi: "Tạo video ra dùng luôn, khỏi kiểm tra",
        image_count: 4,
        video_count: 1,
        qa_mode: "none",
        review_candidates: false,
        image_min_workers: 1,
        video_min_workers: 1,
        image_threshold_reachable: imageReachableBase,
        video_threshold_reachable: videoReachableBase,
      },
      {
        tier: "balanced",
        label_vi: "Kiểm tra kỹ kỹ 1 tí",
        image_count: 8,
        video_count: 4,
        qa_mode: "careful",
        review_candidates: true,
        image_min_workers: 1,
        video_min_workers: 1,
        image_threshold_reachable: imageReachableBase,
        video_threshold_reachable: videoReachableBase,
      },
      {
        tier: "strict",
        label_vi: "Kiểm tra gắt gao, đảm bảo chất lượng đầu ra tuyệt phẩm",
        image_count: strictImageMin,
        video_count: strictVideoMin,
        qa_mode: "strict",
        review_candidates: true,
        min_qa_pass_score: 85,
        image_min_workers: strictImageMin,
        video_min_workers: strictVideoMin,
        image_threshold_reachable:
          counts.capableImageCount > 0 && counts.liveImageCount >= strictImageMin,
        video_threshold_reachable:
          counts.capableVideoCount > 0 && counts.liveVideoCount >= strictVideoMin,
      },
    ],
  };
}

function computeQualityFields(
  status: GatewayJob["status"],
  qualityTier: QualityTier,
  distinctWorkerCount: number,
  requiredMinWorkers: number,
): {
  distinct_worker_count: number;
  required_min_workers: number;
  quality_threshold_met: boolean;
  quality_warning?: string;
} {
  const quality_threshold_met =
    status === "failed" || status === "cancelled"
      ? false
      : distinctWorkerCount >= requiredMinWorkers;
  const quality_warning = quality_threshold_met
    ? undefined
    : `Quality tier '${qualityTier}' requires at least ${requiredMinWorkers} distinct worker(s), but only ${distinctWorkerCount} distinct worker(s) ${status === "succeeded" ? "produced valid output" : "are active or completed"}.`;
  return {
    distinct_worker_count: distinctWorkerCount,
    required_min_workers: requiredMinWorkers,
    quality_threshold_met,
    ...(quality_warning ? { quality_warning } : {}),
  };
}

function applyJobQualityFields(
  job: GatewayJob,
  entry: MockProjectState,
  distinctWorkerCount: number,
): void {
  const qualityTier = job.quality_tier ?? entry.project.production_config?.quality_tier ?? "fast";
  const requiredMin = job.required_min_workers ?? entry.jobMeta[job.id]?.requiredMinWorkers ?? 1;
  const fields = computeQualityFields(job.status, qualityTier, distinctWorkerCount, requiredMin);
  job.quality_tier = qualityTier;
  job.qa_mode = job.qa_mode ?? entry.project.production_config?.qa_mode ?? defaultQaModeForTier(qualityTier);
  job.distinct_worker_count = fields.distinct_worker_count;
  job.required_min_workers = fields.required_min_workers;
  job.quality_threshold_met = fields.quality_threshold_met;
  if (fields.quality_warning) {
    job.quality_warning = fields.quality_warning;
  } else {
    delete job.quality_warning;
  }
}
