import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";
import { exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

test("concurrent Android push requests each refresh an empty Firebase token cache", async () => {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const bothExchangesStarted = Promise.withResolvers();
  let tokenRequests = 0;
  const authorizationHeaders = [];
  const bundle = await build({
    stdin: {
      contents: `
        import { sendAndroidPush } from "./src/firebase.ts";

        export default {
          async fetch(request, env) {
            const token = new URL(request.url).pathname.slice(1);
            return new Response(await sendAndroidPush(env.FCM_SERVICE_ACCOUNT_JSON, token, {
              title: "Twease", body: "You have a new message.",
            }));
          },
        };
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-08-20",
    bindings: {
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        project_id: "test-project",
        client_email: "test@test-project.iam.gserviceaccount.com",
        private_key: await exportPKCS8(privateKey),
      }),
    },
    async outboundService(request) {
      if (request.url === "https://oauth2.googleapis.com/token") {
        const requestNumber = ++tokenRequests;
        if (requestNumber === 2) bothExchangesStarted.resolve();
        await bothExchangesStarted.promise;
        return Response.json({ access_token: `access-${requestNumber}`, expires_in: 3600 });
      }

      assert.equal(request.url, "https://fcm.googleapis.com/v1/projects/test-project/messages:send");
      authorizationHeaders.push(request.headers.get("Authorization"));
      return Response.json({ name: "test-message" });
    },
  }));

  try {
    const responses = await Promise.all([
      worker.dispatchFetch("https://twease.example/device-one"),
      worker.dispatchFetch("https://twease.example/device-two"),
    ]);
    assert.deepEqual(await Promise.all(responses.map((response) => response.text())), ["sent", "sent"]);
    assert.deepEqual(authorizationHeaders.sort(), ["Bearer access-1", "Bearer access-2"]);

    const cachedResponse = await worker.dispatchFetch("https://twease.example/device-three");
    assert.equal(await cachedResponse.text(), "sent");
    assert.equal(tokenRequests, 2);
  } finally {
    bothExchangesStarted.resolve();
    await worker.dispose();
  }
});

test("inbox and chat routes persist participant state and send protected WebSocket events", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const pushEvents = new EventEmitter();
  const pushes = [];
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    external: ["cloudflare:workers"],
    write: false,
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-08-20",
    d1Databases: ["DB"],
    durableObjects: { USER_INBOX: { className: "UserInbox", useSQLite: true } },
    bindings: {
      TWEASE_JWT_PUBLIC_KEY: await exportSPKI(publicKey),
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        project_id: "test-project",
        client_email: "test@test-project.iam.gserviceaccount.com",
        private_key: await exportPKCS8(privateKey),
      }),
    },
    async outboundService(request) {
      if (request.url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "mock-fcm-auth-token", expires_in: 3600 });
      }
      assert.equal(request.url, "https://fcm.googleapis.com/v1/projects/test-project/messages:send");
      assert.equal(request.headers.get("Authorization"), "Bearer mock-fcm-auth-token");
      const { message } = await request.json();
      pushes.push(message);
      pushEvents.emit("push", message);

      if (message.token === "unregistered-token") {
        return Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      }

      return Response.json({ name: "test-message" });
    },
  }));

  async function token(id, lifetime = "15m", sid) {
    return new SignJWT({ sid })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer("twease-api").setAudience("twease").setSubject(id)
      .setExpirationTime(lifetime).sign(privateKey);
  }

  try {
    const db = await worker.getD1Database("DB");
    const schema = await readFile(new URL("../migrations/0001_schema.sql", import.meta.url), "utf8");
    await db.batch(schema.trim().split(/(?<=;)\n\n/).map((statement) => db.prepare(statement)));
    await db.prepare(`INSERT INTO users (id, name, created_at, updated_at)
      VALUES ('alice', 'Alice', 0, 0), ('bob', 'Bob', 0, 0), ('casey', 'Casey', 0, 0)`).run();

    const sequences = await readFile(new URL("../migrations/0003_chat_sender_sequences.sql", import.meta.url), "utf8");
    const statements = sequences.trim().split(/(?<=;)\n\n(?=\S)/);
    await db.batch(statements.flatMap((statement) =>
      statement.startsWith("ALTER TABLE") ? statement.split(/(?<=;)\n/) : [statement]
    ).map((statement) => db.prepare(statement)));

    const [alice, bob, casey] = await Promise.all([token("alice"), token("bob"), token("casey")]);
    async function request(path, accessToken, { body, method, headers } = {}) {
      return worker.dispatchFetch(`https://twease.example${path}`, {
        method: method ?? (body ? "POST" : "GET"),
        headers: {
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    }

    const activeUntil = Math.floor(Date.now() / 1000) + 3600;
    await db.prepare(`INSERT INTO sessions
      (id, user_id, refresh_token_hash, expires_at, created_at, updated_at, revoked_at, fcm_token)
      VALUES
        ('online', 'bob', 'online-hash', ?1, 0, 0, NULL, NULL),
        ('offline', 'bob', 'offline-hash', ?1, 0, 0, NULL, NULL),
        ('revoked', 'bob', 'revoked-hash', ?1, 0, 0, 1, 'revoked-token'),
        ('expired', 'bob', 'expired-hash', 1, 0, 0, NULL, 'expired-token'),
        ('other-user', 'casey', 'other-user-hash', ?1, 0, 0, NULL, NULL)`).bind(activeUntil).run();
    const [onlineAndroid, offlineAndroid, caseySession] = await Promise.all([
      token("bob", "15m", "online"),
      token("bob", "15m", "offline"),
      token("casey", "15m", "other-user"),
    ]);
    const register = (accessToken, token) => request("/api/push-token", accessToken, {
      method: "PUT", body: { token },
    });
    assert.equal((await register(bob, "old-access-token")).status, 401);
    assert.equal((await register(onlineAndroid, "online-token")).status, 204);
    assert.equal((await register(offlineAndroid, "offline-token")).status, 204);
    assert.equal((await register(await token("casey", "15m", "offline"), "online-token")).status, 401);

    const upgrade = { headers: { Upgrade: "websocket" } };
    assert.equal((await request("/api/ws", null, upgrade)).status, 401);
    assert.equal((await request("/api/ws", null, {
      headers: { ...upgrade.headers, Cookie: `__Host-twease_access_token=${bob}`, Origin: "https://other.example" },
    })).status, 403);
    assert.equal((await request("/api/realtime/session-check", await token("bob", "10s"))).status, 401);
    assert.equal((await request("/api/realtime/session-check", bob)).status, 204);

    const aliceSocket = (await request("/api/ws", alice, upgrade)).webSocket;
    const androidSocket = (await request("/api/ws", onlineAndroid, upgrade)).webSocket;
    const bobSocket = (await request("/api/ws", null, {
      headers: { ...upgrade.headers, Cookie: `__Host-twease_access_token=${bob}`, Origin: "https://twease.example" },
    })).webSocket;
    assert.ok(aliceSocket);
    assert.ok(bobSocket);
    assert.ok(androidSocket);
    aliceSocket.accept();
    bobSocket.accept();
    androidSocket.accept();

    const swipe = (accessToken, profileId) => request("/api/users/discovery/swipes", accessToken, {
      body: { swipes: [{ profileId, direction: "right" }] },
    });
    const nextEvent = async (socket) => {
      const [event] = await once(socket, "message", { signal: AbortSignal.timeout(5000) });

      return JSON.parse(event.data);
    };
    const likeEvent = nextEvent(bobSocket);
    const androidLikeEvent = nextEvent(androidSocket);
    const likePush = once(pushEvents, "push", { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(await (await swipe(alice, "bob")).json(), { type: "ok", matched: false });
    assert.deepEqual(await likeEvent, { type: "likes_changed" });
    assert.deepEqual(await androidLikeEvent, { type: "likes_changed" });
    assert.equal((await likePush)[0].token, "offline-token");
    const { likes } = await (await request("/api/likes", bob)).json();
    assert.deepEqual(likes.map(({ id, unseen }) => ({ id, unseen })), [{ id: "alice", unseen: true }]);
    const secondLikeEvent = nextEvent(bobSocket);
    const secondPush = once(pushEvents, "push", { signal: AbortSignal.timeout(5000) });
    await swipe(casey, "bob");
    assert.deepEqual(await secondLikeEvent, { type: "likes_changed" });
    assert.equal((await secondPush)[0].token, "offline-token");
    assert.equal((await request("/api/likes/seen", bob, { body: { ids: ["alice"] } })).status, 204);
    const updatedLikes = (await (await request("/api/likes", bob)).json()).likes;
    assert.equal(updatedLikes.find(({ id }) => id === "alice").unseen, false);
    assert.equal(updatedLikes.find(({ id }) => id === "casey").unseen, true);

    const matchEvents = Promise.all([nextEvent(aliceSocket), nextEvent(bobSocket)]);
    assert.deepEqual(await (await swipe(bob, "alice")).json(), { type: "ok", matched: true });
    assert.deepEqual(await matchEvents, [{ type: "match" }, { type: "match" }]);
    assert.deepEqual(await (await swipe(bob, "alice")).json(), { type: "ok", matched: true });
    const inbox = async (accessToken) => (await (await request("/api/matches", accessToken)).json()).matches;
    const [match] = await inbox(alice);
    assert.equal(match.unseen, true);
    assert.equal((await inbox(alice)).length, 1);
    assert.deepEqual((await (await request("/api/likes", bob)).json()).likes.map(({ id }) => id), ["casey"]);

    const seenPath = `/api/matches/${match.id}/seen`;
    assert.equal((await request(seenPath, casey, { method: "POST" })).status, 404);
    assert.equal((await request(seenPath, alice, { method: "POST" })).status, 204);
    assert.equal((await inbox(alice))[0].unseen, false);
    assert.equal((await inbox(bob))[0].unseen, true);

    const thread = `/api/conversations/${match.id}`;
    const messages = `${thread}/messages`;
    const conversationList = async (accessToken) =>
      (await (await request("/api/conversations", accessToken)).json()).conversations;
    assert.equal((await conversationList(alice))[0].id, match.id);
    assert.deepEqual(await conversationList(casey), []);
    assert.equal((await request(messages, casey)).status, 404);
    const body = { clientId: crypto.randomUUID(), text: "Hi Bob!" };
    assert.equal((await request(messages, casey, { body })).status, 404);
    const expected = { type: "messages_changed", conversationId: match.id };
    const messageEvents = Promise.all([nextEvent(aliceSocket), nextEvent(bobSocket)]);
    const messagePush = once(pushEvents, "push", { signal: AbortSignal.timeout(5000) });
    const concurrentSends = await Promise.all([request(messages, alice, { body }), request(messages, alice, { body })]);
    concurrentSends.sort((a, b) => b.status - a.status);
    const [sent, concurrentReplay] = concurrentSends;
    assert.deepEqual(concurrentSends.map(({ status }) => status), [201, 200]);
    const { message } = await sent.json();
    assert.deepEqual(await concurrentReplay.json(), { message });
    assert.equal(message.senderId, "alice");
    assert.equal(message.senderSequence, 1);
    assert.equal(message.text, body.text);
    assert.deepEqual(await messageEvents, [expected, expected]);
    assert.deepEqual((await messagePush)[0], {
      token: "offline-token",
      notification: { title: "Twease", body: "You have a new message." },
      android: { notification: { channel_id: "inbox" } },
    });
    const replay = await request(messages, alice, { body });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { message });
    assert.equal((await request(messages, alice, { body: { ...body, text: "Different" } })).status, 409);
    const page = await (await request(messages, bob)).json();
    assert.deepEqual(page.messages, [message]);
    assert.equal(page.nextCursor, null);
    assert.equal((await conversationList(bob))[0].unreadCount, 1);
    assert.equal((await conversationList(alice))[0].unreadCount, 0);

    const read = { body: { throughSequence: message.senderSequence } };
    assert.equal((await request(`${thread}/read`, casey, read)).status, 404);
    assert.equal((await request(`${thread}/read`, alice, read)).status, 404);
    assert.equal((await request(`${thread}/read`, bob, { body: { through: message.id } })).status, 400);

    const otherThreadId = "b".repeat(32);
    await db.prepare(
      "INSERT INTO matches (id, user_a_id, user_b_id, created_at) VALUES (?, 'bob', 'casey', 0)",
    ).bind(otherThreadId).run();
    const otherClientId = crypto.randomUUID();
    const otherMessage = await db.prepare(
      `INSERT INTO messages (match_id, sender_id, client_id, text, created_at, sender_sequence)
       VALUES (?, 'bob', ?, 'For Casey', ?, 1) RETURNING id, sender_sequence`,
    ).bind(otherThreadId, otherClientId, message.createdAt).first();
    const crossThreadRead = { body: { throughSequence: otherMessage.sender_sequence } };
    assert.equal((await request(`${thread}/read`, alice, crossThreadRead)).status, 404);
    assert.equal((await conversationList(alice))[0].readThroughSequence, 0);
    const bobConversations = await conversationList(bob);
    assert.deepEqual(bobConversations.map(({ id }) => id), [otherThreadId, match.id]);
    assert.equal(bobConversations[0].lastMessage, "For Casey");

    const readEvents = Promise.all([nextEvent(aliceSocket), nextEvent(bobSocket)]);
    assert.equal((await request(`${thread}/read`, bob, read)).status, 204);
    assert.deepEqual(await readEvents, [expected, expected]);
    assert.equal((await conversationList(bob)).find(({ id }) => id === match.id).unreadCount, 0);
    assert.equal((await conversationList(alice))[0].peerReadThroughSequence, message.senderSequence);

    await db.batch(Array.from({ length: 30 }, (_, index) => db.prepare(
      "INSERT INTO messages (match_id, sender_id, client_id, text, created_at, sender_sequence) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(match.id, "bob", crypto.randomUUID(), "A reply", message.createdAt, index + 1)));
    const firstPage = await (await request(messages, alice)).json();
    assert.equal(firstPage.messages.length, 30);
    assert.equal(firstPage.messages[0].senderSequence, 30);
    assert.equal(firstPage.nextCursor, firstPage.messages.at(-1).id);
    const nextPage = await (await request(`${messages}?before=${firstPage.nextCursor}`, alice)).json();
    assert.deepEqual(nextPage.messages, [message]);
    assert.equal(nextPage.nextCursor, null);

    const latestReply = firstPage.messages[0].senderSequence;
    const aliceRead = (throughSequence) => request(`${thread}/read`, alice, { body: { throughSequence } });
    assert.equal((await aliceRead(latestReply)).status, 204);
    assert.equal((await aliceRead(firstPage.messages[1].senderSequence)).status, 204);
    const [aliceConversation] = await conversationList(alice);
    assert.equal(aliceConversation.readThroughSequence, latestReply);
    assert.equal(aliceConversation.peerReadThroughSequence, message.senderSequence);
    assert.equal(aliceConversation.unreadCount, 0);

    await db.prepare("UPDATE messages SET deleted_at = unixepoch() WHERE id = ?").bind(otherMessage.id).run();
    const otherThread = `/api/conversations/${otherThreadId}`;
    const deletedPage = await (await request(`${otherThread}/messages`, casey)).json();
    assert.equal(deletedPage.messages.length, 1);
    assert.equal(deletedPage.messages[0].id, otherMessage.id);
    assert.equal(deletedPage.messages[0].senderSequence, 1);
    assert.equal(deletedPage.messages[0].text, "Message deleted");
    const [deletedSummary] = await conversationList(casey);
    assert.equal(deletedSummary.lastMessage, "Message deleted");
    assert.equal(deletedSummary.unreadCount, 1);
    const deletedReplay = await request(`${otherThread}/messages`, bob, {
      body: { clientId: otherClientId, text: "For Casey" },
    });
    assert.equal(deletedReplay.status, 200);
    assert.deepEqual(await deletedReplay.json(), { message: deletedPage.messages[0] });
    const acknowledge = (throughSequence) => request(`${otherThread}/read`, casey, { body: { throughSequence } });
    assert.equal((await acknowledge(2)).status, 404);
    assert.equal((await acknowledge(1)).status, 204);
    assert.equal((await conversationList(casey))[0].unreadCount, 0);
    await db.prepare(
      "INSERT INTO messages (match_id, sender_id, client_id, text, created_at, sender_sequence) VALUES (?, 'bob', ?, 'Next', ?, 2)",
    ).bind(otherThreadId, crypto.randomUUID(), message.createdAt).run();
    const afterDeletion = await (await request(`${otherThread}/messages`, casey)).json();
    assert.equal(afterDeletion.messages[0].senderSequence, 2);
    assert.equal((await conversationList(casey))[0].unreadCount, 1);
    assert.equal((await acknowledge(2)).status, 204);
    assert.equal((await conversationList(casey))[0].readThroughSequence, 2);

    await db.prepare("DELETE FROM matches WHERE id = ?").bind(otherThreadId).run();
    assert.equal(await db.prepare("SELECT count(*) AS total FROM messages WHERE match_id = ?")
      .bind(otherThreadId).first("total"), 0);
    assert.equal((await request(`${otherThread}/messages`, casey)).status, 404);
    assert.deepEqual(await conversationList(casey), []);
    assert.deepEqual(pushes.map(({ token }) => token), ["offline-token", "offline-token", "offline-token"]);
    assert.equal((await register(caseySession, "offline-token")).status, 204);
    const registered = await db.prepare("SELECT id FROM sessions WHERE fcm_token = ?").bind("offline-token").first();
    assert.equal(registered.id, "other-user");
    assert.equal((await register(caseySession, "unregistered-token")).status, 204);
    const invalidPush = once(pushEvents, "push", { signal: AbortSignal.timeout(5000) });
    await swipe(alice, "casey");
    assert.equal((await invalidPush)[0].token, "unregistered-token");
    const readToken = () => db.prepare("SELECT fcm_token FROM sessions WHERE id = 'other-user'").first("fcm_token");
    for (let attempt = 0; attempt < 20 && await readToken(); attempt += 1) await sleep(50);
    assert.equal(await readToken(), null);
    aliceSocket.close();
    bobSocket.close();
    androidSocket.close();
  } finally {
    await worker.dispose();
  }
});
