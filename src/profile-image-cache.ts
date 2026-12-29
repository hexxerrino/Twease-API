import { WorkerEntrypoint } from "cloudflare:workers";
import { ProfileImageParams } from "./schemas";

type Bindings = { MEDIA_BUCKET: R2Bucket };
type PurgeScope = { imageKey: string } | { userId: string };

export const PROFILE_IMAGE_CACHE_PATH = "/profile-images/";
export const PROFILE_IMAGE_OBJECT_HEADER = "X-Profile-Image-Object";
const imageTag = (imageKey: string) => `profile-image-${imageKey.toLowerCase()}`;
const ownerTag = (userId: string) => `profile-image-owner-${encodeURIComponent(userId)}`;

const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

export class ProfileImageCache extends WorkerEntrypoint<Bindings> {
  async fetch(request: Request) {
    if (request.method !== "GET") return notFound();

    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(PROFILE_IMAGE_CACHE_PATH)) return notFound();

    const [userId, imageKey, extra] = pathname.slice(PROFILE_IMAGE_CACHE_PATH.length).split("/");
    if (extra !== undefined) return notFound();

    const parsed = ProfileImageParams.safeParse({ userId, imageKey });
    if (!parsed.success) return notFound();

    const objectKey = request.headers.get(PROFILE_IMAGE_OBJECT_HEADER);
    if (!objectKey) return notFound();

    const object = await this.env.MEDIA_BUCKET.get(objectKey);
    if (!object) return notFound();

    return new Response(object.body, {
      headers: {
        "Content-Type": "image/webp",
        "Cache-Control": "public, max-age=300",
        "Cache-Tag": `${imageTag(parsed.data.imageKey)},${ownerTag(parsed.data.userId)}`,
      },
    });
  }

  async purge(scope: PurgeScope) {
    const tag = "imageKey" in scope ? imageTag(scope.imageKey) : ownerTag(scope.userId);
    const result = await this.ctx.cache?.purge({ tags: [tag] });
    if (result && !result.success) throw new Error(result.errors.map(({ message }) => message).join("; "));
  }
}

export async function purgeProfileImageCache(ctx: { exports?: Cloudflare.Exports }, scope: PurgeScope) {
  try {
    await ctx.exports?.ProfileImageCache.purge(scope);
  } catch (error) {
    console.error("Could not purge profile image cache", scope, error);
  }
}
