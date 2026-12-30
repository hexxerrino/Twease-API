import { z } from "zod";
import { MAX_IMAGES } from "./data-layer/gallery";
import {
  PREFERRED_GENDERS,
  PREFERRED_RELATIONSHIP_GOALS,
} from "./discovery-preferences";
import { USER_FIELD_NAMES, WRITABLE_USER_FIELD_NAMES } from "./user";

const PKCE_VALUE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SignInEmail = z.string().trim().toLowerCase().pipe(z.email().max(254));
const UserField = z.enum(USER_FIELD_NAMES);
const Gender = z.enum(["female", "male", "non-binary", "not-specified"]);
const RelationshipGoal = z.enum([
  "long-term",
  "short-term-open-long",
  "friendship",
  "figuring-out",
]);

const nullableTrimmedString = (max: number) =>
  z.string().trim().max(max).nullable();

const Birthdate = z
  .string()
  .trim()
  .regex(ISO_DATE_PATTERN, "Must use the YYYY-MM-DD format")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);

    return (
      !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
    );
  }, "Must be a valid date")
  .nullable();

const Interests = z
  .array(z.string().trim().min(1).max(30))
  .max(10)
  .transform((values) => [...new Set(values)]);

export const ClientTypeHeaders = z.object({
  "x-client-type": z.enum(["web", "native"]),
});

export const MagicLinkBody = z.strictObject({
  email: SignInEmail,
  code_challenge: z
    .string()
    .regex(PKCE_VALUE_PATTERN, "Invalid PKCE challenge"),
});

export const MagicLinkConfirmParams = z.object({
  hash: z.string().min(1).max(512),
});

export const MagicLinkConfirmBody = z.strictObject({
  sign_out_others: z.boolean().optional(),
  code_verifier: z.string().regex(PKCE_VALUE_PATTERN, "Invalid PKCE verifier"),
});

export const MagicLinkInitiationResponse = z.object({
  link_digest: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const OtpBody = z.strictObject({
  email: SignInEmail,
  code_challenge: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/, "Invalid S256 PKCE challenge"),
});

export const OtpInitiationResponse = z.object({ attempt_id: z.uuid() });

export const OtpConfirmBody = z.strictObject({
  sign_out_others: z.boolean().optional(),
  email: SignInEmail,
  attempt_id: z.uuid(),
  code: z.string().regex(/^[0-9]{6}$/, "Enter the six-digit sign-in code"),
  code_verifier: z.string().regex(PKCE_VALUE_PATTERN, "Invalid PKCE verifier"),
});

const GoogleCode = z.string().min(1).max(2048).regex(/^\S+$/);

export const GoogleRejectBody = z.strictObject({ code: GoogleCode });

export const GoogleConfirmBody = GoogleRejectBody.extend({
  sign_out_others: z.boolean().optional(),
  code_verifier: z.string().regex(PKCE_VALUE_PATTERN),
  nonce: z.uuid(),
});

export const GoogleWebStartHeaders = z.object({
  "x-client-type": z.literal("web"),
  origin: z.string().max(512),
});

export const GoogleNativeHeaders = z.object({
  "x-client-type": z.literal("native"),
  origin: z.never().optional(),
});

export const GoogleWebCallbackQuery = z.object({
  state: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  code: GoogleCode.optional(),
  error: z.string().min(1).max(128).optional(),
});

export const OAuthTokensResponse = z.object({
  access_token: z.string().min(1).optional(),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});

export const DiscoveryBody = z.strictObject({
  limit: z.number().int().min(1).max(50),
  excludeIds: z
    .array(z.string().min(1).max(128))
    .max(1000)
    .transform((values) => [...new Set(values)]),
});

export const ReplaceDiscoveryPreferencesBody = z
  .strictObject({
    minAge: z.number().int().min(18).max(100),
    maxAge: z.number().int().min(18).max(100),
    preferredGenders: z
      .array(z.enum(PREFERRED_GENDERS))
      .max(PREFERRED_GENDERS.length)
      .transform((values) => [...new Set(values)]),
    preferredRelationshipGoals: z
      .array(z.enum(PREFERRED_RELATIONSHIP_GOALS))
      .max(PREFERRED_RELATIONSHIP_GOALS.length)
      .transform((values) => [...new Set(values)]),
  })
  .refine(({ minAge, maxAge }) => minAge <= maxAge, {
    path: ["maxAge"],
    message: "maxAge must be greater than or equal to minAge",
  });

export const SwipesBody = z.strictObject({
  swipes: z
    .array(
      z.strictObject({
        profileId: z.string().min(1).max(128),
        direction: z.enum(["left", "right"]),
      }),
    )
    .length(1),
});

export const MatchParams = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
});

export const LikesSeenBody = z.strictObject({
  ids: z.array(z.string().min(1).max(128)).min(1).max(1000),
});

export const MessagesQuery = z.object({
  before: z
    .string()
    .regex(/^[1-9]\d*$/)
    .pipe(z.coerce.number<string>().int().positive())
    .optional(),
});

export const SendMessageBody = z.strictObject({
  clientId: z.uuid(),
  text: z.string().trim().min(1).max(2000),
});

export const ReadConversationBody = z.strictObject({
  throughSequence: z.number().int().positive(),
});

export const PushRegistrationBody = z.strictObject({
  token: z.string().min(1).max(4096).regex(/^\S+$/),
});

const UserUpdateData = z
  .strictObject({
    name: nullableTrimmedString(100).optional(),
    bio: nullableTrimmedString(500).optional(),
    gender: Gender.nullable().optional(),
    birthdate: Birthdate.optional(),
    location: nullableTrimmedString(100).optional(),
    occupation: nullableTrimmedString(100).optional(),
    education: nullableTrimmedString(150).optional(),
    relationshipGoal: RelationshipGoal.nullable().optional(),
    heightCm: z.number().int().min(120).max(230).nullable().optional(),
    interests: Interests.optional(),
    profileImageUrl: z.url().max(2048).nullable().optional(),
    profileCompleted: z.boolean().optional(),
    profileSkipped: z.literal(false).optional(),
  })
  .refine(
    (data) =>
      WRITABLE_USER_FIELD_NAMES.some((field) => data[field] !== undefined),
    { message: "At least one user field is required" },
  );

export const UpdateCurrentUserBody = z.strictObject({
  data: UserUpdateData,
  fields: z
    .array(UserField)
    .min(1)
    .max(USER_FIELD_NAMES.length)
    .transform((values) => [...new Set(values)])
    .optional(),
});

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export const ImageUploadHeaders = z.object({
  // Header names must be lowercase here
  "content-type": z.enum(["image/jpeg", "image/png", "image/webp"]),
  "content-length": z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_IMAGE_BYTES)
    .optional(),
});

export const ImageParams = z.object({ imageKey: z.string().uuid() });

export const ProfileImageParams = ImageParams.extend({
  userId: z.string().regex(/^[A-Za-z0-9_-]+$/),
});

export const MoveImageBody = z.object({
  position: z.number().int().min(0).max(MAX_IMAGES - 1),
});
