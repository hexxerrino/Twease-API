import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import { decodeJwt, importPKCS8, importSPKI, jwtVerify, SignJWT } from "jose";
import { GOOGLE_ISSUER, GOOGLE_ISSUERS, googleKeys } from "./google-auth";
import type { UserInbox } from "./realtime";
import {
  createRandomToken,
  decodeBase64Url,
  encodeBase64Url,
  getCurrentUnixTime,
  getHttpOnlyCookieOptions,
  hashString,
  isHttpsUrl,
} from "./helpers";

type MagicLinkPlatform = "web" | "mobile";
type MagicLinkOptions = {
  platform?: MagicLinkPlatform;
  magicLinkUrl?: string;
};

type AuthServiceBinding = {
  initMagicLink(
    email: string,
    app: string,
    challenge: string,
    options?: MagicLinkOptions,
  ): Promise<Response>;
  confirmMagicLink(hash: string, app: string, verifier: string): Promise<Response>;
  initOtp(email: string, app: string, challenge: string, platform: ClientType): Promise<Response>;
  confirmOtp(
    email: string,
    app: string,
    code: string,
    attemptId: string,
    verifier: string,
    platform: ClientType,
  ): Promise<Response>;
};

export type Bindings = Omit<CloudflareBindings, "AUTH_SERVICE" | "ALLOW_CORS"> & {
  AUTH_SERVICE: AuthServiceBinding;
  MEDIA_BUCKET: R2Bucket;
  AUTH_JWT_PUBLIC_KEY: string;
  TWEASE_JWT_PRIVATE_KEY: string;
  TWEASE_JWT_PUBLIC_KEY: string;
  OAUTH_TOKEN_ENCRYPTION_KEY: string;
  DAILY_SWIPE_LIMIT?: string | number;
  SWIPE_LIMIT_EXEMPT_USER_ID?: string;
  ALLOW_CORS?: boolean;
  ALLOWED_ORIGINS?: string[];
  ALLOW_INSECURE_AUTH_COOKIES?: boolean;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_AUTH_CLIENT_ID?: string;
  GOOGLE_AUTH_SECRET?: string;
  USER_INBOX: DurableObjectNamespace<UserInbox>;
};

export type Variables = {
  userId: string;
  sessionId: string | null;
  accessExpiresAt: number;
  credentialTransport: CredentialTransport;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};

export type AppUser = { id: string; email: string | null };
export type OAuthTokens = {
  access_token?: string;
  id_token: string;
  refresh_token?: string;
};

export type ClientType = "native" | "web";
type CredentialTransport = "cookie" | "header";
type VerifiedAccess = AppUser & { expiresAt: number; sessionId: string | null };
type OAuthProvider = {
  issuer: string;
  publicKey: string;
};
type ProviderIdentity = {
  provider: string;
  subject: string;
  email: string;
  idTokenExpiresAt: number;
  canLinkByEmail: boolean;
};
type SessionRow = AppUser & { session_id: string; expires_at: number };
export type SessionMutationResult = {
  accessToken: string;
  refreshToken: string;
  transport: CredentialTransport;
};

const ACCESS_TOKEN_COOKIE = "twease_access_token";
const REFRESH_TOKEN_COOKIE = "twease_refresh_token";
const ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60; // 0.25 hours / 0.0104 days
const REFRESH_TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60; // 720 hours / 30 days
const TWEASE_ISSUER = "twease-api";
const TWEASE_AUDIENCE = "twease";
const publicKeyCache = new Map<string, Promise<CryptoKey>>();
const privateKeyCache = new Map<string, Promise<CryptoKey>>();
const encryptionKeyCache = new Map<string, Promise<CryptoKey>>();

export class MixedCredentialsError extends Error {
  constructor() {
    super("Cookie and header credentials cannot be used together");
  }
}

export class ProviderEmailVerificationRequired extends Error {}

function getPublicKey(publicKey: string): Promise<CryptoKey> {
  let importedKey = publicKeyCache.get(publicKey);
  if (!importedKey) {
    importedKey = importSPKI(publicKey, "RS256");
    publicKeyCache.set(publicKey, importedKey);
  }

  return importedKey;
}

function getPrivateKey(privateKey: string): Promise<CryptoKey> {
  let importedKey = privateKeyCache.get(privateKey);
  if (!importedKey) {
    importedKey = importPKCS8(privateKey, "RS256");
    privateKeyCache.set(privateKey, importedKey);
  }

  return importedKey;
}

function getEncryptionKey(encryptionKey: string): Promise<CryptoKey> {
  let importedKey = encryptionKeyCache.get(encryptionKey);
  if (!importedKey) {
    const keyBytes = decodeBase64Url(encryptionKey);
    if (keyBytes.length !== 32) {
      throw new Error("OAuth token encryption key must contain 32 bytes");
    }
    importedKey = crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    encryptionKeyCache.set(encryptionKey, importedKey);
  }

  return importedKey;
}

function getProviders(c: Pick<Context<AppEnv>, "env">): OAuthProvider[] {
  return [
    {
      issuer: "t-auth",
      publicKey: c.env.AUTH_JWT_PUBLIC_KEY,
    },
  ];
}

async function verifyProviderIdToken(
  c: Pick<Context<AppEnv>, "env">,
  idToken: string,
  googleNonce?: string,
): Promise<ProviderIdentity> {
  if (typeof idToken !== "string" || !idToken) throw new Error("Invalid provider ID token");
  let issuer: unknown;
  try {
    issuer = decodeJwt(idToken).iss;
  } catch {
    throw new Error("Invalid provider ID token");
  }
  if (typeof issuer !== "string") throw new Error("Invalid provider ID token issuer");

  const verifyOptions = {
    algorithms: ["RS256"],
    requiredClaims: ["sub", "exp", "email", "email_verified"],
  };
  const google = googleNonce !== undefined;
  let verified;
  if (google) {
    const audience = c.env.GOOGLE_AUTH_CLIENT_ID;
    if (!audience || !GOOGLE_ISSUERS.includes(issuer)) throw new Error("Invalid Google provider");
    verified = await jwtVerify(idToken, googleKeys, {
      ...verifyOptions,
      issuer: GOOGLE_ISSUERS,
      audience,
    });
    if (verified.payload.nonce !== googleNonce ||
      (verified.payload.azp !== undefined && verified.payload.azp !== audience) ||
      (Array.isArray(verified.payload.aud) && verified.payload.aud.length > 1 && verified.payload.azp !== audience)) {
      throw new Error("Invalid Google ID token binding");
    }
  } else {
    const provider = getProviders(c).find((candidate) => candidate.issuer === issuer);
    if (!provider) throw new Error("Unsupported OAuth provider");
    verified = await jwtVerify(idToken, await getPublicKey(provider.publicKey), {
      ...verifyOptions,
      issuer: provider.issuer,
      audience: TWEASE_AUDIENCE,
    });
  }
  const { payload } = verified;
  if (
    typeof payload.sub !== "string" ||
    !payload.sub ||
    typeof payload.exp !== "number" ||
    typeof payload.email !== "string" ||
    !payload.email.trim() ||
    payload.email_verified !== true
  ) {
    throw new Error("Invalid provider ID token claims");
  }

  const email = payload.email.trim().toLowerCase();

  return {
    provider: google ? GOOGLE_ISSUER : issuer,
    subject: payload.sub,
    email,
    idTokenExpiresAt: payload.exp,
    canLinkByEmail: !google || email.endsWith("@gmail.com") ||
      (typeof payload.hd === "string" && payload.hd.length > 0),
  };
}

export async function verifyEmailProviderToken(c: Pick<Context<AppEnv>, "env">, idToken: string): Promise<string> {
  const identity = await verifyProviderIdToken(c, idToken);

  return identity.email;
}

async function encryptProviderTokens(tokens: OAuthTokens, encryptionKey: string): Promise<string> {
  const key = await getEncryptionKey(encryptionKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(tokens)),
  );

  return `${encodeBase64Url(iv)}.${encodeBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptProviderTokens(
  encryptedTokens: string,
  encryptionKey: string,
): Promise<OAuthTokens> {
  const [encodedIv, encodedTokens] = encryptedTokens.split(".");
  if (!encodedIv || !encodedTokens) throw new Error("Invalid encrypted provider tokens");
  const key = await getEncryptionKey(encryptionKey);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decodeBase64Url(encodedIv) },
    key,
    decodeBase64Url(encodedTokens),
  );

  return JSON.parse(new TextDecoder().decode(decrypted)) as OAuthTokens;
}

async function findOrCreateOAuthUser(
  c: Context<AppEnv>,
  identity: ProviderIdentity,
  tokens: OAuthTokens,
): Promise<AppUser> {
  const encryptedTokens = await encryptProviderTokens(tokens, c.env.OAUTH_TOKEN_ENCRYPTION_KEY);
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const canLinkByEmail = Number(identity.canLinkByEmail);
  const candidateUserId = crypto.randomUUID();
  const candidateConnectionId = crypto.randomUUID();
  const batchResults = await c.env.DB.batch<AppUser>([
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO users (id, email, created_at, updated_at) SELECT ?, ?, ?, ? WHERE ?",
    ).bind(candidateUserId, identity.email, now, now, canLinkByEmail),
    c.env.DB.prepare(
      `INSERT INTO oauth_connections
        (id, user_id, provider, provider_user_id, provider_email, encrypted_tokens,
          id_token_expires_at, created_at, updated_at)
      SELECT ?, users.id, ?, ?, ?, ?, ?, ?, ?
      FROM users WHERE users.email = ?
        AND (? OR EXISTS (
          SELECT 1 FROM oauth_connections AS linked
          WHERE linked.provider = ? AND linked.provider_user_id = ? AND linked.user_id = users.id
        ))
      ON CONFLICT(provider, provider_user_id) DO UPDATE SET
        user_id = excluded.user_id,
        provider_email = excluded.provider_email,
        encrypted_tokens = excluded.encrypted_tokens,
        id_token_expires_at = excluded.id_token_expires_at,
        updated_at = excluded.updated_at`,
    ).bind(
      candidateConnectionId,
      identity.provider,
      identity.subject,
      identity.email,
      encryptedTokens,
      identity.idTokenExpiresAt,
      now,
      now,
      identity.email,
      canLinkByEmail,
      identity.provider,
      identity.subject,
    ),
    c.env.DB.prepare(
      `SELECT users.id, users.email FROM oauth_connections
      JOIN users ON users.id = oauth_connections.user_id
      WHERE oauth_connections.provider = ? AND oauth_connections.provider_user_id = ? AND users.email = ?`,
    ).bind(identity.provider, identity.subject, identity.email),
  ]);
  const connectedUser = batchResults[2].results[0];
  if (!connectedUser && !identity.canLinkByEmail) throw new ProviderEmailVerificationRequired();
  if (!connectedUser) throw new Error("Could not create OAuth connection");

  return connectedUser;
}

async function issueAccessToken(user: AppUser, sessionId: string, privateKey: string): Promise<string> {
  const key = await getPrivateKey(privateKey);

  return new SignJWT({ email: user.email, sid: sessionId })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(TWEASE_ISSUER)
    .setAudience(TWEASE_AUDIENCE)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(getCurrentUnixTime() + ACCESS_TOKEN_LIFETIME_SECONDS)
    .sign(key);
}

async function verifyAccessToken(token: string, publicKey: string): Promise<VerifiedAccess> {
  const key = await getPublicKey(publicKey);
  const { payload } = await jwtVerify(token, key, {
    algorithms: ["RS256"],
    issuer: TWEASE_ISSUER,
    audience: TWEASE_AUDIENCE,
    requiredClaims: ["sub", "exp"],
  });
  if (typeof payload.sub !== "string" || !payload.sub ||
    typeof payload.exp !== "number" || !Number.isSafeInteger(payload.exp)) {
    throw new Error("Invalid Twease access token");
  }

  return {
    id: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
    expiresAt: payload.exp,
    sessionId: typeof payload.sid === "string" && payload.sid ? payload.sid : null,
  };
}

export function getBearerToken(c: Context<AppEnv>): string | null {
  const authorization = c.req.header("Authorization");
  if (!authorization) return null;
  const match = /^Bearer (\S+)$/i.exec(authorization);

  return match?.[1] ?? null;
}

function getAuthCookiePrefix(c: Context<AppEnv>): "host" | undefined {
  if (c.env.ALLOW_INSECURE_AUTH_COOKIES === true && !isHttpsUrl(c.req.url)) {
    return undefined;
  }

  return "host";
}

export function hasAuthCookie(c: Context<AppEnv>): boolean {
  const prefix = getAuthCookiePrefix(c);

  return Boolean(getCookie(c, ACCESS_TOKEN_COOKIE, prefix) || getCookie(c, REFRESH_TOKEN_COOKIE, prefix));
}

function getCredential(
  c: Context<AppEnv>,
  cookieName: string,
): { token: string; transport: CredentialTransport } | null {
  const headerToken = getBearerToken(c);
  const cookieToken = getCookie(c, cookieName, getAuthCookiePrefix(c));
  if (headerToken && hasAuthCookie(c)) throw new MixedCredentialsError();
  if (headerToken) return { token: headerToken, transport: "header" };
  if (cookieToken) return { token: cookieToken, transport: "cookie" };

  return null;
}

function setAuthCookies(
  c: Context<AppEnv>,
  accessToken: string,
  refreshToken: string,
): void {
  const options = {
    ...getHttpOnlyCookieOptions(c.req.url),
    path: "/",
    prefix: getAuthCookiePrefix(c),
  };
  setCookie(c, ACCESS_TOKEN_COOKIE, accessToken, {
    ...options,
    maxAge: ACCESS_TOKEN_LIFETIME_SECONDS,
  });
  setCookie(c, REFRESH_TOKEN_COOKIE, refreshToken, {
    ...options,
    maxAge: REFRESH_TOKEN_LIFETIME_SECONDS,
  });
}

export function clearAuthCookies(c: Context<AppEnv>): void {
  const options = { path: "/", prefix: getAuthCookiePrefix(c) };
  deleteCookie(c, ACCESS_TOKEN_COOKIE, options);
  deleteCookie(c, REFRESH_TOKEN_COOKIE, options);
}

async function createLocalSession(
  c: Context<AppEnv>,
  user: AppUser,
  clientType: ClientType,
  signOutOthers: boolean,
): Promise<SessionMutationResult> {
  const sessionId = crypto.randomUUID();
  const accessToken = await issueAccessToken(user, sessionId, c.env.TWEASE_JWT_PRIVATE_KEY);
  const refreshToken = createRandomToken();
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const expiresAt = now + REFRESH_TOKEN_LIFETIME_SECONDS; // 720 hours / 30 days from now
  const insertSession = c.env.DB.prepare(
    `INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(
    sessionId,
    user.id,
    await hashString(refreshToken),
    expiresAt,
    now,
    now,
  );
  if (signOutOthers) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        "UPDATE sessions SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      ).bind(now, now, user.id),
      insertSession,
    ]);
  } else {
    await insertSession.run();
  }

  const transport = clientType === "web" ? "cookie" : "header";
  if (transport === "cookie") setAuthCookies(c, accessToken, refreshToken);

  return { accessToken, refreshToken, transport };
}

export async function createOAuthSession(
  c: Context<AppEnv>,
  tokens: OAuthTokens,
  clientType: ClientType,
  { googleNonce, signOutOthers = false }: { googleNonce?: string; signOutOthers?: boolean } = {},
): Promise<SessionMutationResult> {
  const identity = await verifyProviderIdToken(c, tokens.id_token, googleNonce);
  const user = await findOrCreateOAuthUser(c, identity, tokens);

  return createLocalSession(c, user, clientType, signOutOthers);
}

async function rotateLocalSession(
  c: Context<AppEnv>,
  refreshToken: string,
  transport: CredentialTransport,
): Promise<SessionMutationResult | null> {
  const refreshTokenHash = await hashString(refreshToken);
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const row = await c.env.DB.prepare(
    `SELECT sessions.id AS session_id, sessions.expires_at, users.id, users.email
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.refresh_token_hash = ? AND sessions.revoked_at IS NULL
      AND sessions.expires_at > ?`,
  ).bind(refreshTokenHash, now).first<SessionRow>();
  if (!row) {
    if (transport === "cookie") clearAuthCookies(c);

    return null;
  }

  const user = { id: row.id, email: row.email };
  const accessToken = await issueAccessToken(user, row.session_id, c.env.TWEASE_JWT_PRIVATE_KEY);
  const rotatedRefreshToken = createRandomToken();
  const expiresAt = now + REFRESH_TOKEN_LIFETIME_SECONDS; // 720 hours / 30 days from now
  const result = await c.env.DB.prepare(
    `UPDATE sessions SET refresh_token_hash = ?, expires_at = ?, updated_at = ?
    WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL`,
  ).bind(
    await hashString(rotatedRefreshToken),
    expiresAt,
    now,
    row.session_id,
    refreshTokenHash,
  ).run();
  if (result.meta.changes !== 1) {
    if (transport === "cookie") clearAuthCookies(c);

    return null;
  }
  if (transport === "cookie") setAuthCookies(c, accessToken, rotatedRefreshToken);

  return { accessToken, refreshToken: rotatedRefreshToken, transport };
}

export async function authenticateRequest(
  c: Context<AppEnv>,
): Promise<(VerifiedAccess & { transport: CredentialTransport }) | null> {
  const credential = getCredential(c, ACCESS_TOKEN_COOKIE);
  if (!credential) return null;

  try {
    const user = await verifyAccessToken(credential.token, c.env.TWEASE_JWT_PUBLIC_KEY);

    return { ...user, transport: credential.transport };
  } catch {
    // A late 401 must not delete an access cookie that another request just refreshed.
    return null;
  }
}

export async function refreshSession(
  c: Context<AppEnv>,
): Promise<SessionMutationResult | null> {
  const credential = getCredential(c, REFRESH_TOKEN_COOKIE);
  if (!credential) return null;

  return rotateLocalSession(c, credential.token, credential.transport);
}

export async function removeSession(
  c: Context<AppEnv>,
): Promise<void> {
  const credential = getCredential(c, REFRESH_TOKEN_COOKIE);
  if (credential) {
    const now = getCurrentUnixTime(); // Current Unix time in seconds
    await c.env.DB.prepare(
      `UPDATE sessions SET revoked_at = ?, updated_at = ?
      WHERE refresh_token_hash = ? AND revoked_at IS NULL`,
    ).bind(now, now, await hashString(credential.token)).run();
  }
  if (!credential || credential.transport === "cookie") clearAuthCookies(c);
}
