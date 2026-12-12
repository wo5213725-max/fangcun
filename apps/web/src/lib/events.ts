import { useEffect, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { csrfToken, eventSocket, refreshCsrfToken } from "./api";
import type { GatewayEvent } from "./contracts";
import { desktopBridge, isDesktopEnvironment, type DesktopTaskNotificationEvent } from "./desktop";

export type LiveConnection = "live" | "reconnecting" | "offline";

export function backendConnection(transport: LiveConnection, backendState: string): LiveConnection {
  if (transport !== "live") return transport;
  if (backendState === "ready") return "live";
  return backendState === "codex-starting" || backendState === "reconnecting" ? "reconnecting" : "offline";
}

export interface EventRefreshPlan {
  health?: true;
  threads?: true;
  pending?: true;
  usage?: true;
  threadId?: string;
  trailing?: true;
}

export function needsPairingRecovery(desktop: boolean, token: string | null): boolean {
  return !desktop && token === null;
}

/**
 * Keeps list hydration for structural changes only. Streaming events refresh
 * the open thread after a short quiet period so a token burst cannot fan out
 * into repeated full-thread requests.
 */
export function refreshPlanFor(event: Pick<GatewayEvent, "kind" | "threadId">): EventRefreshPlan | null {
  const thread = event.threadId === undefined ? {} : { threadId: event.threadId };
  switch (event.kind) {
    case "host.state.changed":
      return { health: true, threads: true };
    case "thread.snapshot":
    case "thread.state.changed":
    case "turn.started":
    case "turn.completed":
    case "turn.failed":
      return { threads: true, ...thread };
    case "approval.requested":
    case "approval.resolved":
    case "user_input.requested":
    case "user_input.resolved":
      return { pending: true, ...thread };
    case "message.delta":
    case "message.completed":
    case "reasoning.started":
    case "reasoning.completed":
    case "plan.updated":
    case "diff.updated":
    case "tool.started":
    case "tool.progress":
    case "tool.completed":
      return event.threadId === undefined ? null : { threadId: event.threadId, trailing: true };
    case "usage.updated":
      return event.threadId === undefined ? { usage: true } : { usage: true, threadId: event.threadId, trailing: true };
    case "warning":
      return null;
    default:
      return null;
  }
}

export function desktopNotificationFor(event: GatewayEvent): { event: DesktopTaskNotificationEvent; threadId: string; turnId: string } | null {
  if (event.replayed === true) return null;
  const mapped: Record<string, DesktopTaskNotificationEvent | undefined> = {
    "turn.completed": "turn_completed",
    "user_input.requested": "user_input_requested",
    "turn.failed": "task_failed",
  };
  const notification = mapped[event.kind];
  return notification !== undefined && typeof event.threadId === "string" && typeof event.turnId === "string"
    ? { event: notification, threadId: event.threadId, turnId: event.turnId }
    : null;
}

export function androidNotificationFor(event: GatewayEvent): { event: DesktopTaskNotificationEvent; threadId: string; turnId: string } | null {
  // Android persists its own (thread, turn, event) dedupe keys. Accept a
  // successful replay so a completion that happened while the WebView was
  // suspended can still be recovered when the phone reconnects.
  if (event.kind !== "turn.completed" || typeof event.threadId !== "string" || typeof event.turnId !== "string") return null;
  const turn = event.payload?.turn;
  const status = typeof turn === "object" && turn !== null && !Array.isArray(turn)
    ? (turn as Record<string, unknown>).status
    : null;
  return status === "completed"
    ? { event: "turn_completed", threadId: event.threadId, turnId: event.turnId }
    : null;
}

export function refreshThreadLists(client: QueryClient): Promise<void> {
  // A poll must let an existing read finish, even when it takes longer than the poll interval.
  return client.invalidateQueries({ queryKey: ["threads"] }, { cancelRefetch: false });
}

export function refreshThreadDetails(client: QueryClient, threadId?: string): Promise<void> {
  return client.invalidateQueries({
    queryKey: threadId === undefined ? ["thread"] : ["thread", threadId],
    type: "active",
  }, { cancelRefetch: false });
}

export function useGatewayEvents(enabled: boolean, pollCodex = true): LiveConnection {
  const client = useQueryClient();
  const [state, setState] = useState<LiveConnection>(enabled ? "reconnecting" : "offline");

  useEffect(() => {
    if (!enabled) {
      setState("offline");
      return;
    }
    let socket: WebSocket | null = null;
    let stopped = false;
    let cursor = 0;
    let instanceId: string | null = null;
    let lastFrameAt = Date.now();
    let reconnectAttempt = 0;
    let reconnectTimer: number | undefined;
    const trailingThreadTimers = new Map<string, number>();
    const clearThreadTimers = () => {
      for (const timer of trailingThreadTimers.values()) window.clearTimeout(timer);
      trailingThreadTimers.clear();
    };

    const refreshCurrentThread = () => {
      void refreshThreadDetails(client);
    };

    const refreshCurrentView = () => {
      void client.invalidateQueries({ queryKey: ["health"] });
      void refreshThreadLists(client);
      void client.invalidateQueries({ queryKey: ["pending"] });
      refreshCurrentThread();
    };

    const refreshForEvent = (event: GatewayEvent) => {
      const plan = refreshPlanFor(event);
      if (plan === null) return;
      if (plan.health) void client.invalidateQueries({ queryKey: ["health"] });
      if (plan.threads) void refreshThreadLists(client);
      if (plan.pending) void client.invalidateQueries({ queryKey: ["pending"] });
      if (plan.usage) void client.invalidateQueries({ queryKey: ["usage"] });
      if (plan.threadId === undefined) return;
      if (plan.trailing) {
        // Bound refresh latency even during continuous tokens or another busy thread.
        if (trailingThreadTimers.has(plan.threadId)) return;
        const threadId = plan.threadId;
        trailingThreadTimers.set(threadId, window.setTimeout(() => {
          trailingThreadTimers.delete(threadId);
          void refreshThreadDetails(client, plan.threadId);
        }, 500));
        return;
      }
      void refreshThreadDetails(client, plan.threadId);
    };

    const resync = () => {
      cursor = 0;
      clearThreadTimers();
      refreshCurrentView();
    };

    const isVisible = () => document.visibilityState === "visible";
    const threadsPoll = pollCodex ? window.setInterval(() => {
      if (isVisible()) void refreshThreadLists(client);
    }, 5_000) : undefined;
    const threadPoll = pollCodex ? window.setInterval(() => {
      if (isVisible()) refreshCurrentThread();
    }, 9_000) : undefined;

    const scheduleReconnect = (immediate = false) => {
      if (stopped) return;
      window.clearTimeout(reconnectTimer);
      const delayMs = immediate ? 0 : Math.min(15_000, 750 * 2 ** reconnectAttempt) + Math.random() * 400;
      reconnectTimer = window.setTimeout(connect, delayMs);
    };

    const connect = () => {
      if (stopped) return;
      if (needsPairingRecovery(isDesktopEnvironment(), csrfToken())) {
        void refreshCsrfToken().then((restored) => {
          if (stopped) return;
          if (restored !== null) {
            connect();
          } else {
            window.dispatchEvent(new CustomEvent("fangcun-auth-lost"));
          }
        });
        return;
      }
      setState(reconnectAttempt === 0 ? "reconnecting" : "offline");
      try {
        socket = eventSocket(cursor, instanceId);
      } catch {
        setState("offline");
        reconnectAttempt += 1;
        scheduleReconnect(false);
        return;
      }
      const currentSocket = socket;
      currentSocket.addEventListener("open", () => {
        if (stopped || socket !== currentSocket) return;
        lastFrameAt = Date.now();
        reconnectAttempt = 0;
        setState("live");
        refreshCurrentView();
      });
      currentSocket.addEventListener("message", (message) => {
        if (stopped || socket !== currentSocket) return;
        lastFrameAt = Date.now();
        try {
          const parsed = JSON.parse(String(message.data)) as Record<string, unknown>;
          const kind = typeof parsed.kind === "string" ? parsed.kind : "";
          if (kind === "hello") {
            const serverInstance = typeof parsed.instanceId === "string" ? parsed.instanceId : null;
            const head = typeof parsed.head === "number" ? parsed.head : null;
            if (instanceId !== null && serverInstance !== null && instanceId !== serverInstance) {
              instanceId = serverInstance;
              cursor = head ?? 0;
              clearThreadTimers();
              refreshCurrentView();
              return;
            }
            if (serverInstance !== null) instanceId = serverInstance;
            if (cursor === 0 && head !== null) cursor = head;
            return;
          }
          if (kind === "heartbeat") {
            const serverInstance = typeof parsed.instanceId === "string" ? parsed.instanceId : null;
            if (instanceId !== null && serverInstance !== null && instanceId !== serverInstance) {
              instanceId = serverInstance;
              resync();
              currentSocket.close(1000, "resync");
            }
            return;
          }
          const event = parsed as unknown as GatewayEvent;
          if (event.kind === "resync.required" || event.resyncRequired) {
            if (typeof parsed.instanceId === "string") instanceId = parsed.instanceId;
            resync();
            currentSocket.close(1000, "resync");
            return;
          }
          if (typeof event.sequence === "number") {
            if (cursor > 0 && event.sequence !== cursor + 1) resync();
            cursor = Math.max(cursor, event.sequence);
          }
          if (isDesktopEnvironment()) {
            const notification = desktopNotificationFor(event);
            if (notification !== null) {
              void desktopBridge.notifyTaskEvent(notification.event, notification.threadId, notification.turnId).catch(() => undefined);
            }
          }
          if (navigator.userAgent.includes("FangcunAndroid/")) {
            const notification = androidNotificationFor(event);
            if (notification !== null) {
              window.FangcunAndroidNotifications?.notifyTaskEvent(notification.event, notification.threadId, notification.turnId);
            }
          }
          refreshForEvent(event);
        } catch {
          resync();
        }
      });
      currentSocket.addEventListener("close", () => {
        if (stopped || socket !== currentSocket) return;
        setState("offline");
        reconnectAttempt += 1;
        scheduleReconnect(false);
      });
      currentSocket.addEventListener("error", () => currentSocket.close());
    };

    let lastResumeAt = 0;
    const ensureConnected = (force = false) => {
      if (!isVisible() || stopped) return;
      const now = Date.now();
      const staleSocket = socket === null || socket.readyState !== WebSocket.OPEN || now - lastFrameAt > 25_000;
      if (!force && !staleSocket && now - lastResumeAt < 1_000) return;
      if (!force && socket !== null && socket.readyState === WebSocket.OPEN && now - lastFrameAt <= 25_000) {
        refreshCurrentView();
        return;
      }
      lastResumeAt = now;
      window.clearTimeout(reconnectTimer);
      const previousSocket = socket;
      socket = null;
      previousSocket?.close(1000, "resume");
      reconnectAttempt = 0;
      connect();
    };
    const onResume = () => ensureConnected(false);
    const onOnline = () => ensureConnected(true);
    const watchdog = window.setInterval(() => {
      if (isVisible() && !stopped && socket !== null && socket.readyState === WebSocket.OPEN && Date.now() - lastFrameAt > 25_000) {
        ensureConnected(true);
      }
    }, 5_000);
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("fangcun-resume", onResume);
    window.addEventListener("online", onOnline);
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(reconnectTimer);
      window.clearInterval(watchdog);
      clearThreadTimers();
      if (threadsPoll !== undefined) window.clearInterval(threadsPoll);
      if (threadPoll !== undefined) window.clearInterval(threadPoll);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("fangcun-resume", onResume);
      window.removeEventListener("online", onOnline);
      socket?.close(1000, "page closed");
    };
  }, [client, enabled, pollCodex]);

  return state;
}
