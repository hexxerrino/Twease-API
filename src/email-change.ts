import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import { createRandomToken, getCurrentUnixTime, hashString } from "./helpers";
import { OAuthTokensResponse, OtpBody, OtpConfirmBody, OtpInitiationResponse } from "./schemas";
import { verifyEmailProviderToken, type AppEnv, type ClientType } from "./session";
import { validate } from "./validation";
import { createEmailChangeMgr, type VersionedEmailChange } from "./data-layer/versioned-email-change";

const OTP_LIFETIME_SECONDS = 10 * 60;
const EMAIL_TAKEN = "The new address already belongs to a Twease profile";
const SendCodeBody = z.discriminatedUnion("side", [
  z.strictObject({ side: z.literal("current") }),
  z.strictObject({ side: z.literal("new"), email: OtpBody.shape.email.optional() }),
]);
const ConfirmCodeBody = z.strictObject({
  side: z.enum(["current", "new"]),
  code: OtpConfirmBody.shape.code,
});
const EmailProofToken = OAuthTokensResponse.pick({ id_token: true });

type Side = "current" | "new";
type VerificationStatus = "pending" | "sent" | "verified";

function getVerificationStatus(change: VersionedEmailChange, side: Side): VerificationStatus {
  if (change[`${side}_verified_at`] !== null) return "verified";

  return change[`${side}_attempt_id`] === null ? "pending" : "sent";
}

function getClientType(c: Context<EmailChangeEnv>): ClientType {
  return c.get("credentialTransport") === "cookie" ? "web" : "native";
}

async function requestCode(c: Pick<Context<AppEnv>, "env">, email: string, verifier: string, platform: ClientType) {
  try {
    const challenge = await hashString(verifier);
    const response = await c.env.AUTH_SERVICE.initOtp(email, "twease", challenge, platform);
    if (!response.ok) return response.status === 429 ? 429 : 502;
    const result = OtpInitiationResponse.safeParse(await response.json());

    return result.success ? result.data.attempt_id : 502;
  } catch {
    return 502;
  }
}

async function verifyCode(
  c: Pick<Context<AppEnv>, "env">,
  email: string,
  attemptId: string,
  code: string,
  verifier: string,
  platform: ClientType,
) {
  const response = await c.env.AUTH_SERVICE.confirmOtp(email, "twease", code, attemptId, verifier, platform)
    .catch(() => null);
  if (!response) return 502;
  if (response.status === 429) return 429;
  if (response.status === 400 || response.status === 401) return 422;
  if (!response.ok) return 502;

  const result = EmailProofToken.safeParse(await response.json().catch(() => null));
  if (!result.success) return 502;

  try {
    return await verifyEmailProviderToken(c, result.data.id_token) === email ? null : 502;
  } catch {
    return 502;
  }
}

type EmailChangeEnv = {
  Bindings: AppEnv["Bindings"];
  Variables: AppEnv["Variables"] & { emailChange: VersionedEmailChange | null };
};

async function loadEmailChange(c: Context<EmailChangeEnv>, next: Next, startIfMissing = false) {
  const sessionId = c.get("sessionId");
  const manager = sessionId ? createEmailChangeMgr(c.env.DB, sessionId) : null;
  const change = manager ? await (startIfMissing ? manager.getOrCreate() : manager.get()) : null;
  c.set("emailChange", change);

  await next();
}

export const emailChange = new Hono<EmailChangeEnv>();

emailChange.get("/", loadEmailChange, async (c) => {
  const change = c.get("emailChange");
  if (!change) {
    return c.json({ change: null });
  }

  return c.json({
    change: {
      current: { email: change.old_email, status: getVerificationStatus(change, "current") },
      new: change.new_email ? { email: change.new_email, status: getVerificationStatus(change, "new") } : null,
    },
  });
});

emailChange.post(
  "/send",
  validate("json", SendCodeBody),
  (c, next) => loadEmailChange(c, next, c.req.valid("json").side === "current"),
  async (c) => {
    const input = c.req.valid("json");
    const { side } = input;
    const change = c.get("emailChange");
    if (!change) {
      return c.json({ error: "Start a new email change" }, 410);
    }

    const activeSide = change.current_verified_at === null ? "current" : "new";
    if (side !== activeSide || change[`${side}_verified_at`] !== null) {
      return c.json({ error: "This address is no longer awaiting verification" }, 409);
    }

    let email = change.old_email;
    if (input.side === "new") {
      if (change.new_email && input.email && input.email !== change.new_email) {
        return c.json({ error: "Cancel the pending email change first" }, 409);
      }
      const destination = change.new_email ?? input.email;
      if (!destination || destination === change.old_email) {
        return c.json({ error: "Enter a different new email address" }, 400);
      }
      if (!change.new_email && await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(destination).first()) {
        return c.json({ error: EMAIL_TAKEN }, 409);
      }
      email = destination;
    }

    // Advance the snapshot before making the external request.
    if (!await change.update()) return c.json({ error: "Start a new email change" }, 410);

    const verifier = createRandomToken();
    const platform = getClientType(c);
    const codeExpiresAt = getCurrentUnixTime() + OTP_LIFETIME_SECONDS;
    const attempt = await requestCode(c, email, verifier, platform);
    if (typeof attempt === "number") {
      if (change[`${side}_attempt_id`] === null && !await change.delete()) {
        return c.json({ error: "Start a new email change" }, 410);
      }

      return c.json({ error: "Could not send code" }, attempt);
    }

    const expires_at = Math.max(change.expires_at, codeExpiresAt);
    const updated = side === "current"
      ? await change.update({
        current_attempt_id: attempt, current_code_verifier: verifier, current_platform: platform, expires_at,
      })
      : await change.update({
        new_email: email, new_attempt_id: attempt, new_code_verifier: verifier, new_platform: platform, expires_at,
      });
    if (!updated) return c.json({ error: "Start a new email change" }, 410);

    return c.body(null, 204);
  },
);

emailChange.delete("/", loadEmailChange, async (c) => {
  const change = c.get("emailChange");
  if (change && !await change.delete()) return c.json({ error: "The pending email change changed" }, 410);

  return c.body(null, 204);
});

emailChange.post("/confirm", validate("json", ConfirmCodeBody), loadEmailChange, async (c) => {
  const { side, code } = c.req.valid("json");
  const change = c.get("emailChange");
  if (!change) {
    return c.json({ error: "Start a new email change" }, 410);
  }
  if (side === "new" && change.current_verified_at === null) {
    return c.json({ error: "Verify the current address first" }, 409);
  }
  if (side === "current" && change.current_verified_at !== null) return c.body(null, 204);

  const email = side === "current" ? change.old_email : change.new_email;
  if (!email) return c.json({ error: "Enter a new email address first" }, 409);

  if (change[`${side}_verified_at`] === null) {
    const attempt = change[`${side}_attempt_id`];
    const verifier = change[`${side}_code_verifier`];
    const platform = change[`${side}_platform`];
    if (!attempt || !verifier || !platform) return c.json({ error: "Request a code first" }, 409);

    if (!await change.update()) return c.json({ error: "Start a new email change" }, 410);

    const failure = await verifyCode(c, email, attempt, code, verifier, platform);
    if (failure) {
      if (!await change.delete()) return c.json({ error: "Start a new email change" }, 410);

      return c.json({ error: "Could not verify the email address" }, failure);
    }
  }

  if (side === "new") {
    const result = await change.complete(c.get("userId"), email);
    if (result === "updated") return c.body(null, 204);
    if (result === "taken") return c.json({ error: EMAIL_TAKEN }, 409);

    return c.json({ error: "Start a new email change" }, 410);
  }

  const updated = await change.update({
    current_verified_at: getCurrentUnixTime(),
    current_attempt_id: null,
    current_code_verifier: null,
    current_platform: null,
  });
  if (!updated) return c.json({ error: "Start a new email change" }, 410);

  return c.body(null, 204);
});
