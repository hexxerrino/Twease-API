import type { Context } from "hono";
import { getCurrentUnixTime } from "./helpers";
import type { AppEnv } from "./session";

export const PREFERRED_GENDERS = [
  "female",
  "male",
  "non-binary",
  "not-specified",
] as const;

export const PREFERRED_RELATIONSHIP_GOALS = [
  "long-term",
  "short-term-open-long",
  "friendship",
  "figuring-out",
] as const;

export type PreferredGender = typeof PREFERRED_GENDERS[number];
export type PreferredRelationshipGoal =
  typeof PREFERRED_RELATIONSHIP_GOALS[number];

export interface DiscoveryPreferences {
  minAge: number;
  maxAge: number;
  preferredGenders: PreferredGender[];
  preferredRelationshipGoals: PreferredRelationshipGoal[];
}

type PreferenceRow = {
  minAge: number;
  maxAge: number;
  preferredGenders: string;
  preferredRelationshipGoals: string;
};

const DEFAULT_PREFERENCES: DiscoveryPreferences = {
  minAge: 18,
  maxAge: 100,
  preferredGenders: [],
  preferredRelationshipGoals: [],
};

function parsePreferenceList<T extends string>(
  value: string,
  allowedValues: readonly T[],
): T[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const allowed = new Set<string>(allowedValues);

    return parsed.filter(
      (item): item is T => typeof item === "string" && allowed.has(item),
    );
  } catch {
    return [];
  }
}

export async function fetchDiscoveryPreferences(
  c: Context<AppEnv>,
  userId: string,
): Promise<DiscoveryPreferences> {
  const row = await c.env.DB.prepare(
    `SELECT min_age AS minAge, max_age AS maxAge,
      preferred_genders_json AS preferredGenders,
      preferred_relationship_goals_json AS preferredRelationshipGoals
    FROM discovery_preferences WHERE user_id = ?`,
  ).bind(userId).first<PreferenceRow>();
  if (!row) {
    return {
      ...DEFAULT_PREFERENCES,
      preferredGenders: [],
      preferredRelationshipGoals: [],
    };
  }

  return {
    minAge: row.minAge,
    maxAge: row.maxAge,
    preferredGenders: parsePreferenceList(
      row.preferredGenders,
      PREFERRED_GENDERS,
    ),
    preferredRelationshipGoals: parsePreferenceList(
      row.preferredRelationshipGoals,
      PREFERRED_RELATIONSHIP_GOALS,
    ),
  };
}

export async function replaceDiscoveryPreferences(
  c: Context<AppEnv>,
  userId: string,
  preferences: DiscoveryPreferences,
): Promise<DiscoveryPreferences> {
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  await c.env.DB.prepare(
    `INSERT INTO discovery_preferences
      (user_id, min_age, max_age, preferred_genders_json,
        preferred_relationship_goals_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      min_age = excluded.min_age,
      max_age = excluded.max_age,
      preferred_genders_json = excluded.preferred_genders_json,
      preferred_relationship_goals_json = excluded.preferred_relationship_goals_json,
      updated_at = excluded.updated_at`,
  ).bind(
    userId,
    preferences.minAge,
    preferences.maxAge,
    JSON.stringify(preferences.preferredGenders),
    JSON.stringify(preferences.preferredRelationshipGoals),
    now,
    now,
  ).run();

  return preferences;
}
