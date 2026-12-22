import { CliError } from "../commands/context.js";
import { type DeskConfig, resolveToken } from "../config.js";
import { HttpDeskGatewayClient } from "./httpClient.js";
import { MockDeskGatewayClient, type MockAdapterOptions } from "./mockAdapter.js";
import type { DeskGatewayClient } from "./types.js";

export * from "./httpClient.js";
export * from "./mockAdapter.js";
export * from "./mockMedia.js";
export * from "./productionTypes.js";
export * from "./types.js";

export interface CreateGatewayClientOptions {
  tokenOverride?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  productionSessionId?: string;
  ownerMessageId?: string;
  mockOptions?: Omit<MockAdapterOptions, "statePath">;
}

/**
 * Instantiates the appropriate `DeskGatewayClient` (`http` or `mock`) from `DeskConfig`.
 */
export async function createGatewayClient(
  config: DeskConfig,
  options?: CreateGatewayClientOptions,
): Promise<DeskGatewayClient> {
  if (config.gatewayMode === "mock") {
    return new MockDeskGatewayClient({
      statePath: config.mockStatePath,
      ...options?.mockOptions,
    });
  }

  const token = options?.tokenOverride?.trim() || (await resolveToken(config));
  if (!token) {
    throw new CliError(
      "missing_token",
      "Bearer token is required when gatewayMode='http'. Set MUSE_DESK_TOKEN or configure token in ~/.config/muse-desk/config.yaml.",
      { status: 401, retryable: false },
    );
  }

  return new HttpDeskGatewayClient({
    baseUrl: config.relayUrl,
    token,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
    productionSessionId: options?.productionSessionId,
    ownerMessageId: options?.ownerMessageId,
  });
}
