#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  CliError,
  extractSubcommand,
  formatErrorPayload,
  printJsonOutput,
} from "./commands/context.js";
import { runAssetNodeCommand } from "./commands/assetNode.js";
import { runCharacterReferenceCommand } from "./commands/characterReference.js";
import { runProjectConfigCommand } from "./commands/projectConfig.js";
import { runExportCommand } from "./commands/export.js";
import { runGroupCommand } from "./commands/group.js";
import { runInitCommand } from "./commands/init.js";
import { runAttachAssetCommand } from "./commands/attachAsset.js";
import { runPlanCommand, runReviseCommand } from "./commands/plan.js";
import { runProjectsCommand } from "./commands/projects.js";
import { runSessionCommand } from "./commands/session.js";
import { runSelectFrameCommand } from "./commands/selectFrame.js";
import { runResumeCommand } from "./commands/resume.js";
import { runRetryCommand } from "./commands/retry.js";
import { runStatusCommand } from "./commands/status.js";
import {
  runCapabilitiesCommand,
  runConfigCommand,
  runSampleCommand,
} from "./commands/utility.js";

function splitCommandAndArgs(argv: string[]): {
  command: string | null;
  commandArgs: string[];
  compact: boolean;
  help: boolean;
} {
  const compact = argv.includes("--compact");
  const help = argv.includes("--help") || argv.includes("-h");
  const { subcommand, rest } = extractSubcommand(argv);
  return { command: subcommand, commandArgs: rest, compact, help };
}

function getTopLevelHelp(): Record<string, unknown> {
  return {
    name: "muse-desk",
    description:
      "JSON-first local Desk CLI for Muse Relay Studio production workflows.",
    globalFlags: [
      "--workspace, -w <dir>",
      "--relay-url <url>",
      "--gateway <http|mock>",
      "--mock-state <path>",
      "--config, -c <path>",
      "--env-file <path>",
      "--compact",
      "--quiet, -q",
      "--help, -h",
    ],
    commands: {
      init: "Initialize a local workspace for a new project (--title) or attach to an existing Relay project (--project-id [--takeover])",
      projects: "List accessible Relay studio projects (--tool-id, --studio-type)",
      plan: "Inspect capabilities, upload refs, write storyboard/*, and sync PUT /storyboard (--scenes-file, --force)",
      revise: "Revise one scene in an existing project (--scene, --start-prompt, --end-prompt, --video-prompt, --duration-seconds, --continuity-notes, --reference-asset-ids, --add-ref, --remove-ref, --clear-refs, --expected-revision)",
      "attach-asset": "Upload and attach a local image directly to one scene node (--scene, --file, [--node start|video|end])",
      status: "Show workspace manifest status, optionally --sync with Relay snapshot",
      resume: "Recover crashed intents, sync Relay snapshot, dispatch/poll remaining scene jobs, download & verify assets (--sync-only, --poll-interval-ms, --timeout-ms, --quiet)",
      "character-reference": "Generate, attach, update prompt, or clear images in the canvas reference node",
      "asset-node": "Create, list, update, delete standalone canvas Asset Nodes and attach to scenes (--file, --asset, --prompt, --kind, --name, --scenes, --node, --delete, --list)",
      "project-config": "Update canvas config node settings (--quality-tier, --qa-mode, --aspect-ratio, --image-count, --video-count, --video-duration)",
      "select-frame": "Approve a candidate (--job, --asset) or attach an image directly to start/end (--scene, --node, --file|--asset)",
      retry: "Retry failed/cancelled scene node(s) with new idempotency key(s) (--scene, --scenes, --node, --count, --review-candidates, --agent, --exclude-agent, --poll-interval-ms, --timeout-ms, --no-wait, --quiet)",
      group: "Manage project groups: create | link | info | update | send | messages",
      session: "Watch production control and process verified owner messages: watch | claim | pause | complete",
      export: "Assemble timeline with FFmpeg, mix audio & subtitles, verify with ffprobe, write qa-report.json, and upload final.mp4 (--fps, --skip-upload)",
      capabilities: "Query Relay Gateway /capabilities",
      sample: "Print sample storyboard/canvas JSON (--mode <ingredients|frames>, --format <v2|desk>)",
      config: "Inspect or update Desk configuration: show | set",
    },
  };
}

export async function runCli(argv: string[]): Promise<number> {
  const { command, commandArgs, compact, help } = splitCommandAndArgs(argv);

  if (!command) {
    if (help) {
      printJsonOutput({ ok: true, command: "help", ...getTopLevelHelp() }, compact);
      return 0;
    }
    printJsonOutput(
      formatErrorPayload(
        "help",
        new CliError(
          "missing_command",
          "No command specified. Pass --help for available commands.",
          { details: getTopLevelHelp() },
        ),
      ),
      compact,
    );
    return 1;
  }

  let commandLabel = command;
  try {
    let data: Record<string, unknown>;
    switch (command) {
      case "init":
        data = await runInitCommand(commandArgs);
        break;
      case "projects":
        data = await runProjectsCommand(commandArgs);
        break;
      case "plan":
        data = await runPlanCommand(commandArgs);
        break;
      case "revise":
        data = await runReviseCommand(commandArgs);
        break;
      case "attach-asset":
        data = await runAttachAssetCommand(commandArgs);
        break;
      case "status":
        data = await runStatusCommand(commandArgs);
        break;
      case "resume":
        data = await runResumeCommand(commandArgs);
        break;
      case "character-reference":
        data = await runCharacterReferenceCommand(commandArgs);
        break;
      case "asset-node":
        data = await runAssetNodeCommand(commandArgs);
        break;
      case "project-config":
        data = await runProjectConfigCommand(commandArgs);
        break;
      case "select-frame":
        data = await runSelectFrameCommand(commandArgs);
        break;
      case "retry":
        data = await runRetryCommand(commandArgs);
        break;
      case "session": {
        const res = await runSessionCommand(commandArgs);
        commandLabel = `session ${res.subcommand}`;
        data = res.data;
        break;
      }
      case "group": {
        const res = await runGroupCommand(commandArgs);
        commandLabel = `group ${res.subcommand}`;
        data = res.data;
        break;
      }
      case "export":
        data = await runExportCommand(commandArgs);
        break;
      case "capabilities":
        data = await runCapabilitiesCommand(commandArgs);
        break;
      case "sample":
        data = await runSampleCommand(commandArgs);
        break;
      case "config": {
        const res = await runConfigCommand(commandArgs);
        commandLabel = `config ${res.subcommand}`;
        data = res.data;
        break;
      }
      default:
        throw new CliError(
          "unknown_command",
          `Unknown command '${command}'. Run with --help to list commands.`,
        );
    }

    printJsonOutput({ ok: true, command: commandLabel, ...data }, compact);
    return 0;
  } catch (err) {
    printJsonOutput(formatErrorPayload(commandLabel, err), compact);
    return 1;
  }
}

const isDirectRun = (() => {
  if (process.argv[1] === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      printJsonOutput(formatErrorPayload("cli", err), false);
      process.exitCode = 1;
    });
}
