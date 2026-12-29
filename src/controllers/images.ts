import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { createGallery, MAX_IMAGES, userImagePrefix } from "../data-layer/gallery";
import { PROFILE_IMAGE_CACHE_PATH, PROFILE_IMAGE_OBJECT_HEADER, purgeProfileImageCache } from "../profile-image-cache";
import { ImageParams, ImageUploadHeaders, MAX_IMAGE_BYTES, MoveImageBody, ProfileImageParams } from "../schemas";
import { validate } from "../validation";

const RETRY_DELAY_MS = 1000;

type ProcessResult =
  | { ok: true; bytes: ArrayBuffer; width: number; height: number }
  | { ok: false; status: number; error: string };

type AppEnv = {
  Bindings: {
    DB: D1Database;
    MEDIA_BUCKET: R2Bucket;
    MEDIA_SERVICE: { processImage(image: ArrayBuffer): Promise<ProcessResult> };
  };
  Variables: { userId: string }; // set by your auth middleware
};

type ParamInput = { out: { param: z.infer<typeof ImageParams> } };
type MoveInput = {
  out: { param: z.infer<typeof ImageParams>; json: z.infer<typeof MoveImageBody> };
};

async function tryDeleteImageObjects(bucket: R2Bucket, keys: string[], userId: string) {
  const maxKeysPerDelete = 1000;
  for (let offset = 0; offset < keys.length; offset += maxKeysPerDelete) {
    try {
      await bucket.delete(keys.slice(offset, offset + maxKeysPerDelete));
    } catch (error) {
      console.error("Could not delete images from R2", userId, error);
    }
  }
}

export async function deleteUserImageObjects(bucket: R2Bucket, userId: string) {
  const prefix = userImagePrefix(userId);
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    await tryDeleteImageObjects(bucket, page.objects.map(({ key }) => key), userId);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

export async function uploadImage(c: Context<AppEnv>) {
  const userId = c.get("userId");
  const input = await c.req.arrayBuffer();

  if (input.byteLength === 0) {
    return c.json({ error: "empty image" }, 400);
  }

  const { DB, MEDIA_BUCKET: bucket } = c.env;
  const gallery = createGallery(DB, userId);
  const expiredKeys = await gallery.deleteExpiredUploads();
  await tryDeleteImageObjects(bucket, expiredKeys, userId);

  const reservation = await gallery.add();
  if (reservation.status === "full") {
    return c.json({ error: "image_limit_reached", max: MAX_IMAGES }, 409);
  }
  if (reservation.status === "conflict") return c.json({ error: "image_order_changed" }, 409);

  const { upload } = reservation;
  const { imageKey, r2Key } = upload;

  let objectWriteStarted = false;
  try {
    let result = await c.env.MEDIA_SERVICE.processImage(input);

    // 503 means busy or still starting: try once more
    if (!result.ok && result.status === 503) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      result = await c.env.MEDIA_SERVICE.processImage(input);
    }

    if (!result.ok) {
      await upload.discard();
      const status =
        result.status === 413 || result.status === 415 || result.status === 422
          ? result.status
          : 503;
      return c.json({ error: result.error }, status);
    }

    const { bytes, width, height } = result;

    objectWriteStarted = true;
    await bucket.put(r2Key, bytes, {
      httpMetadata: { contentType: "image/webp" },
    });

    // The image was deleted, or given up on, while it was processing
    if (!await upload.complete()) {
      await tryDeleteImageObjects(bucket, [r2Key], userId);
      return c.json({ error: "upload_cancelled" }, 409);
    }

    return c.json({ imageKey, status: "ready", width, height }, 201);
  } catch (err) {
    console.error("image upload failed", imageKey, err);
    await upload.discard();
    // A ready update may have committed even if the request to D1 failed.
    if (objectWriteStarted && !await upload.exists()) {
      await tryDeleteImageObjects(bucket, [r2Key], userId);
    }
    return c.json({ error: "upload failed" }, 500);
  }
}

export async function moveImage(c: Context<AppEnv, string, MoveInput>) {
  const { imageKey } = c.req.valid("param");
  const { position } = c.req.valid("json");
  const gallery = createGallery(c.env.DB, c.get("userId"));
  const image = await gallery.getOwnImage(imageKey);
  const result = await image?.move(position);

  if (!result || result === "invalid") return c.json({ error: "invalid_move" }, 400);
  if (result === "conflict") return c.json({ error: "image_order_changed" }, 409);
  return c.body(null, 204);
}

export async function deleteImage(c: Context<AppEnv, string, ParamInput>) {
  const { imageKey } = c.req.valid("param");
  const gallery = createGallery(c.env.DB, c.get("userId"));
  const image = await gallery.getOwnImage(imageKey);
  const keys = await image?.delete();
  if (!keys?.length) return c.json({ error: "not_found" }, 404);

  try {
    await c.env.MEDIA_BUCKET.delete(keys);
  } finally {
    await purgeProfileImageCache(c.executionCtx, { imageKey });
  }
  return c.body(null, 204);
}

export const images = new Hono<AppEnv>();
export const profileImages = new Hono<AppEnv>();

profileImages.get("/:userId/:imageKey", validate("param", ProfileImageParams), async (c) => {
  const { userId: ownerId, imageKey } = c.req.valid("param");
  const gallery = createGallery(c.env.DB, c.get("userId"));
  const key = imageKey.toLowerCase();
  const image = await gallery.getProfileImage(ownerId, key);
  if (!image) return c.json({ error: "not_found" }, 404);

  const url = new URL(`${PROFILE_IMAGE_CACHE_PATH}${ownerId}/${key}`, c.req.url);
  const photo = await c.executionCtx.exports.ProfileImageCache.fetch(new Request(url, {
    headers: { [PROFILE_IMAGE_OBJECT_HEADER]: image.r2_key },
  }));
  if (photo.status === 404) return c.json({ error: "not_found" }, 404);

  return new Response(photo.body, {
    status: photo.status,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": photo.headers.get("Content-Type") ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

images.get("/", async (c) => {
  const gallery = createGallery(c.env.DB, c.get("userId"));
  return c.json({ images: await gallery.list(), maxImages: MAX_IMAGES });
});

images.get("/:imageKey/content", validate("param", ImageParams), async (c) => {
  const { imageKey } = c.req.valid("param");
  const gallery = createGallery(c.env.DB, c.get("userId"));
  const image = await gallery.getOwnImage(imageKey);
  const key = await image?.readyObjectKey();
  if (!key) return c.json({ error: "not_found" }, 404);

  const object = await c.env.MEDIA_BUCKET.get(key);
  if (!object) return c.json({ error: "not_found" }, 404);

  c.header("Content-Type", "image/webp");
  c.header("X-Content-Type-Options", "nosniff");
  return c.body(object.body);
});

images.post(
  "/",
  validate("header", ImageUploadHeaders),
  bodyLimit({
    maxSize: MAX_IMAGE_BYTES,
    onError: (c) => c.json({ error: "file too large" }, 413),
  }),
  uploadImage,
);

images.patch(
  "/:imageKey/position",
  validate("param", ImageParams),
  validate("json", MoveImageBody),
  moveImage,
);

images.delete("/:imageKey", validate("param", ImageParams), deleteImage);
