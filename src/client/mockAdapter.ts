import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile, atomicWriteJson } from "../fsAtomic.js";
import { computePayloadFingerprint } from "../manifest.js";
import type {
  AssetListResponse,
  CreateGroupRequest,
  CreateJobRequest,
  CreateProjectRequest,
  GatewayAsset,
  GatewayCapabilities,
  GatewayGroup,
  GatewayJob,
  GatewayProject,
  GroupListResponse,
  GroupMember,
  GroupMessage,
  GroupMessagesPage,
  JobListResponse,
  PostGroupMessageRequest,
  PostGroupMessageResponse,
  PutStoryboardRequest,
  PutStoryboardResponse,
  StoryboardAssetRef,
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

export interface MockAdapterOptions {
  statePath: string;
  /** Number of `getJob` polls before a queued job reaches terminal state (default: 2). */
  pollsToComplete?: number;
  /** Whether to synthesize real PNG/MP4 via ffmpeg (default: true). */
  useFfmpeg?: boolean;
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
}

interface MockProjectState {
  project: GatewayProject;
  storyboardAssets: StoryboardAssetRef[];
  storyboardCategory?: string;
  dependencyExplanation?: string;
  totalDurationSeconds?: number;
  jobs: Record<string, GatewayJob>;
  jobMeta: Record<string, InternalJobMeta>;
  assets: Record<string, GatewayAsset>;
  groups: Record<string, GatewayGroup>;
  messagesByGroup: Record<string, GroupMessage[]>;
}

interface MockPersistedState {
  version: 1;
  projects: Record<string, MockProjectState>;
  idempotency: Record<string, StoredIdempotencyEntry>;
  dropNextAckCount: number;
  failureRules: Record<string, MockFailureRule>;
}

const DEFAULT_AGENTS = [
  {
    id: "agent-visual-01",
    name: "Visual Agent",
    capabilities: ["chat", "image"] as Array<"chat" | "image" | "video">,
    live: true,
  },
  {
    id: "agent-motion-01",
    name: "Motion Agent",
    capabilities: ["chat", "video"] as Array<"chat" | "image" | "video">,
    live: true,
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

  constructor(options: MockAdapterOptions) {
    this.statePath = path.resolve(options.statePath);
    this.blobDir = path.join(path.dirname(this.statePath), "mock-blobs");
    this.pollsToComplete = Math.max(1, options.pollsToComplete ?? 2);
    this.useFfmpeg = options.useFfmpeg ?? true;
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

  async getCapabilities(): Promise<GatewayCapabilities> {
    return {
      api_version: "1.0.0",
      orchestrators: ["desk", "cinema_manager"],
      supports_frame_candidate_review: true,
      image: {
        enabled: true,
        supported_aspect_ratios: ["16:9", "9:16", "1:1", "4:5", "3:4"],
        max_reference_assets: 4,
        max_file_size_mb: 20,
        max_prompt_chars: 4000,
      },
      video: {
        enabled: true,
        supported_durations_seconds: [4, 5, 6, 8],
        max_duration_seconds: 8,
        supported_aspect_ratios: ["16:9", "9:16", "1:1"],
        max_reference_assets: 2,
        max_file_size_mb: 50,
        supports_start_end_frames: true,
      },
      groups_enabled: true,
      polling_interval_ms: 500,
      idempotency_ttl_seconds: 86400,
      available_agents: DEFAULT_AGENTS,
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

    const now = new Date().toISOString();
    const id = `proj_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const project: GatewayProject = {
      id,
      name: request.name.trim(),
      description: request.description ?? "",
      topic: request.topic.trim(),
      aspect_ratio: request.aspect_ratio ?? "16:9",
      orchestrator: request.orchestrator ?? "desk",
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
    entry.project.topic = request.topic;
    entry.project.scenes = structuredClone(request.scenes);
    entry.project.storyboard_revision += 1;
    entry.project.state_revision += 1;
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

  async createJob(
    projectId: string,
    request: CreateJobRequest,
    idempotencyKey: string,
  ): Promise<GatewayJob> {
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

    const now = new Date().toISOString();
    const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const assignedAgent =
      request.preferred_agent ??
      (request.job_type === "video" ? "Motion Agent" : "Visual Agent");

    const job: GatewayJob = {
      id: jobId,
      project_id: projectId,
      scene_id: request.scene_id,
      job_type: request.job_type,
      node_type: request.node_type,
      status: "queued",
      idempotency_key: idempotencyKey,
      asset_ids: [],
      ...(request.review_candidates ? { review_candidates: true, worker_count: request.count ?? 1 } : {}),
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
  }

  async selectFrame(projectId: string, jobId: string, assetId: string): Promise<void> {
    const job = await this.getJob(projectId, jobId);
    if (job.status !== "succeeded" || !job.review_candidates || !job.asset_ids.includes(assetId)) {
      throw new GatewayError(404, { code: "frame_candidate_not_found", message: "Frame candidate not found", retryable: false });
    }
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
    if (idempotencyKey) {
      const replayed = this.lookupIdempotency<GatewayAsset>(
        state,
        scope,
        idempotencyKey,
        request,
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
    await this.writeBlob(assetId, bytes);

    const now = new Date().toISOString();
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
    };

    entry.assets[assetId] = asset;
    if (idempotencyKey) {
      this.storeIdempotency(state, scope, idempotencyKey, request, assetId, asset);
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
    if (job.status === "queued") {
      job.status = "running";
      job.started_at = job.started_at ?? now;
      job.updated_at = now;
      if (meta.pollCount < this.pollsToComplete) {
        return;
      }
    }

    if (meta.pollCount < this.pollsToComplete) {
      return;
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
      return;
    }

    // Generate synthetic media asset and attach to job
    const isVideo = job.job_type === "video";
    const assetIds: string[] = [];
    for (let index = 0; index < (job.worker_count ?? 1); index += 1) {
      const color = pickMockSceneColor(job.review_candidates ? `${job.scene_id}-${index}` : job.scene_id);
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
    };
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
