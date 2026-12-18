import { withTransientRetry } from "../workflow/payloads.js";
import { asString, buildCommandRuntime, CliError, parseCommandArgs } from "./context.js";

/**
 * Lists studio projects accessible to the authenticated Desk token, optionally filtered by `--tool-id`.
 */
export async function runProjectsCommand(argv: string[]): Promise<Record<string, unknown>> {
  const parsed = parseCommandArgs(argv, {
    "tool-id": { type: "string" },
    "studio-type": { type: "string" },
  });

  const runtime = await buildCommandRuntime(parsed.values);
  if (runtime.flags.help) {
    return {
      usage: "desk projects [--tool-id <ingredients|cinemaflow>] [--studio-type <ingredients|start_end_frames>]",
    };
  }

  let toolId = asString(parsed.values["tool-id"]);
  const studioType = asString(parsed.values["studio-type"]);
  if (!toolId && studioType) {
    if (studioType === "ingredients") toolId = "ingredients";
    else if (studioType === "start_end_frames") toolId = "cinemaflow";
    else {
      throw new CliError(
        "invalid_studio_type",
        `Unsupported --studio-type '${studioType}'. Expected 'ingredients' or 'start_end_frames'.`,
      );
    }
  }
  if (toolId && toolId !== "ingredients" && toolId !== "cinemaflow") {
    throw new CliError(
      "invalid_arguments",
      `Unsupported --tool-id '${toolId}'. Expected 'ingredients' or 'cinemaflow'.`,
    );
  }

  const client = await runtime.getClient();
  if (!client.listProjects) {
    throw new CliError("unsupported_gateway", "Gateway client does not support listing projects.");
  }
  const projects = await withTransientRetry(() =>
    client.listProjects!(toolId ? { toolId } : undefined),
  );
  return {
    count: projects.length,
    projects,
  };
}
