import { getCurrentUnixTime } from "../helpers";
import type { ClientType } from "../session";

const CHANGE_LIFETIME_SECONDS = 20 * 60;

type Side = "current" | "new";
type EmailChangeFields =
  { new_email: string | null; expires_at: number }
  & Record<`${Side}_attempt_id` | `${Side}_code_verifier`, string | null>
  & Record<`${Side}_platform`, ClientType | null>
  & Record<`${Side}_verified_at`, number | null>;

type EmailChangePatch = Partial<EmailChangeFields>;
type EmailChangeRow = EmailChangeFields & { id: string; old_email: string; version: number };
export type VersionedEmailChange = Readonly<EmailChangeFields & { old_email: string }> & {
  update(patch?: EmailChangePatch): Promise<boolean>;
  delete(): Promise<boolean>;
  complete(userId: string, email: string): Promise<"updated" | "taken" | "stale">;
};

const CURRENT_CHANGE = `email_changes.expires_at > unixepoch()
  AND email_changes.old_email = (
    SELECT users.email FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.id = email_changes.session_id
  ) COLLATE NOCASE`;

const writableColumns = [
  "new_email",
  "expires_at",
  "current_attempt_id",
  "current_code_verifier",
  "current_platform",
  "current_verified_at",
  "new_attempt_id",
  "new_code_verifier",
  "new_platform",
  "new_verified_at",
] as const satisfies readonly (keyof EmailChangePatch)[];

const selectedColumns = `id, version, old_email, ${writableColumns.join(", ")}`;

export function createEmailChangeMgr(db: D1Database, sessionId: string) {
  async function get() {
    const row = await db.prepare(`SELECT ${selectedColumns} FROM email_changes WHERE session_id = ?`)
      .bind(sessionId).first<EmailChangeRow>();
    if (!row) return null;

    if (row.expires_at <= getCurrentUnixTime()) {
      await deleteStaleChange(db, row.id, row.version);
      return null;
    }

    const user = await db.prepare(
      "SELECT users.email FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ?",
    ).bind(sessionId).first<{ email: string | null }>();
    if (row.old_email !== user?.email?.toLowerCase()) {
      await deleteStaleChange(db, row.id, row.version);
      return null;
    }

    return versionedEmailChange(db, row);
  }

  return {
    get,

    async getOrCreate() {
      const existing = await get();
      if (existing) return existing;

      const row = await db.prepare(
        `INSERT INTO email_changes (id, session_id, old_email, expires_at, version)
        SELECT ?, sessions.id, lower(users.email), unixepoch() + ?, 1
        FROM sessions JOIN users ON users.id = sessions.user_id
        WHERE sessions.id = ? AND NULLIF(users.email, '') IS NOT NULL
        ON CONFLICT(session_id) DO NOTHING
        RETURNING ${selectedColumns}`,
      ).bind(crypto.randomUUID(), CHANGE_LIFETIME_SECONDS, sessionId).first<EmailChangeRow>();

      return row ? versionedEmailChange(db, row) : get();
    },
  };
}

function deleteStaleChange(db: D1Database, id: string, version: number) {
  return db.prepare(
    `DELETE FROM email_changes WHERE id = ? AND version = ? AND (${CURRENT_CHANGE}) IS NOT TRUE`,
  ).bind(id, version).run();
}

function versionedEmailChange(db: D1Database, row: EmailChangeRow): VersionedEmailChange {
  const { id, version: initialVersion, ...fields } = row;
  let version = initialVersion;

  const change: VersionedEmailChange = {
    ...fields,
    async update(patch: EmailChangePatch = {}) {
      const columns = writableColumns.filter((column) => patch[column] !== undefined);

      const expectedVersion = version;
      const assignments = [...columns.map((column) => `${column} = ?`), "version = version + 1"].join(", ");
      const updates = columns.map((column) => [column, patch[column]] as const);
      const result = await db.prepare(
        `UPDATE email_changes SET ${assignments}
        WHERE id = ? AND version = ? AND (${CURRENT_CHANGE})`,
      ).bind(...updates.map(([, value]) => value), id, expectedVersion).run();
      if (result.meta.changes !== 1) {
        await deleteStaleChange(db, id, expectedVersion);
        return false;
      }

      version = expectedVersion + 1;
      Object.assign(change, Object.fromEntries(updates));
      return true;
    },

    async delete() {
      const result = await db.prepare("DELETE FROM email_changes WHERE id = ? AND version = ?")
        .bind(id, version).run();

      return result.meta.changes === 1;
    },

    async complete(userId: string, email: string) {
      const expectedVersion = version;
      const [updated, cleared] = await db.batch([
        db.prepare(
          `UPDATE OR IGNORE users SET email = ?, updated_at = unixepoch()
          WHERE id = ? AND email = ?
            AND EXISTS (SELECT 1 FROM email_changes WHERE id = ? AND version = ? AND (${CURRENT_CHANGE}))`,
        ).bind(email, userId, fields.old_email, id, expectedVersion),
        db.prepare(
          `DELETE FROM email_changes WHERE id = ? AND version = ?
            AND (changes() = 1 OR (${CURRENT_CHANGE}))`,
        ).bind(id, expectedVersion),
      ]);
      if (updated.meta.changes === 1) return "updated";
      if (cleared.meta.changes === 1) return "taken";

      await deleteStaleChange(db, id, expectedVersion);
      return "stale";
    },
  };

  return change;
}
