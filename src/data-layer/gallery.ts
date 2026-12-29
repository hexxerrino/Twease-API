import { generateKeyBetween } from "fractional-indexing";

export const MAX_IMAGES = 6;
const MAX_ORDER_ATTEMPTS = MAX_IMAGES;

const ownedImage = "user_id = ?1 AND image_key = ?2";
const ownedDefaultImage = `${ownedImage} AND type = 'default'`;
const galleryImages = `SELECT image_key, sort_key FROM images
                       WHERE user_id = ?1 AND type = 'default'`;
const galleryNeighbor = `${galleryImages} AND image_key <> ?2 ORDER BY sort_key LIMIT 1`;

export const userHasReadyPhoto = `EXISTS (
  SELECT 1 FROM images WHERE user_id = users.id AND type = 'default' AND status = 'ready'
)`;

export const userImagePrefix = (userId: string) => `images/${userId}/`;

function findReadyProfileImage(db: D1Database, userId: string, imageKey: string) {
  return db.prepare(
    `SELECT r2_key FROM images WHERE ${ownedDefaultImage} AND status = 'ready'`,
  ).bind(userId, imageKey).first<{ r2_key: string }>();
}

export function createGallery(db: D1Database, userId: string) {
  return {
    async list() {
      const { results } = await db.prepare(
        `SELECT image_key, status FROM images
         WHERE user_id = ? AND type = 'default' ORDER BY sort_key`,
      ).bind(userId).all<{ image_key: string; status: "pending" | "ready" }>();

      // Pending uploads also occupy positions in the move API.
      return results.flatMap(({ image_key, status }, position) =>
        status === "ready" ? [{ imageKey: image_key, position }] : [],
      );
    },

    async getOwnImage(imageKey: string) {
      const row = await db.prepare(`SELECT image_key FROM images WHERE ${ownedImage} LIMIT 1`)
        .bind(userId, imageKey).first<{ image_key: string }>();

      return row ? openImage(db, userId, row.image_key) : null;
    },

    getProfileImage(ownerId: string, imageKey: string) {
      return findReadyProfileImage(db, ownerId, imageKey);
    },

    async add() {
      const id = crypto.randomUUID();
      const imageKey = crypto.randomUUID();
      const r2Key = `${userImagePrefix(userId)}${imageKey}/default.webp`;
      const tail = `SELECT COUNT(*) AS count, MAX(sort_key) AS sort_key FROM images
                    WHERE user_id = ?1 AND type = 'default'`;

      for (let attempt = 0; attempt < MAX_ORDER_ATTEMPTS; attempt++) {
        const gallery = await db.prepare(tail).bind(userId).first<{ count: number; sort_key: string | null }>();
        if (!gallery) throw new Error("Could not read gallery size");
        if (gallery.count >= MAX_IMAGES) return { status: "full" } as const;

        // Reserve the slot only if the gallery tail and quota still allow the append.
        const sortKey = generateKeyBetween(gallery.sort_key, null);
        const inserted = await db.prepare(
          `INSERT INTO images (user_id, id, image_key, r2_key, sort_key)
           SELECT ?1, ?2, ?3, ?4, ?5 FROM (${tail})
           WHERE count < ?6 AND sort_key IS ?7`,
        ).bind(userId, id, imageKey, r2Key, sortKey, MAX_IMAGES, gallery.sort_key).run();
        if (inserted.meta.changes > 0) {
          return { status: "reserved", upload: openPendingUpload(db, userId, imageKey, r2Key) } as const;
        }
      }
      return { status: "conflict" } as const;
    },

    async deleteExpiredUploads() {
      const { results } = await db.prepare(
        `DELETE FROM images
         WHERE user_id = ? AND status = 'pending' AND created_at <= datetime('now', '-5 minutes')
         RETURNING r2_key`,
      ).bind(userId).run<{ r2_key: string }>();

      return results.map(({ r2_key }) => r2_key);
    },
  };
}

function openImage(db: D1Database, userId: string, imageKey: string) {
  return {
    async readyObjectKey() {
      const row = await findReadyProfileImage(db, userId, imageKey);

      return row?.r2_key ?? null;
    },

    async move(position: number) {
      if (!Number.isInteger(position) || position < 0 || position >= MAX_IMAGES) return "invalid";

      for (let attempt = 0; attempt < MAX_ORDER_ATTEMPTS; attempt++) {
        const { results: gallery } = await db.prepare(`${galleryImages} ORDER BY sort_key`).bind(userId).all<{
          image_key: string;
          sort_key: string;
        }>();
        const currentPosition = gallery.findIndex((image) => image.image_key === imageKey);
        if (currentPosition < 0 || position >= gallery.length) return "invalid";
        if (currentPosition === position) return "moved";

        gallery.splice(currentPosition, 1);
        const previous = gallery[position - 1];
        const next = gallery[position];
        const sortKey = generateKeyBetween(previous?.sort_key, next?.sort_key);

        // Check the destination in the current order with the moved image excluded.
        const result = await db.prepare(
          `UPDATE images SET sort_key = ?3
           WHERE ${ownedDefaultImage}
             AND (?4 = 0 OR (${galleryNeighbor} OFFSET (?4 - 1)) IS (?5, ?6))
             AND (${galleryNeighbor} OFFSET ?4) IS (?7, ?8)`,
        ).bind(
          userId, imageKey, sortKey, position,
          previous?.image_key ?? null, previous?.sort_key ?? null,
          next?.image_key ?? null, next?.sort_key ?? null,
        ).run();
        if (result.meta.changes > 0) return "moved";
      }
      return "conflict";
    },

    async delete() {
      const { results } = await db.prepare(`DELETE FROM images WHERE ${ownedImage} RETURNING r2_key`)
        .bind(userId, imageKey).run<{ r2_key: string }>();

      return results.map(({ r2_key }) => r2_key);
    },
  };
}

function openPendingUpload(db: D1Database, userId: string, imageKey: string, r2Key: string) {
  const pendingImage = `${ownedDefaultImage} AND status = 'pending'`;

  return {
    imageKey,
    r2Key,

    async complete() {
      const result = await db.prepare(
        `UPDATE images SET status = 'ready', updated_at = CURRENT_TIMESTAMP
         WHERE ${pendingImage}`,
      ).bind(userId, imageKey).run();

      return result.meta.changes > 0;
    },

    async discard() {
      await db.prepare(`DELETE FROM images WHERE ${pendingImage}`).bind(userId, imageKey).run();
    },

    async exists() {
      const row = await db.prepare(`SELECT 1 FROM images WHERE ${ownedDefaultImage}`)
        .bind(userId, imageKey).first();

      return row !== null;
    },
  };
}
