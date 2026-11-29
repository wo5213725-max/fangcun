export type JsonObject = Record<string, unknown>;

export interface GatewayEnvelope<T> {
  data: T;
  meta: {
    gatewayVersion: string;
    codexVersion: string | null;
    requestId: string;
  };
}

export type GatewayEventKind =
  | "host.state.changed"
  | "thread.snapshot"
  | "thread.state.changed"
  | "turn.started"
  | "turn.completed"
  | "turn.failed"
  | "message.delta"
  | "message.completed"
  | "reasoning.started"
  | "reasoning.completed"
  | "plan.updated"
  | "diff.updated"
  | "tool.started"
  | "tool.progress"
  | "tool.completed"
  | "approval.requested"
  | "approval.resolved"
  | "user_input.requested"
  | "user_input.resolved"
  | "usage.updated"
  | "warning"
  | "resync.required";

export interface GatewayEvent {
  protocol: "gateway.v1";
  eventId: string;
  sequence: number;
  occurredAt: string;
  threadId?: string;
  turnId?: string;
  kind: GatewayEventKind;
  payload: JsonObject;
  resyncRequired: boolean;
}

export interface GatewayErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    retryable: boolean;
  };
}
