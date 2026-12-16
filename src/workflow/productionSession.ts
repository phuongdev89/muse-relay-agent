import { setTimeout as delay } from "node:timers/promises";
import type {
  ProductionGateway,
  ProductionHeartbeat,
  ProductionOwnerMessage,
  ProductionState,
} from "../client/productionTypes.js";
import { GatewayError } from "../client/types.js";

const HEARTBEAT_INTERVAL_MS = 3_000;

export type ProductionWatchEvent =
  | { event: "production"; session_id: string; production: ProductionState }
  | { event: "owner_message"; session_id: string; message: ProductionOwnerMessage }
  | { event: "connection_error" | "resume_sync_error"; code: string };

interface ProductionWatchOptions {
  client: ProductionGateway;
  projectId: string;
  sessionId: string;
  initial?: ProductionHeartbeat;
  synchronize: () => Promise<number>;
  emit: (event: ProductionWatchEvent) => void;
  signal?: AbortSignal;
  intervalMs?: number;
}

interface ResumeSync {
  sequence: number;
  revision?: number;
  failed?: boolean;
}

/**
 * Keeps communication alive even while syncing the latest Canvas for a Resume
 * command. The server alone grants production after validating the synced revision.
 */
export async function watchProduction({
  client,
  projectId,
  sessionId,
  initial,
  synchronize,
  emit,
  signal,
  intervalMs = HEARTBEAT_INTERVAL_MS,
}: ProductionWatchOptions): Promise<ProductionState | undefined> {
  let cursor = initial;
  let state: ProductionState | undefined;
  let lastStatus: string | undefined;
  let lastError: string | undefined;
  let resume: ResumeSync | undefined;
  let announced = new Set<string>();

  while (!signal?.aborted) {
    if (cursor) {
      state = cursor.production;
      const statusKey = `${state.status}:${state.connected}:${state.command_sequence}`;
      if (statusKey !== lastStatus) {
        emit({ event: "production", session_id: sessionId, production: state });
        lastStatus = statusKey;
      }
      if (state.status === "stopped") return state;

      const present = new Set<string>();
      for (const message of state.status === "stop_pending" ? [] : cursor.messages) {
        if (message.group_id !== state.group_id) continue;
        present.add(message.id);
        if (!announced.has(message.id)) {
          emit({ event: "owner_message", session_id: sessionId, message });
        }
      }
      announced = present;
    }

    const command = cursor?.commands[0];
    if (command?.action === "resume") {
      if (resume?.sequence !== command.sequence || resume.failed) {
        const current: ResumeSync = { sequence: command.sequence };
        resume = current;
        void synchronize().then(
          (revision) => { current.revision = revision; },
          (error: unknown) => {
            current.failed = true;
            if (resume === current && !signal?.aborted) {
              emit({
                event: "resume_sync_error",
                code: error instanceof GatewayError ? error.code : "snapshot_sync_failed",
              });
            }
          },
        );
      }
    } else {
      resume = undefined;
    }

    const revision = resume?.revision;
    const ack = command && (command.action !== "resume" || revision !== undefined);
    try {
      cursor = await client.heartbeatProduction(projectId, {
        session_id: sessionId,
        ...(cursor?.challenge ? { challenge: cursor.challenge } : {}),
        ...(ack ? { ack_command: command.sequence } : {}),
        ...(revision !== undefined ? { resume_revision: revision } : {}),
      });
      lastError = undefined;
      if (cursor.production.status === "stop_pending" || cursor.production.status === "stopped") continue;
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      if (error.code === "desk_resume_revision_changed" && resume) {
        // A manual edit raced with the snapshot. Fetch it before trying again.
        resume.failed = true;
      } else if (error.code === "desk_challenge_invalid" || error.code === "desk_command_changed") {
        // Refresh a stale challenge or superseded command without sending an
        // acknowledgement or renewing production authority in that request.
        cursor = undefined;
      } else if (!error.retryable) {
        throw error;
      }
      if (lastError !== error.code) {
        emit({ event: "connection_error", code: error.code });
        lastError = error.code;
      }
    }
    await delay(intervalMs, undefined, { signal }).catch((error: unknown) => {
      if (!signal?.aborted) throw error;
    });
  }
  return state;
}
