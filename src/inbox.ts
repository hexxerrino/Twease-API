import { calculateAge } from "./discovery";
import { getCurrentUnixTime } from "./helpers";

type InboxRow = {
  id: string;
  profileId: string;
  name: string | null;
  birthdate: string | null;
  location: string | null;
  createdAt: number;
  seenAt: number | null;
};

function shapeInboxItem(row: InboxRow) {
  return {
    id: row.id,
    profile: {
      id: row.profileId,
      name: row.name ?? "Twease member",
      age: row.birthdate ? calculateAge(row.birthdate) : null,
      location: row.location,
    },
    createdAt: row.createdAt,
    unseen: row.seenAt === null,
  };
}

export async function fetchMatches(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `SELECT m.id, u.id AS profileId, u.name, u.birthdate, u.location,
      m.created_at AS createdAt,
      CASE WHEN m.user_a_id = ? THEN m.user_a_seen_at ELSE m.user_b_seen_at END AS seenAt
    FROM matches m JOIN users u ON u.id = CASE
      WHEN m.user_a_id = ? THEN m.user_b_id ELSE m.user_a_id END
    WHERE m.user_a_id = ? OR m.user_b_id = ?
    ORDER BY m.created_at DESC, m.id DESC`,
  ).bind(userId, userId, userId, userId).all<InboxRow>();

  return results.map(shapeInboxItem);
}

export async function markMatchSeen(db: D1Database, userId: string, matchId: string) {
  const now = getCurrentUnixTime();
  const result = await db.prepare(
    `UPDATE matches SET
      user_a_seen_at = CASE WHEN user_a_id = ? THEN COALESCE(user_a_seen_at, ?) ELSE user_a_seen_at END,
      user_b_seen_at = CASE WHEN user_b_id = ? THEN COALESCE(user_b_seen_at, ?) ELSE user_b_seen_at END
    WHERE id = ? AND (user_a_id = ? OR user_b_id = ?)`,
  ).bind(userId, now, userId, now, matchId, userId, userId).run();

  return result.meta.changes === 1;
}

export async function fetchLikes(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `SELECT u.id, u.id AS profileId, u.name, u.birthdate, u.location,
      s.created_at AS createdAt, s.seen_at AS seenAt
    FROM profile_swipes s JOIN users u ON u.id = s.user_id
    WHERE s.profile_id = ? AND s.direction = 'right'
      AND NOT EXISTS (
        SELECT 1 FROM matches m
        WHERE m.user_a_id = min(s.user_id, s.profile_id)
          AND m.user_b_id = max(s.user_id, s.profile_id)
      )
    ORDER BY s.created_at DESC, s.user_id DESC`,
  ).bind(userId).all<InboxRow>();

  return results.map(shapeInboxItem);
}

export async function markLikesSeen(db: D1Database, userId: string, ids: string[]) {
  // Mark exactly the likes rendered by the client, including when new likes arrive concurrently.
  await db.prepare(
    `UPDATE profile_swipes SET seen_at = ?
    WHERE profile_id = ? AND direction = 'right' AND seen_at IS NULL
      AND user_id IN (SELECT value FROM json_each(?))`,
  ).bind(getCurrentUnixTime(), userId, JSON.stringify(ids)).run();
}
