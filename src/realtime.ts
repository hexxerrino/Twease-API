import { DurableObject } from "cloudflare:workers";
import { sendAndroidPush } from "./firebase";
import { getCurrentUnixTime } from "./helpers";
import { clearPushToken, getPushRegistrations } from "./push-registrations";
import type { Bindings } from "./session";

export type InboxEvent =
  | { type: "match" }
  | { type: "match_removed" }
  | { type: "likes_changed" }
  | { type: "messages_changed"; conversationId: string };

const pushBodies: Partial<Record<InboxEvent["type"], string>> = {
  match: "You have a new match.",
  likes_changed: "Someone liked your profile.",
  messages_changed: "You have a new message.",
};

export class UserInbox extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    const expiresAt = Number(request.headers.get("X-Access-Expires-At"));
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= getCurrentUnixTime()) {
      return new Response(null, { status: 401 });
    }

    const { 0: client, 1: server } = new WebSocketPair();

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ expiresAt, sessionId: request.headers.get("X-Session-Id") });

    const sockets = this.ctx.getWebSockets();

    console.log("UserInbox WebSocket connected", {
      total: sockets.length,
      open: sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length,
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  notify(event: InboxEvent): string[] {
    const message = JSON.stringify(event);
    const now = getCurrentUnixTime();
    const queuedSessions = new Set<string>();
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      try {
        const attachment: unknown = socket.deserializeAttachment();
        const socketState = attachment && typeof attachment === "object" ? attachment : null;
        const expiresAt = socketState && "expiresAt" in socketState ? socketState.expiresAt : attachment;
        if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
          socket.close(4001, "Access token expired");
          continue;
        }

        socket.send(message);
        if (socketState && "sessionId" in socketState && typeof socketState.sessionId === "string") {
          queuedSessions.add(socketState.sessionId);
        }
      } catch (error) {
        console.warn("Could not deliver inbox event to socket", error);
        socket.close(1011, "Inbox delivery failed");
      }
    }

    return [...queuedSessions];
  }

  webSocketMessage(): void {}
}

export function notifyUser(
  env: Bindings,
  ctx: Pick<ExecutionContext, "waitUntil">,
  userId: string,
  event: InboxEvent,
  { push = false }: { push?: boolean } = {},
): void {
  ctx.waitUntil(Promise.resolve().then(async () => {
    const id = env.USER_INBOX.idFromName(userId);
    const queuedSessions = await env.USER_INBOX.get(id).notify(event).catch((error: unknown): string[] => {
      console.warn("Could not notify user inbox", error);

      return [];
    });
    const body = push ? pushBodies[event.type] : undefined;
    const credential = env.FCM_SERVICE_ACCOUNT_JSON;
    if (!body || !credential) return;

    const registrations = await getPushRegistrations(env.DB, userId);
    await Promise.all(registrations.filter(({ id }) => !queuedSessions.includes(id)).map(async (registration) => {
      try {
        const result = await sendAndroidPush(credential, registration.token, { title: "Twease", body });
        if (result === "unregistered") await clearPushToken(env.DB, registration);
      } catch (error) {
        console.warn("Could not send Android notification", error);
      }
    }));
  }).catch((error: unknown) => {
    console.warn("Could not dispatch inbox notification", error);
  }));
}
