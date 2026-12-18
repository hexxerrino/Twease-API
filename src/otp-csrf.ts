import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRandomToken, getCurrentUnixTime, getHttpOnlyCookieOptions, hashString } from "./helpers";
import type { AppEnv } from "./session";

const COOKIE_NAME = "twease_otp_csrf";
const OTP_LIFETIME_SECONDS = 10 * 60; // 10 minutes

function getOtpCookieOptions(c: Context<AppEnv>) {
  const options = getHttpOnlyCookieOptions(c.req.url);

  return { ...options, path: "/", prefix: options.secure ? "host" as const : undefined };
}

export async function createOtpCsrf(c: Context<AppEnv>, attemptId: string): Promise<void> {
  const identifier = createRandomToken();
  const now = getCurrentUnixTime();

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM otp_login_flows WHERE expires_at <= ?").bind(now),
    c.env.DB.prepare(
      "INSERT INTO otp_login_flows (id_hash, attempt_id, expires_at) VALUES (?, ?, ?)",
    ).bind(await hashString(identifier), attemptId, now + OTP_LIFETIME_SECONDS),
  ]);
  setCookie(c, COOKIE_NAME, identifier, {
    ...getOtpCookieOptions(c),
    maxAge: OTP_LIFETIME_SECONDS,
  });
}

export async function getOtpCsrfId(c: Context<AppEnv>, attemptId: string): Promise<string | null> {
  const identifier = getCookie(c, COOKIE_NAME, getOtpCookieOptions(c).prefix);
  if (!identifier) return null;

  const idHash = await hashString(identifier);
  const flow = await c.env.DB.prepare(
    "SELECT id_hash FROM otp_login_flows WHERE id_hash = ? AND attempt_id = ? AND expires_at > ?",
  ).bind(idHash, attemptId, getCurrentUnixTime()).first<{ id_hash: string }>();

  return flow?.id_hash ?? null;
}

export async function clearOtpCsrf(c: Context<AppEnv>, idHash: string): Promise<void> {
  await c.env.DB.prepare("DELETE FROM otp_login_flows WHERE id_hash = ?").bind(idHash).run();
  deleteCookie(c, COOKIE_NAME, getOtpCookieOptions(c));
}
