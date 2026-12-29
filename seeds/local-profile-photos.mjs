import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const galleryPath = "/api/users/me/images";
const concurrency = 4;
const { values } = parseArgs({ options: {
  port: { type: "string", default: "8790" },
  limit: { type: "string", default: "200" },
} });
const port = Number(values.port);
const limit = Number(values.limit);
if (!Number.isInteger(port) || port < 1 || port > 65535
  || !Number.isInteger(limit) || limit < 1 || limit > 200) {
  throw new Error("Use a local API port and a profile limit between 1 and 200.");
}

const origin = `http://127.0.0.1:${port}`;
const temporaryDirectory = mkdtempSync(join(tmpdir(), "twease-seed-photos-"));
const portraitDownloads = new Map();
const sessionIds = [];

function localD1(...input) {
  const result = execFileSync(process.execPath, [
    "node_modules/wrangler/bin/wrangler.js", "d1", "execute", "DB",
    "--local", "--env", "dev", "--json", ...input,
  ], {
    cwd: root,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_LOG_PATH: join(temporaryDirectory, "wrangler.log"),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  return JSON.parse(result);
}

function seedSessions(profiles) {
  const statements = profiles.map((profile) => {
    const refreshToken = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(refreshToken).digest("base64url");
    const id = randomUUID();
    sessionIds.push(id);
    profile.refreshToken = refreshToken;

    return `INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, created_at, updated_at)
      VALUES ('${id}', '${profile.id}', '${hash}', unixepoch() + 3600, unixepoch(), unixepoch());`;
  });
  const file = join(temporaryDirectory, "sessions.sql");
  writeFileSync(file, statements.join("\n"), { mode: 0o600 });
  localD1("--file", file);
}

async function apiRequest(path, token, options = {}) {
  return fetch(`${origin}${path}`, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${token}`,
      "X-Client-Type": "native",
    },
    redirect: "error",
    signal: AbortSignal.timeout(90_000),
  });
}

async function requireStatus(response, status, action) {
  if (response.status !== status) {
    const body = await response.text();
    throw new Error(`${action} returned HTTP ${response.status}: ${body.slice(0, 200)}`);
  }

  return response;
}

function downloadPortrait(url) {
  if (!portraitDownloads.has(url)) {
    const request = fetch(url, { signal: AbortSignal.timeout(20_000) })
      .then(async (response) => {
        await requireStatus(response, 200, "Portrait download");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
          throw new Error("The portrait source did not return a JPEG.");
        }

        return bytes;
      })
      .catch((error) => {
        portraitDownloads.delete(url);
        throw error;
      });
    portraitDownloads.set(url, request);
  }

  return portraitDownloads.get(url);
}

async function uploadPhoto(token, bytes) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const response = await apiRequest(galleryPath, token, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: bytes,
    });

    if (response.status !== 503 || attempt === 4) {
      await requireStatus(response, 201, "Image upload");
      const { imageKey, status } = await response.json();
      if (status !== "ready" || !imageKey) throw new Error("Upload did not return a ready image.");

      return imageKey;
    }

    await response.body?.cancel();
    await delay(1_000 * attempt);
  }
}

async function fillGallery(profile) {
  const session = await requireStatus(
    await apiRequest("/api/auth/refresh", profile.refreshToken, { method: "POST" }),
    200,
    "Session refresh",
  );
  const { access_token: token } = await session.json();
  if (!token) throw new Error("Session refresh did not return an access token.");

  const gallery = await requireStatus(await apiRequest(galleryPath, token), 200, "Gallery lookup");
  const { images } = await gallery.json();
  const target = 3 + ((Number(profile.id.slice(-3)) - 1) % 4);
  const firstPortrait = randomInt(100);
  let uploaded = 0;
  for (let index = images.length; index < target; index++) {
    const group = profile.gender === "female" ? "women"
      : profile.gender === "male" ? "men"
        : index % 2 === 0 ? ["men", "women"][firstPortrait % 2] : ["women", "men"][firstPortrait % 2];
    const number = (firstPortrait + index * 17) % 100;
    const url = `https://randomuser.me/api/portraits/${group}/${number}.jpg`;
    const imageKey = await uploadPhoto(token, await downloadPortrait(url));
    if (uploaded === 0) {
      const photo = await requireStatus(await apiRequest(`/api/images/${profile.id}/${imageKey}`, token), 200, "Photo lookup");
      if (photo.headers.get("Content-Type") !== "image/webp") {
        throw new Error("Photo lookup did not return a WebP.");
      }

      await photo.body?.cancel();
    }

    uploaded++;
  }

  return uploaded;
}

try {
  const [{ results: profiles }] = localD1("--command", `
    SELECT id, gender FROM users
    WHERE id GLOB 'local-discovery-[0-9][0-9][0-9]'
      AND email = 'discovery-' || substr(id, -3) || '@local.twease.test'
    ORDER BY id LIMIT ${limit};
  `);
  if (!profiles.length) throw new Error("Local discovery seed profiles were not found.");

  seedSessions(profiles);
  console.log(`Seeding photos for ${profiles.length} local discovery profiles.`);
  let next = 0;
  let completed = 0;
  let uploaded = 0;
  let failures = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < profiles.length) {
      const profile = profiles[next++];
      try {
        uploaded += await fillGallery(profile);
      } catch (error) {
        failures++;
        console.error(`${profile.id}: ${error.message}`);
      }

      completed++;
      if (completed % 10 === 0 || completed === profiles.length) {
        console.log(`${completed}/${profiles.length} profiles processed; ${uploaded} photos uploaded.`);
      }

      if (completed >= 4 && failures === completed) break;
    }
  }));
  console.log(`Seeded ${uploaded} photos; ${failures} failures; ${profiles.length - completed} skipped.`);
  if (failures) process.exitCode = 1;
} finally {
  try {
    if (sessionIds.length) {
      localD1("--command", `DELETE FROM sessions WHERE id IN (${sessionIds.map(id => `'${id}'`).join(",")});`);
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
