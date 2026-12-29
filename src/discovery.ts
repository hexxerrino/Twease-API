import type { Context } from "hono";
import { getCurrentUnixTime } from "./helpers";
import type { AppEnv } from "./session";

type UserResult = Record<string, unknown>;

export interface DiscoveryProfile {
  id: string;
  name: string;
  bio: string | null;
  gender: string | null;
  age: number;
  location: string | null;
  occupation: string | null;
  education: string | null;
  relationshipGoal: string | null;
  heightCm: number | null;
  interests: string[];
  photoKeys: string[];
}

export interface ProfileSwipe {
  profileId: string;
  direction: "left" | "right";
}

export type SwipeResult =
  | { type: "ok"; matched: boolean }
  | { code: "daily_limit_reached"; resetsInSeconds: number };

export class InvalidDiscoveryRequestError extends Error {}

function parseStringArray(value: unknown): string[] {
  try {
    const items = JSON.parse(String(value ?? "[]")) as unknown;

    return Array.isArray(items)
      ? items.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function calculateAge(birthdate: string): number | null {
  const date = new Date(`${birthdate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;

  const today = new Date();
  let age = today.getUTCFullYear() - date.getUTCFullYear();
  const birthdayHasPassed =
    today.getUTCMonth() > date.getUTCMonth() ||
    (today.getUTCMonth() === date.getUTCMonth() &&
      today.getUTCDate() >= date.getUTCDate());
  if (!birthdayHasPassed) age -= 1;

  return age >= 18 && age <= 120 ? age : null;
}

export async function fetchDiscoveryProfiles(
  c: Context<AppEnv>,
  userId: string,
  limit: number,
  excludeIds: string[],
): Promise<DiscoveryProfile[]> {
  const result = await c.env.DB.prepare(
    `WITH preferences AS (
      SELECT
        COALESCE(discovery_preferences.min_age, 18) AS min_age,
        COALESCE(discovery_preferences.max_age, 100) AS max_age,
        COALESCE(discovery_preferences.preferred_genders_json, '[]')
          AS preferred_genders_json,
        COALESCE(discovery_preferences.preferred_relationship_goals_json, '[]')
          AS preferred_relationship_goals_json
      FROM (SELECT 1)
      LEFT JOIN discovery_preferences ON discovery_preferences.user_id = ?
    )
    SELECT users.id, users.name, users.bio, users.gender, users.birthdate,
      users.location, users.occupation, users.education,
      users.relationship_goal AS relationshipGoal, users.height_cm AS heightCm,
      users.interests_json AS interests,
      (
        SELECT json_group_array(image_key)
        FROM (
          SELECT image_key
          FROM images
          WHERE user_id = users.id AND type = 'default' AND status = 'ready'
          ORDER BY sort_key
        )
      ) AS photoKeys
    FROM users CROSS JOIN preferences
    WHERE users.id != ?
      AND users.profile_completed = 1
      AND users.name IS NOT NULL
      AND users.birthdate IS NOT NULL
      AND date(users.birthdate) <= date(
        'now', printf('-%d years', preferences.min_age)
      )
      AND date(users.birthdate) > date(
        'now', printf('-%d years', preferences.max_age + 1)
      )
      AND (
        json_array_length(preferences.preferred_genders_json) = 0
        OR EXISTS (
          SELECT 1 FROM json_each(preferences.preferred_genders_json)
          WHERE value = users.gender
        )
      )
      AND (
        json_array_length(preferences.preferred_relationship_goals_json) = 0
        OR EXISTS (
          SELECT 1 FROM json_each(preferences.preferred_relationship_goals_json)
          WHERE value = users.relationship_goal
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM profile_swipes
        WHERE profile_swipes.user_id = ? AND profile_swipes.profile_id = users.id
      )
      AND users.id NOT IN (SELECT value FROM json_each(?))
    ORDER BY users.updated_at DESC, users.id
    LIMIT ?`,
  )
    .bind(userId, userId, userId, JSON.stringify(excludeIds), limit)
    .all<UserResult>();

  return result.results.flatMap((user) => {
    const age = calculateAge(String(user.birthdate));
    if (age === null) return [];

    return [
      {
        id: String(user.id),
        name: String(user.name),
        bio: typeof user.bio === "string" ? user.bio : null,
        gender: typeof user.gender === "string" ? user.gender : null,
        age,
        location: typeof user.location === "string" ? user.location : null,
        occupation:
          typeof user.occupation === "string" ? user.occupation : null,
        education: typeof user.education === "string" ? user.education : null,
        relationshipGoal:
          typeof user.relationshipGoal === "string"
            ? user.relationshipGoal
            : null,
        heightCm: typeof user.heightCm === "number" ? user.heightCm : null,
        interests: parseStringArray(user.interests),
        photoKeys: parseStringArray(user.photoKeys),
      },
    ];
  });
}

export async function recordProfileSwipe(
  c: Context<AppEnv>,
  userId: string,
  swipe: ProfileSwipe,
): Promise<{ result: SwipeResult; newLike: boolean }> {
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const start = new Date(now * 1_000); // UTC start of the current day

  start.setUTCHours(0, 0, 0, 0);

  const end = new Date(start); // UTC start of the next day

  end.setUTCDate(end.getUTCDate() + 1);

  const dayStart = Math.floor(start.getTime() / 1_000);
  const dayEnd = Math.floor(end.getTime() / 1_000);
  const configuredLimit = Number(c.env.DAILY_SWIPE_LIMIT);
  const dailyLimit = Number.isInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : 100;
  const isLimitExempt = c.env.SWIPE_LIMIT_EXEMPT_USER_ID === userId;
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO profile_swipes
        (user_id, profile_id, direction, created_at, matched)
      SELECT ?, ?, ?, ?, CASE
        WHEN ? = 'right' AND EXISTS (
          SELECT 1 FROM profile_swipes
          WHERE user_id = ? AND profile_id = ? AND direction = 'right'
        ) THEN 1 ELSE 0
      END
      WHERE ? != ?
        AND EXISTS (SELECT 1 FROM users WHERE id = ?)
        AND (
          ? = 'left'
          OR (
            SELECT COUNT(*) FROM profile_swipes
            WHERE user_id = ? AND direction = 'right'
              AND created_at >= ? AND created_at < ?
          ) < ?
          OR ? = 1
        )`,
    ).bind(
      userId,
      swipe.profileId,
      swipe.direction,
      now,
      swipe.direction,
      swipe.profileId,
      userId,
      userId,
      swipe.profileId,
      swipe.profileId,
      swipe.direction,
      userId,
      dayStart,
      dayEnd,
      dailyLimit,
      isLimitExempt ? 1 : 0,
    ),
    c.env.DB.prepare(
      `SELECT direction, matched FROM profile_swipes
      WHERE user_id = ? AND profile_id = ?`,
    ).bind(userId, swipe.profileId),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS swipeCount FROM profile_swipes
      WHERE user_id = ? AND direction = 'right'
        AND created_at >= ? AND created_at < ?`,
    ).bind(userId, dayStart, dayEnd),
  ]);

  const recordedSwipe = results[1].results[0] as
    | { matched?: unknown }
    | undefined;
  if (recordedSwipe) {
    return {
      result: { type: "ok", matched: Number(recordedSwipe.matched) === 1 },
      newLike: swipe.direction === "right" && results[0].meta.changes > 0,
    };
  }

  const count = results[2].results[0] as { swipeCount?: unknown } | undefined;
  if (
    !isLimitExempt &&
    swipe.direction === "right" &&
    Number(count?.swipeCount) >= dailyLimit
  ) {
    return {
      result: {
        code: "daily_limit_reached",
        resetsInSeconds: Math.max(1, dayEnd - now),
      },
      newLike: false,
    };
  }

  throw new InvalidDiscoveryRequestError(
    "The selected profile cannot be swiped",
  );
}
