import { planProject, reviseScene } from "../workflow/planner.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

export async function runPlanCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "scenes-file": { type: "string" },
    force: { type: "boolean" },
    "confirm-prompt": { type: "boolean" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk plan --workspace <dir> [--scenes-file <json>] [--force] [--confirm-prompt]",
    };
  }

  const client = await runtime.getClient();
  const result = await planProject({
    workspaceDir: runtime.flags.workspaceDir,
    client,
    scenesFile: asString(parsed.values["scenes-file"]),
    force: Boolean(parsed.values.force),
    confirmPrompt: Boolean(parsed.values["confirm-prompt"]),
  });

  return {
    workspaceDir: runtime.flags.workspaceDir,
    projectId: result.manifest.projectId,
    storyboardRevision: result.storyboard.storyboard_revision,
    stateRevision: result.storyboard.state_revision,
    totalDurationSeconds: result.storyboard.total_duration_seconds,
    supportedVideoDurations: result.capabilities.video.supported_durations_seconds,
    uploadedReferenceAssetIds: result.uploadedReferenceAssetIds,
    storyboardFiles: result.storyboardFiles,
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    scenes: result.manifest.scenes.map((s) => ({
      id: s.id,
      name: s.name,
      role: s.role,
      durationSeconds: s.durationSeconds,
      status: s.status,
      referenceAssetIds: s.referenceAssetIds,
    })),
  };
}

export async function runReviseCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    scene: { type: "string" },
    "start-prompt": { type: "string" },
    "end-prompt": { type: "string" },
    "video-prompt": { type: "string" },
    "reference-asset-ids": { type: "string" },
    "add-ref": { type: "string", multiple: true },
    "remove-ref": { type: "string", multiple: true },
    "clear-refs": { type: "boolean" },
    "duration-seconds": { type: "string" },
    "continuity-notes": { type: "string" },
    "expected-revision": { type: "string" },
  });
  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage:
        "desk revise --workspace <dir> --scene <sceneId> [--start-prompt <text>] [--end-prompt <text>] [--video-prompt <text>] [--duration-seconds <int>] [--continuity-notes <text>] [--reference-asset-ids <csv>] [--add-ref <assetId>...] [--remove-ref <assetId>...] [--clear-refs] [--expected-revision <int>]",
    };
  }

  const sceneId = asString(parsed.values.scene);
  if (!sceneId) {
    throw new CliError("invalid_arguments", "Flag --scene <sceneId> is required and cannot be empty.");
  }

  const parseRequiredNonEmptyFlag = (key: string): string | undefined => {
    const raw = parsed.values[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new CliError("invalid_arguments", `Flag --${key} cannot be empty.`);
    }
    return raw.trim();
  };

  const startPrompt = parseRequiredNonEmptyFlag("start-prompt");
  const endPrompt = parseRequiredNonEmptyFlag("end-prompt");
  const videoPrompt = parseRequiredNonEmptyFlag("video-prompt");

  const rawNotes = parsed.values["continuity-notes"];
  const continuityNotes =
    rawNotes !== undefined
      ? (typeof rawNotes === "string" ? rawNotes.trim() : "")
      : undefined;

  const rawRefCsv = parsed.values["reference-asset-ids"];
  let referenceAssetIds: string[] | undefined;
  if (rawRefCsv !== undefined) {
    const csvStr = typeof rawRefCsv === "string" ? rawRefCsv : String(rawRefCsv);
    if (csvStr.trim() === "") {
      referenceAssetIds = [];
    } else {
      const parts = csvStr.split(",");
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) {
          throw new CliError(
            "invalid_arguments",
            "Flag --reference-asset-ids cannot contain blank entries. Pass \"\" to clear all references.",
          );
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          deduped.push(trimmed);
        }
      }
      referenceAssetIds = deduped;
    }
  }

  const parseRepeatableRefFlag = (key: string): string[] | undefined => {
    const raw = parsed.values[key];
    if (raw === undefined) return undefined;
    const list = Array.isArray(raw) ? raw : [raw];
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new CliError("invalid_arguments", `Flag --${key} cannot be empty.`);
      }
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        deduped.push(trimmed);
      }
    }
    return deduped;
  };

  const addRefIds = parseRepeatableRefFlag("add-ref");
  const removeRefIds = parseRepeatableRefFlag("remove-ref");
  const clearRefs = Boolean(parsed.values["clear-refs"]);

  if (referenceAssetIds !== undefined && clearRefs) {
    throw new CliError(
      "invalid_arguments",
      "Conflicting reference flags: cannot combine --reference-asset-ids with --clear-refs.",
    );
  }
  if (
    (referenceAssetIds !== undefined || clearRefs) &&
    (addRefIds !== undefined || removeRefIds !== undefined)
  ) {
    throw new CliError(
      "invalid_arguments",
      "Conflicting reference flags: cannot combine --reference-asset-ids or --clear-refs with --add-ref or --remove-ref.",
    );
  }
  if (addRefIds && removeRefIds) {
    const removeSet = new Set(removeRefIds);
    const overlap = addRefIds.find((id) => removeSet.has(id));
    if (overlap) {
      throw new CliError(
        "invalid_arguments",
        `Conflicting reference flags: '${overlap}' appears in both --add-ref and --remove-ref.`,
      );
    }
  }

  const rawDuration = parsed.values["duration-seconds"];
  let durationSeconds: number | undefined;
  if (rawDuration !== undefined) {
    const trimmed =
      typeof rawDuration === "string" ? rawDuration.trim() : String(rawDuration).trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new CliError(
        "invalid_arguments",
        `Flag --duration-seconds must be an integer between 4 and 10 (got '${trimmed}').`,
      );
    }
    const parsedInt = Number(trimmed);
    if (!Number.isSafeInteger(parsedInt) || parsedInt < 4 || parsedInt > 10) {
      throw new CliError(
        "invalid_arguments",
        `Flag --duration-seconds must be an integer between 4 and 10 (got ${trimmed}).`,
      );
    }
    durationSeconds = parsedInt;
  }

  const rawExpectedRev = parsed.values["expected-revision"];
  let expectedRevision: number | undefined;
  if (rawExpectedRev !== undefined) {
    const trimmed =
      typeof rawExpectedRev === "string" ? rawExpectedRev.trim() : String(rawExpectedRev).trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new CliError(
        "invalid_arguments",
        `Flag --expected-revision must be a non-negative integer (got '${trimmed}').`,
      );
    }
    const parsedInt = Number(trimmed);
    if (!Number.isSafeInteger(parsedInt) || parsedInt < 0) {
      throw new CliError(
        "invalid_arguments",
        `Flag --expected-revision must be a non-negative integer (got ${trimmed}).`,
      );
    }
    expectedRevision = parsedInt;
  }

  const hasAnyEdit =
    startPrompt !== undefined ||
    endPrompt !== undefined ||
    videoPrompt !== undefined ||
    durationSeconds !== undefined ||
    continuityNotes !== undefined ||
    referenceAssetIds !== undefined ||
    addRefIds !== undefined ||
    removeRefIds !== undefined ||
    clearRefs;
  if (!hasAnyEdit) {
    throw new CliError(
      "invalid_arguments",
      "Pass --scene and at least one field to update (--start-prompt, --end-prompt, --video-prompt, --duration-seconds, --continuity-notes, --reference-asset-ids, --add-ref, --remove-ref, or --clear-refs).",
    );
  }

  const result = await reviseScene({
    workspaceDir: runtime.flags.workspaceDir,
    client: await runtime.getClient(),
    sceneId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(startPrompt !== undefined ? { start_prompt: startPrompt } : {}),
    ...(endPrompt !== undefined ? { end_prompt: endPrompt } : {}),
    ...(videoPrompt !== undefined ? { video_prompt: videoPrompt } : {}),
    ...(durationSeconds !== undefined ? { duration_seconds: durationSeconds } : {}),
    ...(continuityNotes !== undefined ? { continuity_notes: continuityNotes } : {}),
    ...(referenceAssetIds !== undefined ? { reference_asset_ids: referenceAssetIds } : {}),
    ...(addRefIds !== undefined ? { add_reference_asset_ids: addRefIds } : {}),
    ...(removeRefIds !== undefined ? { remove_reference_asset_ids: removeRefIds } : {}),
    ...(clearRefs ? { clear_references: true } : {}),
  });

  return {
    projectId: result.manifest.projectId,
    sceneId: result.scene.id,
    scene: result.scene,
    storyboardRevision: result.manifest.storyboardRevision,
    stateRevision: result.manifest.stateRevision,
    totalDurationSeconds: result.totalDurationSeconds,
    changedFields: result.changedFields,
    nodesToRetry: result.nodesToRetry,
    noop: result.changedFields.length === 0,
    storyboardFiles: result.storyboardFiles,
  };
}
