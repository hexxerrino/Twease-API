import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const REQUEST_TIMEOUT_MS = 5_000;

const ServiceAccount = z.object({
  project_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  client_email: z.email(),
  private_key: z.string().min(1),
});
const TokenResponse = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });
const SendError = z.object({
  error: z.object({ details: z.array(z.object({ errorCode: z.string().optional() })) }),
});

type FirebaseAccess = { projectId: string; token: string; expiresAt: number };
let cached: { credential: string; access: Promise<FirebaseAccess>; expiresAt: number } | undefined;

async function requestAccess(credential: string): Promise<FirebaseAccess> {
  let accountData: unknown;
  try {
    accountData = JSON.parse(credential);
  } catch {
    throw new Error("Invalid FCM service account configuration");
  }
  const parsed = ServiceAccount.safeParse(accountData);
  if (!parsed.success) throw new Error("Invalid FCM service account configuration");
  const account = parsed.data;
  const key = await importPKCS8(account.private_key, "RS256");
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(account.client_email)
    .setAudience(TOKEN_URL)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`FCM authorization failed (${response.status})`);
  const tokens = TokenResponse.safeParse(await response.json());
  if (!tokens.success) throw new Error("Invalid FCM authorization response");

  return {
    projectId: account.project_id,
    token: tokens.data.access_token,
    expiresAt: Date.now() + tokens.data.expires_in * 1000,
  };
}

function getAccess(credential: string): Promise<FirebaseAccess> {
  if (cached?.credential === credential && cached.expiresAt > Date.now() + 60_000) return cached.access;

  const access = requestAccess(credential).then((result) => {
    if (cached?.access === access) cached.expiresAt = result.expiresAt;

    return result;
  }).catch((error: unknown) => {
    if (cached?.access === access) cached = undefined;

    throw error;
  });
  cached = { credential, access, expiresAt: Infinity };

  return access;
}

export async function sendAndroidPush(
  credential: string,
  token: string,
  notification: { title: string; body: string },
): Promise<"sent" | "unregistered"> {
  const access = await getAccess(credential);
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${access.projectId}/messages:send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: { token, notification, android: { notification: { channel_id: "inbox" } } },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok) return "sent";

  if (response.status === 404) {
    const result = SendError.safeParse(await response.json().catch(() => null));
    if (result.success && result.data.error.details.some((detail) => detail.errorCode === "UNREGISTERED")) {
      return "unregistered";
    }
  }

  throw new Error(`FCM send failed (${response.status})`);
}
