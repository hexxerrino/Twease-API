import { getCurrentUnixTime } from "./helpers";

type PushRegistration = {
  id: string;
  token: string;
};

export async function registerPushToken(db: D1Database, userId: string, sessionId: string, token: string) {
  const now = getCurrentUnixTime();
  const [, registration] = await db.batch([
    db.prepare(
      `UPDATE sessions SET fcm_token = NULL WHERE fcm_token = ? AND id != ?
        AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ?
          AND revoked_at IS NULL AND expires_at > ?)`,
    ).bind(token, sessionId, sessionId, userId, now),
    db.prepare(
      `UPDATE sessions SET fcm_token = ? WHERE id = ? AND user_id = ?
        AND revoked_at IS NULL AND expires_at > ?`,
    ).bind(token, sessionId, userId, now),
  ]);

  return registration.meta.changes === 1;
}

export async function getPushRegistrations(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `SELECT id, fcm_token AS token FROM sessions WHERE user_id = ?
      AND fcm_token IS NOT NULL AND revoked_at IS NULL AND expires_at > ?`,
  ).bind(userId, getCurrentUnixTime()).all<PushRegistration>();

  return results;
}

export async function clearPushToken(db: D1Database, { id, token }: PushRegistration) {
  await db.prepare(
    "UPDATE sessions SET fcm_token = NULL WHERE id = ? AND fcm_token = ?",
  ).bind(id, token).run();
}
