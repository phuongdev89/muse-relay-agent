import { readManifest } from "../manifest.js";
import { collectQualityWarnings } from "../workflow/payloads.js";
import { syncProjectSnapshot } from "../workflow/recovery.js";
import { buildCommandRuntime, parseCommandArgs } from "./context.js";

export async function runStatusCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    sync: { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk status --workspace <dir> [--sync]",
    };
  }

  const syncRequested = Boolean(parsed.values.sync);
  let syncedInfo: { jobsSynced: number; assetsDownloaded: string[] } | null = null;
  let manifest = await readManifest(runtime.flags.workspaceDir);

  if (syncRequested && manifest.projectId) {
    const client = await runtime.getClient();
    const syncRes = await syncProjectSnapshot({
      workspaceDir: runtime.flags.workspaceDir,
      client,
      downloadSucceededAssets: false,
    });
    manifest = syncRes.manifest;
    syncedInfo = {
      jobsSynced: syncRes.jobsSynced,
      assetsDownloaded: syncRes.assetsDownloaded,
    };
  }

  const jobs = Object.values(manifest.jobs);
  const qualityWarnings = collectQualityWarnings(jobs);
  const jobCounts = {
    total: jobs.length,
    queued: jobs.filter((j) => j.status === "queued").length,
    running: jobs.filter((j) => j.status === "running").length,
    succeeded: jobs.filter((j) => j.status === "succeeded").length,
    failed: jobs.filter((j) => j.status === "failed").length,
    cancelled: jobs.filter((j) => j.status === "cancelled").length,
  };

  return {
    workspaceDir: runtime.flags.workspaceDir,
    synced: syncRequested,
    ...(syncedInfo ? { sync: syncedInfo } : {}),
    projectId: manifest.projectId,
    webUrl: manifest.webUrl,
    orchestrator: manifest.orchestrator,
    ...(manifest.manager ? { manager: manifest.manager } : {}),
    ...(manifest.productionConfig ? { productionConfig: manifest.productionConfig } : {}),
    stateRevision: manifest.stateRevision,
    storyboardRevision: manifest.storyboardRevision,
    groupId: manifest.groupId,
    brief: manifest.brief,
    scenes: manifest.scenes.map((s) => ({
      id: s.id,
      index: s.index,
      name: s.name,
      role: s.role,
      durationSeconds: s.durationSeconds,
      status: s.status,
      startImagePath: s.startImagePath ?? null,
      endImagePath: s.endImagePath ?? null,
      videoPath: s.videoPath ?? null,
    })),
    jobs: jobCounts,
    ...(qualityWarnings.length > 0 ? { qualityWarnings } : {}),
    ...(manifest.orchestrator === "cinema_manager" ? {
      jobDetails: jobs.map((job) => ({
        jobId: job.jobId, sceneId: job.sceneId, nodeType: job.nodeType,
        status: job.status, phase: job.phase, assignedAgent: job.assignedAgent,
      })),
    } : {}),
    pendingIntents: manifest.pendingIntents.filter((i) => i.status === "pending"),
    assetsCount: Object.keys(manifest.assets).length,
    exports: manifest.exports,
  };
}
