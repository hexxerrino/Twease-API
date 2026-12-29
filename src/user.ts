import type { Context } from "hono";
import { userHasReadyPhoto } from "./data-layer/gallery";
import { getCurrentUnixTime } from "./helpers";
import type { AppEnv } from "./session";

export const USER_FIELD_NAMES = [
  "id",
  "email",
  "name",
  "bio",
  "gender",
  "birthdate",
  "location",
  "occupation",
  "education",
  "relationshipGoal",
  "heightCm",
  "interests",
  "profileImageUrl",
  "profileCompleted",
  "profileSkipped",
] as const;

export const WRITABLE_USER_FIELD_NAMES = [
  "name",
  "bio",
  "gender",
  "birthdate",
  "location",
  "occupation",
  "education",
  "relationshipGoal",
  "heightCm",
  "interests",
  "profileImageUrl",
  "profileCompleted",
  "profileSkipped",
] as const;

const USER_FIELDS = {
  id: "id",
  email: "email",
  name: "name",
  bio: "bio",
  gender: "gender",
  birthdate: "birthdate",
  location: "location",
  occupation: "occupation",
  education: "education",
  relationshipGoal: "relationship_goal",
  heightCm: "height_cm",
  interests: "interests_json",
  profileImageUrl: "profile_image_url",
  profileCompleted: "profile_completed",
  profileSkipped: "profile_skipped",
} as const;

const WRITABLE_USER_FIELDS = {
  name: "name",
  bio: "bio",
  gender: "gender",
  birthdate: "birthdate",
  location: "location",
  occupation: "occupation",
  education: "education",
  relationshipGoal: "relationship_goal",
  heightCm: "height_cm",
  interests: "interests_json",
  profileImageUrl: "profile_image_url",
  profileCompleted: "profile_completed",
  profileSkipped: "profile_skipped",
} as const;

export type UserField = keyof typeof USER_FIELDS;
export class ProfileCompletionError extends Error {
  constructor(public readonly code: "profile_details_required" | "profile_photo_required") {
    super(code);
  }
}

type WritableUserField = keyof typeof WRITABLE_USER_FIELDS;
type UserResult = Record<string, unknown>;
const ALL_USER_FIELDS = [...USER_FIELD_NAMES];

function isWritableUserField(field: string): field is WritableUserField {
  return Object.hasOwn(WRITABLE_USER_FIELDS, field);
}

function getSelectClause(fields: UserField[]): string {
  return fields
    .map((field) => `${USER_FIELDS[field]} AS ${field}`)
    .join(", ");
}

function normalizeUser(user: UserResult, fields: UserField[]): UserResult {
  for (const field of fields) {
    if (field === "profileCompleted" || field === "profileSkipped") {
      user[field] = user[field] === 1;
    }
    if (field === "interests") {
      user[field] = parseInterests(user[field]);
    }
  }

  return user;
}

function parseInterests(value: unknown): string[] {
  try {
    const interests = JSON.parse(String(value ?? "[]")) as unknown;

    return Array.isArray(interests)
      ? interests.filter((interest): interest is string => typeof interest === "string")
      : [];
  } catch {
    return [];
  }
}

export function getUserFields(fields?: UserField[]): UserField[] {
  return fields ?? [...ALL_USER_FIELDS];
}

function normalizeUpdate(field: WritableUserField, value: unknown): string | number | null {
  if (field === "profileCompleted" || field === "profileSkipped") {
    if (typeof value !== "boolean") {
      throw new Error(`${field} must be a boolean`);
    }

    return value ? 1 : 0;
  }
  if (field === "heightCm") {
    if (value === null) return null;
    if (!Number.isInteger(value) || (value as number) < 120 || (value as number) > 230) {
      throw new Error("heightCm must be an integer between 120 and 230");
    }

    return value as number;
  }
  if (field === "interests") {
    if (!Array.isArray(value) || value.length > 10) {
      throw new Error("interests must be an array with at most 10 entries");
    }
    if (value.some((interest) => typeof interest !== "string" || interest.trim().length > 30)) {
      throw new Error("each interest must contain at most 30 characters");
    }
    const interests = [...new Set(value.map((interest) => interest.trim()).filter(Boolean))];

    return JSON.stringify(interests);
  }
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string or null`);
  }

  const normalized = value.trim();
  if (field === "name" && normalized.length > 100) {
    throw new Error("name must contain at most 100 characters");
  }
  if (field === "bio" && normalized.length > 500) {
    throw new Error("bio must contain at most 500 characters");
  }
  if (field === "gender" && normalized.length > 50) {
    throw new Error("gender must contain at most 50 characters");
  }
  if (field === "birthdate" && normalized.length > 10) {
    throw new Error("birthdate must contain at most 10 characters");
  }
  if (["location", "occupation"].includes(field) && normalized.length > 100) {
    throw new Error(`${field} must contain at most 100 characters`);
  }
  if (field === "education" && normalized.length > 150) {
    throw new Error("education must contain at most 150 characters");
  }
  if (field === "relationshipGoal" && normalized.length > 50) {
    throw new Error(`${field} must contain at most 50 characters`);
  }
  if (field === "profileImageUrl" && normalized.length > 2048) {
    throw new Error("profileImageUrl must contain at most 2048 characters");
  }

  return normalized || null;
}

export async function fetchUser(
  c: Context<AppEnv>,
  userId: string,
): Promise<UserResult | null> {
  const fields = getUserFields();
  const user = await c.env.DB.prepare(
    `SELECT ${getSelectClause(fields)} FROM users WHERE id = ?`,
  ).bind(userId).first<UserResult>();

  return user ? normalizeUser(user, fields) : null;
}

export async function updateUser(
  c: Context<AppEnv>,
  userId: string,
  data: Record<string, unknown>,
  fields: UserField[],
): Promise<UserResult | null> {
  const completing = data.profileCompleted === true;
  const entries = Object.entries(completing ? { ...data, profileSkipped: false } : data);
  if (!entries.length || !entries.every(([field]) => isWritableUserField(field))) {
    throw new Error("At least one valid writable user field is required");
  }
  const updates = entries.map(([field, value]) => {
    const writableField = field as WritableUserField;

    return {
      column: WRITABLE_USER_FIELDS[writableField],
      value: normalizeUpdate(writableField, value),
    };
  });
  const setClause = updates.map(({ column }) => `${column} = ?`).join(", ");
  const values = updates.map(({ value }) => value);
  const now = getCurrentUnixTime(); // Current Unix time in seconds
  const hasDetails = typeof data.name === "string" && data.name.trim().length >= 2 &&
    data.gender != null && data.birthdate != null;
  const completionGuard = !completing ? "" : hasDetails
    ? `AND (profile_completed = 1 OR ${userHasReadyPhoto})`
    : "AND profile_completed = 1";
  const user = await c.env.DB.prepare(
    `UPDATE users SET ${setClause}, updated_at = ? WHERE id = ? ${completionGuard}
    RETURNING ${getSelectClause(fields)}`,
  ).bind(...values, now, userId).first<UserResult>();

  if (!user && completing) {
    const exists = await c.env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first();
    if (exists) throw new ProfileCompletionError(hasDetails ? "profile_photo_required" : "profile_details_required");
  }

  return user ? normalizeUser(user, fields) : null;
}
