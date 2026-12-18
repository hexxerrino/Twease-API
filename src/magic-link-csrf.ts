import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import {
  createRandomToken,
  getCurrentUnixTime,
  getHttpOnlyCookieOptions,
  hashString,
} from "./helpers";
import type { AppEnv } from "./session";

const LOGIN_CSRF_COOKIE = "twease_login_csrf";
const LOGIN_CSRF_LIFETIME_SECONDS = 15 * 60; // 0.25 hours / 0.0104 days

function clearLoginCsrfCookie(c: Context<AppEnv>): void {
  deleteCookie(c, LOGIN_CSRF_COOKIE, { path: "/api/auth" });
}

export async function createMagicLinkCsrf(
  c: Context<AppEnv>,
  linkDigest: string,
): Promise<void> {
  const identifier = createRandomToken();
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const expiresAt = now + LOGIN_CSRF_LIFETIME_SECONDS; // 0.25 hours / 0.0104 days from now

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM magic_link_flows WHERE expires_at <= ?").bind(now),
    c.env.DB.prepare(
      `INSERT INTO magic_link_flows (id_hash, link_digest, expires_at, created_at)
      VALUES (?, ?, ?, ?)`,
    ).bind(await hashString(identifier), linkDigest, expiresAt, now),
  ]);

  setCookie(c, LOGIN_CSRF_COOKIE, identifier, {
    ...getHttpOnlyCookieOptions(c.req.url),
    path: "/api/auth",
    maxAge: LOGIN_CSRF_LIFETIME_SECONDS,
  });
}

export async function consumeMagicLinkCsrf(
  c: Context<AppEnv>,
  linkHash: string,
): Promise<boolean> {
  const identifier = getCookie(c, LOGIN_CSRF_COOKIE);
  if (!identifier) return false;

  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const [idHash, linkDigest] = await Promise.all([hashString(identifier), hashString(linkHash)]);
  const result = await c.env.DB.prepare(
    `DELETE FROM magic_link_flows
    WHERE id_hash = ? AND link_digest = ? AND expires_at > ?
    RETURNING id_hash`,
  ).bind(
    idHash,
    linkDigest,
    now,
  ).first<{ id_hash: string }>();

  if (result) clearLoginCsrfCookie(c);

  return Boolean(result);
}
