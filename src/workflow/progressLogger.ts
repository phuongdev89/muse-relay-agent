import type { GatewayJob, GatewaySubTask, ManifestJob } from "../types.js";

export interface JobProgressTrackerOptions {
  /** Suppresses all stderr progress output when true. */
  quiet?: boolean;
  /** Optional line writer for testing; defaults to flushing line-by-line to `process.stderr`. */
  writer?: (line: string) => void;
  /** Optional clock provider for deterministic timestamp tests. */
  now?: () => Date;
}

type ObservedSnapshot =
  | {
      mode: "subtasks";
      snapshotKey: string;
      taskStatesKey: string;
      countsKey: string;
      distCompareKey: string;
    }
  | {
      mode: "legacy";
      snapshotKey: string;
    };

function defaultStderrWriter(line: string): void {
  process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
}

function formatTimestamp(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatSubTaskStatus(task: GatewaySubTask): string {
  if ((task.status === "failed" || task.status === "timeout") && task.errorCode) {
    return `${task.status}: ${task.errorCode}`;
  }
  return task.status;
}

function resolveEffectiveDistribution(
  job: GatewayJob,
  sortedSubTasks: GatewaySubTask[],
): Array<[string, number]> {
  if (job.agentDistribution !== undefined) {
    return Object.entries(job.agentDistribution).filter(
      ([, count]) => typeof count === "number" && Number.isFinite(count) && count > 0,
    );
  }
  const derived = new Map<string, number>();
  for (const task of sortedSubTasks) {
    if (task.status !== "running" && task.status !== "reassigned") continue;
    const label = task.agentName?.trim() || task.agentId?.trim();
    if (!label) continue;
    derived.set(label, (derived.get(label) ?? 0) + 1);
  }
  return [...derived.entries()];
}

/** Converts a persisted `ManifestJob` into a `GatewayJob` shape for progress tracking. */
export function manifestJobToGatewayJob(job: ManifestJob): GatewayJob {
  return {
    id: job.jobId,
    project_id: job.projectId,
    scene_id: job.sceneId,
    job_type: job.jobType,
    node_type: job.nodeType,
    status: job.status,
    ...(job.phase ? { phase: job.phase } : {}),
    idempotency_key: job.idempotencyKey,
    asset_ids: [...job.assetIds],
    ...(job.reviewCandidates ? { review_candidates: true } : {}),
    ...(job.workerCount !== undefined ? { worker_count: job.workerCount } : {}),
    error_code: job.errorCode,
    error_message: job.errorMessage,
    retryable: job.retryable,
    cancel_requested: job.cancelRequested,
    assigned_agent: job.assignedAgent ? { ...job.assignedAgent } : null,
    ...(job.subTasks !== undefined ? { subTasks: job.subTasks.map((t) => ({ ...t })) } : {}),
    ...(job.agentDistribution !== undefined
      ? { agentDistribution: { ...job.agentDistribution } }
      : {}),
    created_at: job.createdAt,
    updated_at: job.updatedAt,
    started_at: job.startedAt,
    completed_at: job.completedAt,
  };
}

/**
 * Tracks per-job polling snapshots and emits deduplicated real-time progress
 * and worker-assignment lines to `stderr` (never `stdout`).
 */
export class JobProgressTracker {
  private readonly quiet: boolean;
  private readonly writer: (line: string) => void;
  private readonly now: () => Date;
  private readonly lastSnapshots = new Map<string, ObservedSnapshot>();

  constructor(options: JobProgressTrackerOptions = {}) {
    this.quiet = Boolean(options.quiet);
    this.writer = options.writer ?? defaultStderrWriter;
    this.now = options.now ?? (() => new Date());
  }

  private emit(line: string): void {
    this.writer(line.endsWith("\n") ? line : `${line}\n`);
  }

  observe(job: GatewayJob): void {
    if (this.quiet) return;

    const target = `${job.scene_id || job.id}/${job.node_type}`;
    const subTasks = Array.isArray(job.subTasks) ? job.subTasks : [];

    if (subTasks.length > 0) {
      const sorted = [...subTasks].sort((a, b) => a.index - b.index);
      const taskStatesKey = sorted
        .map(
          (t) =>
            `${t.index}|${t.taskId}|${t.agentId ?? ""}|${t.agentName ?? ""}|${t.status}|${t.errorCode ?? ""}`,
        )
        .join(";");

      let succeeded = 0;
      let running = 0;
      let queued = 0;
      let reassigned = 0;
      let failed = 0;
      let timeout = 0;
      for (const task of sorted) {
        switch (task.status) {
          case "succeeded":
            succeeded += 1;
            break;
          case "running":
            running += 1;
            break;
          case "queued":
            queued += 1;
            break;
          case "reassigned":
            reassigned += 1;
            break;
          case "failed":
            failed += 1;
            break;
          case "timeout":
            timeout += 1;
            break;
        }
      }

      const total = sorted.length;
      const countsKey = `${succeeded}/${total}/${running}/${queued}/${reassigned}/${failed}/${timeout}`;
      const distEntries = resolveEffectiveDistribution(job, sorted);
      const distCompareKey = [...distEntries]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => `${name}=${count}`)
        .join(",");
      const snapshotKey = `sub:${taskStatesKey}|${countsKey}|${distCompareKey}`;

      const prev = this.lastSnapshots.get(job.id);
      if (prev && prev.snapshotKey === snapshotKey) {
        return;
      }

      const tasksChanged =
        !prev || prev.mode !== "subtasks" || prev.taskStatesKey !== taskStatesKey;
      const summaryChanged =
        !prev ||
        prev.mode !== "subtasks" ||
        prev.countsKey !== countsKey ||
        prev.distCompareKey !== distCompareKey;

      this.lastSnapshots.set(job.id, {
        mode: "subtasks",
        snapshotKey,
        taskStatesKey,
        countsKey,
        distCompareKey,
      });

      const ts = formatTimestamp(this.now());

      if (tasksChanged) {
        const segments = sorted.map((task) => {
          const num = `#${task.index + 1}`;
          const agent = task.agentName?.trim() || task.agentId?.trim() || null;
          const statusText = formatSubTaskStatus(task);
          return agent ? `${num} -> ${agent} (${statusText})` : `${num} -> (${statusText})`;
        });
        this.emit(`[${ts}] ${target} ${segments.join(" | ")}`);
      }

      if (summaryChanged) {
        const countParts = [`${succeeded}/${total} done`];
        if (running > 0) countParts.push(`running=${running}`);
        if (reassigned > 0) countParts.push(`reassigned=${reassigned}`);
        if (queued > 0) countParts.push(`queued=${queued}`);
        if (failed > 0) countParts.push(`failed=${failed}`);
        if (timeout > 0) countParts.push(`timeout=${timeout}`);
        const distSuffix =
          distEntries.length > 0
            ? ` | dist: ${distEntries.map(([name, count]) => `${name}=${count}`).join(", ")}`
            : "";
        this.emit(`[${ts}] ${target} summary: ${countParts.join(", ")}${distSuffix}`);
      }
      return;
    }

    // Old Gateway fallback when subTasks are absent or empty
    const agentId = job.assigned_agent?.id?.trim() ?? "";
    const agentName = job.assigned_agent?.name?.trim() || agentId || "(unassigned)";
    const statusText =
      job.status === "failed" && job.error_code
        ? `${job.status}: ${job.error_code}`
        : job.status;
    const snapshotKey = `legacy:${job.status}|${job.error_code ?? ""}|${agentId}|${agentName}`;

    const prev = this.lastSnapshots.get(job.id);
    if (prev && prev.snapshotKey === snapshotKey) {
      return;
    }

    this.lastSnapshots.set(job.id, { mode: "legacy", snapshotKey });
    const ts = formatTimestamp(this.now());
    this.emit(`[${ts}] ${target} -> ${agentName} (${statusText})`);
  }
}
