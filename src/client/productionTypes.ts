export type ProductionStatus =
  | "idle"
  | "active"
  | "paused"
  | "disconnected"
  | "resume_pending"
  | "stop_pending"
  | "stopped";

export interface ProductionState {
  status: ProductionStatus;
  connected: boolean;
  expires_at: string | null;
  command_sequence: number;
  group_id: string | null;
}

export interface ProductionCommand {
  sequence: number;
  action: "pause" | "resume" | "stop";
}

export interface ProductionOwnerMessage {
  id: string;
  group_id: string;
  text: string;
  created_at: string;
  can_produce: boolean;
}

export interface ProductionHeartbeat {
  production: ProductionState;
  session_id: string;
  challenge: string | null;
  commands: ProductionCommand[];
  messages: ProductionOwnerMessage[];
}

export interface ProductionHeartbeatRequest {
  session_id: string;
  challenge?: string;
  ack_command?: number;
  resume_revision?: number;
}

export interface ProductionGateway {
  startProduction(
    projectId: string,
    request: { launch_id: string; group_id?: string },
  ): Promise<ProductionHeartbeat>;
  heartbeatProduction(
    projectId: string,
    request: ProductionHeartbeatRequest,
  ): Promise<ProductionHeartbeat>;
}
