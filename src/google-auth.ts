import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet } from "jose";
import { z } from "zod";
import { createRandomToken, getCurrentUnixTime, getHttpOnlyCookieOptions, hashString } from "./helpers";
import type { AppEnv, Bindings } from "./session";

export const GOOGLE_ISSUER = "https://accounts.google.com";
export const GOOGLE_ISSUERS = [GOOGLE_ISSUER, "accounts.google.com"];
export const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
export const GOOGLE_NATIVE_CALLBACK = "https://twease.app/gauth-native-callback";
export const GOOGLE_WEB_CALLBACK = "/api/auth/gauth-callback";

const WEB_ORIGIN = "https://twease.app";
const LOCAL_WEB_ORIGIN = "http://localhost:8081";
const ATTEMPT_COOKIE = "twease_google_attempt";
const ATTEMPT_LIFETIME_SECONDS = 10 * 60; // 10 minutes
const CODE_CLAIM_LIFETIME_SECONDS = 10 * 60; // 10 minutes

const GoogleTokenResponse = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});

export function getGoogleWebEndpoints(c: Context<AppEnv>) {
  const url = new URL(c.req.url);
  const redirectUri = new URL(GOOGLE_WEB_CALLBACK, url.origin).href;
  if (url.origin === WEB_ORIGIN) return { redirectUri, appOrigin: WEB_ORIGIN };
  if (url.protocol === "http:" && url.hostname === "localhost" &&
    c.env.ALLOW_INSECURE_AUTH_COOKIES === true && c.env.ALLOW_CORS === true) {
    return { redirectUri, appOrigin: LOCAL_WEB_ORIGIN };
  }
}

function getAttemptCookieOptions(c: Context<AppEnv>) {
  const options = getHttpOnlyCookieOptions(c.req.url);

  return { ...options, path: "/", prefix: options.secure ? "host" as const : undefined };
}

export async function beginGoogleWebAttempt(c: Context<AppEnv>, redirectUri: string, signOutOthers: boolean) {
  const clientId = c.env.GOOGLE_AUTH_CLIENT_ID;
  if (!clientId || !c.env.GOOGLE_AUTH_SECRET) throw new Error("Missing Google configuration");

  const identifier = createRandomToken();
  const state = createRandomToken();
  const nonce = createRandomToken();
  const verifier = createRandomToken();
  const now = getCurrentUnixTime();
  const [idHash, challenge] = await Promise.all([hashString(identifier), hashString(verifier)]);

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM google_web_attempts WHERE expires_at <= ?").bind(now),
    c.env.DB.prepare(
      `INSERT INTO google_web_attempts (id_hash, state, nonce, verifier, expires_at, sign_out_others)
      VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(idHash, state, nonce, verifier, now + ATTEMPT_LIFETIME_SECONDS, Number(signOutOthers)),
  ]);
  setCookie(c, ATTEMPT_COOKIE, identifier, {
    ...getAttemptCookieOptions(c),
    maxAge: ATTEMPT_LIFETIME_SECONDS,
  });

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();

  return url.href;
}

export async function consumeGoogleWebAttempt(c: Context<AppEnv>, state: string) {
  const options = getAttemptCookieOptions(c);
  const identifier = getCookie(c, ATTEMPT_COOKIE, options.prefix);
  const idHash = identifier ? await hashString(identifier) : null;

  const attempt = await c.env.DB.prepare(
    `DELETE FROM google_web_attempts
    WHERE state = ? AND expires_at > ?
    RETURNING id_hash, nonce, verifier, sign_out_others`,
  ).bind(state, getCurrentUnixTime())
    .first<{ id_hash: string; nonce: string; verifier: string; sign_out_others: number }>();
  if (!attempt || attempt.id_hash !== idHash) return null;

  deleteCookie(c, ATTEMPT_COOKIE, options);

  return attempt;
}

export async function claimGoogleCode(db: D1Database, code: string): Promise<boolean> {
  const codeHash = await hashString(code);
  const now = getCurrentUnixTime();
  const [, claim] = await db.batch([
    db.prepare("DELETE FROM google_code_claims WHERE expires_at <= ?").bind(now),
    db.prepare(
      `INSERT INTO google_code_claims (code_hash, expires_at) VALUES (?, ?)
      ON CONFLICT(code_hash) DO NOTHING`,
    ).bind(codeHash, now + CODE_CLAIM_LIFETIME_SECONDS),
  ]);

  return claim.meta.changes === 1;
}

export async function exchangeGoogleCode(
  env: Bindings,
  redirectUri: string,
  code: string,
  verifier: string,
) {
  if (!env.GOOGLE_AUTH_CLIENT_ID || !env.GOOGLE_AUTH_SECRET) throw new Error("Missing Google configuration");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.GOOGLE_AUTH_CLIENT_ID,
      client_secret: env.GOOGLE_AUTH_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  });
  if (response.status === 400) {
    const body = await response.json<{ error?: string }>().catch(() => null);
    if (body?.error === "invalid_grant") return null;
  }
  if (!response.ok) throw new Error("Google token exchange failed");

  const result = GoogleTokenResponse.safeParse(await response.json());
  if (!result.success) throw new Error("Incomplete Google token response");

  return result.data;
}
