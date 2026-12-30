import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { emailChange } from "./email-change";
import { consumeMagicLinkCsrf, createMagicLinkCsrf } from "./magic-link-csrf";
import { clearOtpCsrf, createOtpCsrf, getOtpCsrfId } from "./otp-csrf";
import {
  authenticateRequest,
  clearAuthCookies,
  createOAuthSession,
  MixedCredentialsError,
  ProviderEmailVerificationRequired,
  refreshSession,
  removeSession,
  type AppEnv,
  type ClientType,
} from "./session";
import { fetchUser, getUserFields, ProfileCompletionError, updateUser } from "./user";
import {
  fetchDiscoveryProfiles,
  InvalidDiscoveryRequestError,
  recordProfileSwipe,
} from "./discovery";
import {
  fetchDiscoveryPreferences,
  replaceDiscoveryPreferences,
} from "./discovery-preferences";
import {
  ClientTypeHeaders,
  DiscoveryBody,
  GoogleConfirmBody,
  GoogleNativeHeaders,
  GoogleRejectBody,
  GoogleWebCallbackQuery,
  GoogleWebStartHeaders,
  LikesSeenBody,
  MagicLinkBody,
  MagicLinkConfirmBody,
  MagicLinkConfirmParams,
  MagicLinkInitiationResponse,
  MatchParams,
  MessagesQuery,
  OAuthTokensResponse,
  OtpBody,
  OtpConfirmBody,
  OtpInitiationResponse,
  PushRegistrationBody,
  ReadConversationBody,
  ReplaceDiscoveryPreferencesBody,
  SendMessageBody,
  SwipesBody,
  UpdateCurrentUserBody,
} from "./schemas";
import { validate } from "./validation";
import { getCurrentUnixTime } from "./helpers";
import {
  fetchLikes,
  fetchMatches,
  markLikesSeen,
  markMatchSeen,
} from "./inbox";
import { notifyUser } from "./realtime";
import { createConversationManager } from "./data-layer/conversations";
import { isAllowedOrigin, protectWriteOrigin } from "./request-origin";
import { registerPushToken } from "./push-registrations";
import {
  beginGoogleWebAttempt,
  claimGoogleCode,
  consumeGoogleWebAttempt,
  exchangeGoogleCode,
  getGoogleWebEndpoints,
  GOOGLE_NATIVE_CALLBACK,
  GOOGLE_WEB_CALLBACK,
} from "./google-auth";
import { deleteUserImageObjects, images, profileImages } from "./controllers/images";
import { purgeProfileImageCache } from "./profile-image-cache";

export { ProfileImageCache } from "./profile-image-cache";
export { UserInbox } from "./realtime";

const app = new Hono<AppEnv>();

const PUBLIC_ROUTES = [
  "POST /api/auth/magic-link",
  "POST /api/auth/magic-link-confirm/:hash",
  "POST /api/auth/otp",
  "POST /api/auth/otp-confirm",
  "POST /api/auth/google-start",
  `GET ${GOOGLE_WEB_CALLBACK}`,
  "POST /api/auth/google-confirm",
  "POST /api/auth/google-reject",
  "POST /api/auth/refresh",
  "POST /api/auth/logout",
].map((route) => {
  const [method, pattern] = route.split(" ");

  return { method, segments: pattern.split("/") };
});

function isPublic(method: string, path: string): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === "OPTIONS") return true;

  const pathSegments = path.split("/");

  return PUBLIC_ROUTES.some(
    (route) =>
      route.method === normalizedMethod &&
      route.segments.length === pathSegments.length &&
      route.segments.every((segment, index) =>
        segment.startsWith(":")
          ? pathSegments[index] !== ""
          : segment === pathSegments[index],
      ),
  );
}

app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/ws") return next();

  c.header("Cache-Control", "no-store");
  if (!c.env.ALLOW_CORS) return next();
  const allowed = c.env.ALLOWED_ORIGINS ?? [];

  return cors({
    origin: (origin) => (allowed.includes(origin) ? origin : ""),
    credentials: true,
    allowHeaders: ["Content-Type", "Authorization", "X-Client-Type"],
  })(c, next);
});

app.use("*", async (c, next) => {
  if (isPublic(c.req.method, c.req.path)) {
    return next();
  }

  try {
    const user = await authenticateRequest(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);

    c.set("userId", user.id);
    c.set("sessionId", user.sessionId);
    c.set("accessExpiresAt", user.expiresAt);
    c.set("credentialTransport", user.transport);

    return next();
  } catch (error) {
    if (error instanceof MixedCredentialsError) {
      return c.json({ error: error.message }, 400);
    }

    throw error;
  }
});

app.use("/api/*", protectWriteOrigin);
app.route("/api/users/me/email-change", emailChange);
app.route("/api/users/me/images", images);
app.route("/api/images", profileImages);

app.get("/api/realtime/session-check", (c) => {
  if (c.get("accessExpiresAt") - getCurrentUnixTime() < 15) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  return c.body(null, 204);
});

app.get("/api/ws", (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "WebSocket upgrade required" }, 426);
  }

  if (
    c.get("credentialTransport") === "cookie" &&
    !isAllowedOrigin(c, c.req.header("Origin"))
  ) {
    return c.json({ error: "Origin not allowed" }, 403);
  }

  const id = c.env.USER_INBOX.idFromName(c.get("userId"));
  const sessionId = c.get("sessionId");

  return c.env.USER_INBOX.get(id).fetch("https://inbox.internal/ws", {
    headers: {
      Upgrade: "websocket",
      "X-Access-Expires-At": String(c.get("accessExpiresAt")),
      ...(sessionId ? { "X-Session-Id": sessionId } : {}),
    },
  });
});

app.put(
  "/api/push-token",
  validate("json", PushRegistrationBody),
  async (c) => {
    if (c.get("credentialTransport") !== "header") {
      return c.json(
        { error: "Push registration requires bearer credentials" },
        403,
      );
    }
    const sessionId = c.get("sessionId");
    if (!sessionId) return c.json({ error: "Unauthorized" }, 401);

    const registered = await registerPushToken(
      c.env.DB,
      c.get("userId"),
      sessionId,
      c.req.valid("json").token,
    );

    return registered
      ? c.body(null, 204)
      : c.json({ error: "Unauthorized" }, 401);
  },
);

app.get("/api/matches", async (c) => {
  const matches = await fetchMatches(c.env.DB, c.get("userId"));

  return c.json({ matches });
});

app.post("/api/matches/:id/seen", validate("param", MatchParams), async (c) => {
  const updated = await markMatchSeen(
    c.env.DB,
    c.get("userId"),
    c.req.valid("param").id,
  );

  return updated
    ? c.body(null, 204)
    : c.json({ error: "Match not found" }, 404);
});

app.get("/api/likes", async (c) => {
  const likes = await fetchLikes(c.env.DB, c.get("userId"));

  return c.json({ likes });
});

app.post("/api/likes/seen", validate("json", LikesSeenBody), async (c) => {
  await markLikesSeen(c.env.DB, c.get("userId"), c.req.valid("json").ids);

  return c.body(null, 204);
});

function notifyConversationChanged(
  c: Context<AppEnv>,
  conversationId: string,
  peerId: string,
  push = false,
) {
  const event = { type: "messages_changed", conversationId } as const;
  notifyUser(c.env, c.executionCtx, peerId, event, { push });
  notifyUser(c.env, c.executionCtx, c.get("userId"), event);
}

app.get("/api/conversations", async (c) => {
  const manager = createConversationManager(c.env.DB, c.get("userId"));
  const conversations = await manager.list();

  return c.json({ conversations });
});

app.get(
  "/api/conversations/:id/messages",
  validate("param", MatchParams),
  validate("query", MessagesQuery),
  async (c) => {
    const { id } = c.req.valid("param");
    const { before } = c.req.valid("query");
    const manager = createConversationManager(c.env.DB, c.get("userId"));
    const conversation = await manager.get(id);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);

    const page = await conversation.getMessages(before);
    return page
      ? c.json(page)
      : c.json({ error: "Conversation not found" }, 404);
  },
);

app.post(
  "/api/conversations/:id/messages",
  validate("param", MatchParams),
  validate("json", SendMessageBody),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const manager = createConversationManager(c.env.DB, c.get("userId"));
    const conversation = await manager.get(id);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);

    const result = await conversation.sendMessage(input);
    if (!result) return c.json({ error: "Conversation not found" }, 404);
    if (!result.matchesInput) {
      return c.json({ error: "Message ID already used" }, 409);
    }

    if (result.created)
      notifyConversationChanged(c, id, conversation.peerId, true);

    return c.json({ message: result.message }, result.created ? 201 : 200);
  },
);

app.post(
  "/api/conversations/:id/read",
  validate("param", MatchParams),
  validate("json", ReadConversationBody),
  async (c) => {
    const { id } = c.req.valid("param");
    const manager = createConversationManager(c.env.DB, c.get("userId"));
    const conversation = await manager.get(id);
    if (!conversation) return c.json({ error: "Message not found" }, 404);

    const result = await conversation.markRead(
      c.req.valid("json").throughSequence,
    );
    if (!result) return c.json({ error: "Message not found" }, 404);
    if (result.changed) notifyConversationChanged(c, id, conversation.peerId);

    return c.body(null, 204);
  },
);

async function completeProviderSignIn(
  c: Context<AppEnv>,
  response: Response,
  clientType: ClientType,
  signOutOthers?: boolean,
) {
  const parsedTokens = OAuthTokensResponse.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsedTokens.success) {
    return c.json({ error: "Auth service returned incomplete tokens" }, 502);
  }

  try {
    const session = await createOAuthSession(c, parsedTokens.data, clientType, {
      signOutOthers,
    });

    return clientType === "native"
      ? c.json({
          access_token: session.accessToken,
          refresh_token: session.refreshToken,
        })
      : c.json({ ok: true });
  } catch (error) {
    console.error("Could not create session", error);

    return c.json({ error: "Could not complete sign-in" }, 502);
  }
}

app.post(
  "/api/auth/magic-link",
  validate("header", ClientTypeHeaders),
  validate("json", MagicLinkBody),
  async (c) => {
    const clientType = c.req.valid("header")["x-client-type"];
    const { email, code_challenge: challenge } = c.req.valid("json");
    const response = await c.env.AUTH_SERVICE.initMagicLink(
      email,
      "twease",
      challenge,
      { platform: clientType === "web" ? "web" : "mobile" },
    );
    if (!response.ok) {
      return c.json({ error: "Could not send sign-in link" }, 502);
    }
    if (clientType === "web") {
      const initiation = MagicLinkInitiationResponse.safeParse(
        await response.json().catch(() => null),
      );
      if (!initiation.success) {
        return c.json({ error: "Could not start browser sign-in" }, 502);
      }

      await createMagicLinkCsrf(c, initiation.data.link_digest);
    }

    return c.json({ ok: true });
  },
);

app.post(
  "/api/auth/magic-link-confirm/:hash",
  validate("header", ClientTypeHeaders),
  validate("param", MagicLinkConfirmParams),
  validate("json", MagicLinkConfirmBody),
  async (c) => {
    const clientType = c.req.valid("header")["x-client-type"];
    const { hash } = c.req.valid("param");
    const { code_verifier: verifier, sign_out_others: signOutOthers } =
      c.req.valid("json");
    if (clientType === "web" && !(await consumeMagicLinkCsrf(c, hash))) {
      return c.json(
        { error: "This sign-in flow was not started in this browser" },
        401,
      );
    }
    const response = await c.env.AUTH_SERVICE.confirmMagicLink(
      hash,
      "twease",
      verifier,
    );
    if (!response.ok) {
      return c.json({ error: "Sign-in link is invalid or expired" }, 401);
    }

    return completeProviderSignIn(c, response, clientType, signOutOthers);
  },
);

app.post(
  "/api/auth/google-start",
  validate("header", GoogleWebStartHeaders),
  async (c) => {
    const endpoints = getGoogleWebEndpoints(c);
    if (!endpoints || c.req.valid("header").origin !== endpoints.appOrigin) {
      return c.json(
        { error: "Google sign-in is unavailable on this origin" },
        403,
      );
    }

    try {
      const url = await beginGoogleWebAttempt(
        c,
        endpoints.redirectUri,
        c.req.query("sign_out_others") === "true",
      );

      return c.json({ url });
    } catch {
      return c.json({ error: "Could not start Google sign-in" }, 502);
    }
  },
);

app.get(
  GOOGLE_WEB_CALLBACK,
  async (c, next) => {
    c.header("Referrer-Policy", "no-referrer");

    return next();
  },
  validate("query", GoogleWebCallbackQuery),
  async (c) => {
    const endpoints = getGoogleWebEndpoints(c);
    if (!endpoints)
      return c.json(
        { error: "Google sign-in is unavailable on this origin" },
        403,
      );

    const destination = new URL("/gauth-callback", endpoints.appOrigin);
    const fail = (status: "failed" | "email-code") => {
      destination.searchParams.set("status", status);

      return c.redirect(destination.href, 303);
    };
    const { state, code, error } = c.req.valid("query");
    if (!code && (!state || !error)) return fail("failed");

    try {
      if (code && !(await claimGoogleCode(c.env.DB, code)))
        return fail("failed");
      const attempt = state ? await consumeGoogleWebAttempt(c, state) : null;
      if (!attempt || error || !code) return fail("failed");

      const tokens = await exchangeGoogleCode(
        c.env,
        endpoints.redirectUri,
        code,
        attempt.verifier,
      );
      if (!tokens) return fail("failed");

      await createOAuthSession(c, tokens, "web", {
        googleNonce: attempt.nonce,
        signOutOthers: attempt.sign_out_others === 1,
      });

      return c.redirect(destination.href, 303);
    } catch (cause) {
      return fail(
        cause instanceof ProviderEmailVerificationRequired
          ? "email-code"
          : "failed",
      );
    }
  },
);

app.post(
  "/api/auth/google-confirm",
  validate("header", GoogleNativeHeaders),
  validate("json", GoogleConfirmBody),
  async (c) => {
    const {
      code,
      code_verifier,
      nonce,
      sign_out_others: signOutOthers,
    } = c.req.valid("json");

    try {
      if (!(await claimGoogleCode(c.env.DB, code))) {
        return c.json(
          { error: "Google sign-in code is invalid or expired" },
          401,
        );
      }

      const tokens = await exchangeGoogleCode(
        c.env,
        GOOGLE_NATIVE_CALLBACK,
        code,
        code_verifier,
      );
      if (!tokens)
        return c.json(
          { error: "Google sign-in code is invalid or expired" },
          401,
        );
      const session = await createOAuthSession(c, tokens, "native", {
        googleNonce: nonce,
        signOutOthers,
      });

      return c.json({
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
      });
    } catch (error) {
      if (error instanceof ProviderEmailVerificationRequired) {
        return c.json(
          { error: "Sign in with an email code for this address" },
          409,
        );
      }

      return c.json({ error: "Could not complete Google sign-in" }, 502);
    }
  },
);

app.post(
  "/api/auth/google-reject",
  validate("header", GoogleNativeHeaders),
  validate("json", GoogleRejectBody),
  async (c) => {
    try {
      await claimGoogleCode(c.env.DB, c.req.valid("json").code);

      return c.body(null, 204);
    } catch {
      return c.json({ error: "Could not record rejected Google sign-in" }, 503);
    }
  },
);

app.post(
  "/api/auth/otp",
  validate("header", ClientTypeHeaders),
  validate("json", OtpBody),
  async (c) => {
    const clientType = c.req.valid("header")["x-client-type"];
    const { email, code_challenge: challenge } = c.req.valid("json");
    const response = await c.env.AUTH_SERVICE.initOtp(
      email,
      "twease",
      challenge,
      clientType,
    );
    if (response.status === 429)
      return c.json({ error: "Too many sign-in codes requested" }, 429);
    if (response.status === 400)
      return c.json({ error: "Invalid email address" }, 400);
    if (!response.ok)
      return c.json({ error: "Could not send sign-in code" }, 502);

    const initiation = OtpInitiationResponse.safeParse(
      await response.json().catch(() => null),
    );
    if (!initiation.success)
      return c.json({ error: "Could not start sign-in" }, 502);
    if (clientType === "web")
      await createOtpCsrf(c, initiation.data.attempt_id);

    return c.json({ attempt_id: initiation.data.attempt_id });
  },
);

app.post(
  "/api/auth/otp-confirm",
  validate("header", ClientTypeHeaders),
  validate("json", OtpConfirmBody),
  async (c) => {
    const clientType = c.req.valid("header")["x-client-type"];
    const {
      email,
      code,
      attempt_id: attemptId,
      code_verifier: verifier,
      sign_out_others: signOutOthers,
    } = c.req.valid("json");
    const csrfId =
      clientType === "web" ? await getOtpCsrfId(c, attemptId) : null;
    if (clientType === "web" && !csrfId) {
      return c.json(
        { error: "This sign-in flow was not started in this browser" },
        401,
      );
    }

    const response = await c.env.AUTH_SERVICE.confirmOtp(
      email,
      "twease",
      code,
      attemptId,
      verifier,
      clientType,
    );
    if (response.status === 401)
      return c.json({ error: "Sign-in code is invalid or expired" }, 401);
    if (response.status === 400)
      return c.json({ error: "Invalid email or sign-in code" }, 400);
    if (!response.ok) {
      return c.json({ error: "Could not confirm sign-in code" }, 502);
    }

    if (csrfId) await clearOtpCsrf(c, csrfId);

    return completeProviderSignIn(c, response, clientType, signOutOthers);
  },
);

app.get("/api/users/me", async (c) => {
  const user = await fetchUser(c, c.get("userId"));

  return user ? c.json({ user }) : c.json({ error: "User not found" }, 404);
});

app.get("/api/users/me/discovery-preferences", async (c) => {
  const preferences = await fetchDiscoveryPreferences(c, c.get("userId"));

  return c.json({ preferences });
});

app.put(
  "/api/users/me/discovery-preferences",
  validate("json", ReplaceDiscoveryPreferencesBody),
  async (c) => {
    const preferences = await replaceDiscoveryPreferences(
      c,
      c.get("userId"),
      c.req.valid("json"),
    );

    return c.json({ preferences });
  },
);

app.post("/api/users/discovery", validate("json", DiscoveryBody), async (c) => {
  const { limit, excludeIds } = c.req.valid("json");
  const profiles = await fetchDiscoveryProfiles(
    c,
    c.get("userId"),
    limit,
    excludeIds,
  );

  return c.json({ profiles });
});

app.post(
  "/api/users/discovery/swipes",
  validate("json", SwipesBody),
  async (c) => {
    const [swipe] = c.req.valid("json").swipes;
    const userId = c.get("userId");

    try {
      const { result, newLike } = await recordProfileSwipe(c, userId, swipe);
      if (newLike && "matched" in result && c.env.USER_INBOX) {
        notifyUser(
          c.env,
          c.executionCtx,
          swipe.profileId,
          {
            type: result.matched ? "match" : "likes_changed",
          },
          { push: true },
        );
        if (result.matched)
          notifyUser(c.env, c.executionCtx, userId, { type: "match" });
      }

      return c.json(result);
    } catch (error) {
      if (error instanceof InvalidDiscoveryRequestError) {
        return c.json({ error: error.message }, 400);
      }

      throw error;
    }
  },
);

app.patch(
  "/api/users/me",
  validate("json", UpdateCurrentUserBody),
  async (c) => {
    const { data, fields: requestedFields } = c.req.valid("json");
    const fields = getUserFields(requestedFields);
    try {
      const user = await updateUser(c, c.get("userId"), data, fields);

      return user ? c.json({ user }) : c.json({ error: "User not found" }, 404);
    } catch (error) {
      if (error instanceof ProfileCompletionError) {
        return c.json({ error: error.code }, error.code === "profile_photo_required" ? 409 : 400);
      }

      throw error;
    }
  },
);

app.delete("/api/users/me", async (c) => {
  const sessionId = c.get("sessionId");
  if (!sessionId) return c.json({ error: "Unauthorized" }, 401);

  const userId = c.get("userId");
  const { DB, MEDIA_BUCKET } = c.env;

  const deletion = await DB.prepare(
    `DELETE FROM users WHERE id = ?
     AND EXISTS (
       SELECT 1 FROM sessions WHERE id = ? AND user_id = users.id
         AND revoked_at IS NULL AND expires_at > ?
     )`,
  ).bind(userId, sessionId, getCurrentUnixTime()).run();
  if (deletion.meta.changes === 0) return c.json({ error: "Unauthorized" }, 401);

  await Promise.all([
    deleteUserImageObjects(MEDIA_BUCKET, userId).catch((error) => {
      console.error("Could not list account images in R2", userId, error);
    }),
    purgeProfileImageCache(c.executionCtx, { userId }),
  ]);

  if (c.get("credentialTransport") === "cookie") clearAuthCookies(c);
  return c.body(null, 204);
});

app.post("/api/auth/refresh", async (c) => {
  try {
    const session = await refreshSession(c);
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    return session.transport === "header"
      ? c.json({
          access_token: session.accessToken,
          refresh_token: session.refreshToken,
        })
      : c.json({ ok: true });
  } catch (error) {
    if (error instanceof MixedCredentialsError) {
      return c.json({ error: error.message }, 400);
    }

    throw error;
  }
});

app.post("/api/auth/logout", async (c) => {
  try {
    await removeSession(c);

    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof MixedCredentialsError) {
      return c.json({ error: error.message }, 400);
    }

    throw error;
  }
});

export default app;
