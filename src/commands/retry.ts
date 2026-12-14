import type { NodeType } from "../types.js";
import { collectQualityWarnings } from "../workflow/payloads.js";
import { retryScenes } from "../workflow/recovery.js";
import {
  asNumber,
  asString,
  asStringArray,
  buildCommandRuntime,
  CliError,
  parseCommandArgs,
} from "./context.js";

export async function runRetryCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    scene: { type: "string", multiple: true },
    scenes: { type: "string", multiple: true },
    node: { type: "string" },
    count: { type: "string" },
    agent: { type: "string" },
    "exclude-agent": { type: "string", multiple: true },
    "poll-interval-ms": { type: "string" },
    "timeout-ms": { type: "string" },
    "no-wait": { type: "boolean" },
    "skip-character-references": { type: "boolean" },
    "review-candidates": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk retry --workspace <dir> (--scene <sceneId> ... | --scenes <id1,id2,...>) [--node <start|end|video>] [--count <n>] [--agent <id>] [--exclude-agent <id>] [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--no-wait] [--review-candidates] [--skip-character-references] [--quiet|-q]",
    };
  }

  const sceneArgs = asStringArray(parsed.values.scene);
  const scenesCsvArgs = asStringArray(parsed.values.scenes).flatMap((raw) =>
    raw.split(",").map((s) => s.trim()).filter(Boolean),
  );
  const sceneIds = [...new Set([...sceneArgs, ...scenesCsvArgs])];
  if (sceneIds.length === 0) {
    throw new CliError(
      "invalid_arguments",
      "Missing required --scene <sceneId> or --scenes <id1,id2,...> for `retry`.",
    );
  }

  const nodeRaw = asString(parsed.values.node);
  if (nodeRaw && nodeRaw !== "start" && nodeRaw !== "end" && nodeRaw !== "video") {
    throw new CliError(
      "invalid_arguments",
      `Invalid --node '${nodeRaw}'; expected 'start', 'end', or 'video'.`,
    );
  }

  const skipCharacterReferences = parsed.values["skip-character-references"] === true;
  if (skipCharacterReferences && nodeRaw !== "video") {
    throw new CliError("invalid_arguments", "--skip-character-references requires --node video in frames mode.");
  }

  const countOverride = asNumber(parsed.values.count, "count");
  if (
    countOverride !== undefined &&
    (!Number.isInteger(countOverride) || countOverride < 1 || countOverride > 10)
  ) {
    throw new CliError("invalid_arguments", "--count must be an integer between 1 and 10.");
  }

  const preferredAgent = asString(parsed.values.agent);
  const excludeAgentIds = asStringArray(parsed.values["exclude-agent"]);
  if (preferredAgent && excludeAgentIds.includes(preferredAgent)) {
    throw new CliError(
      "invalid_arguments",
      `--agent '${preferredAgent}' cannot also be passed to --exclude-agent.`,
    );
  }

  const client = await runtime.getClient();
  const batch = await retryScenes({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    sceneIds,
    nodeType: nodeRaw as NodeType | undefined,
    countOverride,
    skipCharacterReferences,
    preferredAgent,
    excludeAgentIds,
    wait: !parsed.values["no-wait"],
    reviewCandidates: parsed.values["review-candidates"] ? true : undefined,
    pollIntervalMs: asNumber(parsed.values["poll-interval-ms"], "poll-interval-ms"),
    timeoutMs: asNumber(parsed.values["timeout-ms"], "timeout-ms"),
    quiet: runtime.flags.quiet,
  });

  const qualityWarnings = collectQualityWarnings(
    batch.results
      .map((entry) => (entry.job ? batch.manifest.jobs[entry.job.id] : undefined))
      .filter((j): j is NonNullable<typeof j> => Boolean(j)),
  );
  const qualityMeta = {
    ...(batch.manifest.productionConfig?.qualityTier
      ? { qualityTier: batch.manifest.productionConfig.qualityTier }
      : {}),
    ...(batch.manifest.productionConfig?.qaMode
      ? { qaMode: batch.manifest.productionConfig.qaMode }
      : {}),
    ...(batch.manifest.productionConfig?.qualityRequirements
      ? { qualityRequirements: batch.manifest.productionConfig.qualityRequirements }
      : {}),
    qualityWarnings,
  };

  if (sceneIds.length === 1) {
    const single = batch.results[0]!;
    if (single.dispatchError !== undefined) {
      throw single.dispatchError;
    }
    const clonedTopJob = single.job ? structuredClone(single.job) : null;
    const clonedResultJob = single.job ? structuredClone(single.job) : null;
    return {
      workspaceDir: runtime.flags.workspaceDir,
      projectId: batch.manifest.projectId,
      ...qualityMeta,
      sceneId: single.sceneId,
      nodeType: single.nodeType ?? null,
      idempotencyKey: single.idempotencyKey ?? null,
      status: single.job?.status ?? single.status ?? null,
      assigned_agent: single.job?.assigned_agent
        ? { ...single.job.assigned_agent }
        : (single.assigned_agent ? { ...single.assigned_agent } : null),
      error_code: single.job?.error_code ?? single.error_code ?? null,
      error_message: single.job?.error_message ?? single.error_message ?? null,
      retryable: single.job?.retryable ?? single.retryable ?? false,
      job: clonedTopJob,
      ...(single.job?.subTasks !== undefined
        ? { subTasks: structuredClone(single.job.subTasks) }
        : {}),
      ...(single.job?.agentDistribution !== undefined
        ? { agentDistribution: { ...single.job.agentDistribution } }
        : {}),
      downloadedAssets: [...single.downloadedAssets],
      timedOut: batch.timedOut,
      results: [
        {
          sceneId: single.sceneId,
          nodeType: single.nodeType ?? null,
          idempotencyKey: single.idempotencyKey ?? null,
          status: single.job?.status ?? single.status ?? null,
          assigned_agent: single.job?.assigned_agent
            ? { ...single.job.assigned_agent }
            : (single.assigned_agent ? { ...single.assigned_agent } : null),
          error_code: single.job?.error_code ?? single.error_code ?? null,
          error_message: single.job?.error_message ?? single.error_message ?? null,
          retryable: single.job?.retryable ?? single.retryable ?? false,
          job: clonedResultJob,
          ...(single.job?.subTasks !== undefined
            ? { subTasks: structuredClone(single.job.subTasks) }
            : {}),
          ...(single.job?.agentDistribution !== undefined
            ? { agentDistribution: { ...single.job.agentDistribution } }
            : {}),
          downloadedAssets: [...single.downloadedAssets],
        },
      ],
    };
  }

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: batch.manifest.projectId,
    ...qualityMeta,
    timedOut: batch.timedOut,
    results: batch.results.map((entry) => ({
      sceneId: entry.sceneId,
      nodeType: entry.nodeType ?? null,
      idempotencyKey: entry.idempotencyKey ?? null,
      status: entry.job?.status ?? entry.status ?? null,
      assigned_agent: entry.job?.assigned_agent
        ? { ...entry.job.assigned_agent }
        : (entry.assigned_agent ? { ...entry.assigned_agent } : null),
      error_code: entry.job?.error_code ?? entry.error_code ?? null,
      error_message: entry.job?.error_message ?? entry.error_message ?? null,
      retryable: entry.job?.retryable ?? entry.retryable ?? false,
      job: entry.job ? structuredClone(entry.job) : null,
      ...(entry.job?.subTasks !== undefined
        ? { subTasks: structuredClone(entry.job.subTasks) }
        : {}),
      ...(entry.job?.agentDistribution !== undefined
        ? { agentDistribution: { ...entry.job.agentDistribution } }
        : {}),
      downloadedAssets: [...entry.downloadedAssets],
      ...(entry.error ? { error: entry.error } : {}),
    })),
  };
}
