import type {
  AssetKind,
  AssetListResponse,
  AssetNodeResponse,
  CharacterReferenceRequest,
  CharacterReferenceResponse,
  CreateAssetNodeRequest,
  CreateGroupRequest,
  CreateJobRequest,
  CreateProjectRequest,
  DeleteAssetNodeResponse,
  GatewayAsset,
  GatewayCapabilities,
  GatewayErrorBody,
  GatewayGroup,
  GatewayJob,
  GatewayProject,
  GatewayProjectSummary,
  GroupListResponse,
  GroupMessagesPage,
  JobListResponse,
  JobStatus,
  ListAssetNodesResponse,
  PostGroupMessageRequest,
  PostGroupMessageResponse,
  ProjectConfigRequest,
  ProjectConfigResponse,
  PutStoryboardRequest,
  PutStoryboardResponse,
  ReviseSceneRequest,
  ReviseSceneResponse,
  UpdateAssetNodeRequest,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UploadAssetRequest,
} from "../types.js";

/**
 * Typed error raised by any `DeskGatewayClient` implementation when the
 * Gateway returns a non-2xx HTTP status or transport failure occurs.
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    body: GatewayErrorBody,
    cause?: unknown,
  ) {
    super(body.message, cause ? { cause } : undefined);
    this.name = "GatewayError";
    this.status = status;
    this.code = body.code;
    this.retryable = body.retryable;
    this.requestId = body.request_id;
    this.details = body.details;
  }
}

export interface DownloadedAssetContent {
  data: Buffer;
  contentType: string;
  sha256?: string;
  filename?: string;
}

export interface ListJobsQuery {
  scene_id?: string;
  status?: JobStatus;
  limit?: number;
  cursor?: string;
}

export interface ListAssetsQuery {
  scene_id?: string;
  kind?: AssetKind;
  limit?: number;
  cursor?: string;
}

export interface ListGroupMessagesQuery {
  limit?: number;
  before?: string;
  before_id?: string;
  after?: string;
}

/**
 * Contract-first client interface for `/api/desk/v1`.
 * Implemented by both `HttpDeskGatewayClient` and `MockDeskGatewayClient`.
 */
export interface CinemaManagerRetryResponse {
  node_status?: string;
  status?: string;
  error?: string | { code?: string; message?: string } | null;
  [key: string]: unknown;
}

export interface DeskGatewayClient {
  getCapabilities(): Promise<GatewayCapabilities>;

  createProject(
    request: CreateProjectRequest,
    idempotencyKey?: string,
  ): Promise<GatewayProject>;

  listProjects?(options?: { toolId?: string }): Promise<GatewayProjectSummary[]>;

  getProject(projectId: string): Promise<GatewayProject>;

  startCinemaManager?(projectId: string): Promise<void>;

  updateProject(
    projectId: string,
    request: UpdateProjectRequest,
  ): Promise<GatewayProject>;

  setCharacterReference?(
    projectId: string,
    request: CharacterReferenceRequest,
    timeoutMs?: number,
  ): Promise<CharacterReferenceResponse>;
  clearCharacterReference?(
    projectId: string,
    assetId?: string,
  ): Promise<{ candidates: unknown[]; state_revision: number; updated_at: string }>;
  listAssetNodes?(projectId: string): Promise<ListAssetNodesResponse>;
  createAssetNode?(
    projectId: string,
    request: CreateAssetNodeRequest,
    idempotencyKey: string,
  ): Promise<AssetNodeResponse>;
  updateAssetNode?(
    projectId: string,
    nodeId: string,
    request: UpdateAssetNodeRequest,
  ): Promise<AssetNodeResponse>;
  deleteAssetNode?(
    projectId: string,
    nodeId: string,
  ): Promise<DeleteAssetNodeResponse>;
  updateConfig?(
    projectId: string,
    request: ProjectConfigRequest,
  ): Promise<ProjectConfigResponse>;

  putStoryboard(
    projectId: string,
    request: PutStoryboardRequest,
  ): Promise<PutStoryboardResponse>;

  reviseScene(
    projectId: string,
    sceneId: string,
    request: ReviseSceneRequest,
  ): Promise<ReviseSceneResponse>;

  createJob(
    projectId: string,
    request: CreateJobRequest,
    idempotencyKey: string,
  ): Promise<GatewayJob>;

  listJobs(projectId: string, query?: ListJobsQuery): Promise<JobListResponse>;

  getJob(projectId: string, jobId: string): Promise<GatewayJob>;

  selectFrame?(projectId: string, jobId: string, assetId: string): Promise<void>;

  rejectFrame?(projectId: string, jobId: string, assetId?: string): Promise<void>;

  retryCinemaManagerNode?(
    projectId: string,
    sceneId: string,
    nodeType: string,
    options?: {
      preferredAgent?: string;
      excludeAgentIds?: string[];
    },
  ): Promise<CinemaManagerRetryResponse | void>;

  cancelJob(projectId: string, jobId: string): Promise<GatewayJob>;

  listAssets(
    projectId: string,
    query?: ListAssetsQuery,
  ): Promise<AssetListResponse>;

  uploadAsset(
    projectId: string,
    request: UploadAssetRequest,
    idempotencyKey?: string,
  ): Promise<GatewayAsset>;

  getAsset(projectId: string, assetId: string): Promise<GatewayAsset>;

  downloadAssetContent(
    projectId: string,
    assetId: string,
  ): Promise<DownloadedAssetContent>;

  listGroups(projectId: string): Promise<GroupListResponse>;

  createGroup(
    projectId: string,
    request: CreateGroupRequest,
    idempotencyKey?: string,
  ): Promise<GatewayGroup>;

  getGroup(projectId: string, groupId: string): Promise<GatewayGroup>;

  updateGroup(
    projectId: string,
    groupId: string,
    request: UpdateGroupRequest,
  ): Promise<GatewayGroup>;

  listGroupMessages(
    projectId: string,
    groupId: string,
    query?: ListGroupMessagesQuery,
  ): Promise<GroupMessagesPage>;

  postGroupMessage(
    projectId: string,
    groupId: string,
    request: PostGroupMessageRequest,
    idempotencyKey?: string,
  ): Promise<PostGroupMessageResponse>;
}
