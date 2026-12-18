import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { getBearerToken, hasAuthCookie, type AppEnv } from "./session";

export function isAllowedOrigin(c: Context<AppEnv>, origin: string | undefined): boolean {
  if (!origin || origin === "null") return false;

  return origin === new URL(c.req.url).origin ||
    (c.env.ALLOW_CORS === true && c.env.ALLOWED_ORIGINS?.includes(origin) === true);
}

export const protectWriteOrigin = createMiddleware<AppEnv>(async (c, next) => {
  const { method, path } = c.req;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  // Discovery uses POST to send filters and excluded IDs in the request body.
  if (method === "POST" && path === "/api/users/discovery") return next();

  const origin = c.req.header("Origin");
  if (origin === undefined) {
    if (c.get("credentialTransport") === "header") return next();
    // Login, refresh and logout also accept native requests before access-token auth.
    if (!hasAuthCookie(c) && (getBearerToken(c) || c.req.header("X-Client-Type") === "native")) {
      return next();
    }
  }

  if (!isAllowedOrigin(c, origin)) {
    return c.json({ error: "Origin not allowed" }, 403);
  }

  return next();
});
