import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/index.ts'], bundle: true, platform: 'browser', format: 'esm', write: false,
  plugins: [{
    name: 'worker-runtime',
    setup(builder) {
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
        path: 'runtime', namespace: 'worker-runtime',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'worker-runtime' }, () => ({
        contents: `
          export class DurableObject {}
          export class WorkerEntrypoint {
            constructor(ctx, env) { Object.assign(this, { ctx, env }); }
          }
        `,
      }));
    },
  }],
});
const WEB_ORIGIN = 'https://twease.example';
const { default: app, ProfileImageCache } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`
);

test('profile photos authenticate before cache access and owner deletions purge them', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const migration of ['0001_schema.sql', '0004_images.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  }
  const imageKey = 'a0111111-1111-4111-8111-111111111111';
  const secondKey = 'b0222222-2222-4222-8222-222222222222';
  const pendingKey = 'c0333333-3333-4333-8333-333333333333';
  const variantOnlyKey = 'd0444444-4444-4444-8444-444444444444';
  const firstObjectKey = `images/owner/${imageKey}/default.webp`;
  const secondObjectKey = `images/owner/${secondKey}/default.webp`;
  const pendingObjectKey = `images/owner/${pendingKey}/default.webp`;
  sqlite.prepare('INSERT INTO users (id, created_at, updated_at) VALUES (?, 0, 0), (?, 0, 0)').run('owner', 'other');
  sqlite.exec("UPDATE users SET name = 'Owner', birthdate = '1995-04-12', profile_completed = 1 WHERE id = 'owner'");
  sqlite.exec(`INSERT INTO sessions (id,user_id,refresh_token_hash,expires_at,created_at,updated_at)
               VALUES ('owner-session','owner','refresh-hash',unixepoch()+3600,0,0)`);
  const seed = sqlite.prepare(
    'INSERT INTO images (id, image_key, user_id, r2_key, sort_key, status) VALUES (?, ?, ?, ?, ?, ?)',
  );
  seed.run('two', secondKey, 'owner', secondObjectKey, 'a1', 'ready');
  seed.run('three', pendingKey, 'owner', pendingObjectKey, 'a0', 'pending');
  seed.run('one', imageKey, 'owner', firstObjectKey, 'a0V', 'ready');
  sqlite.prepare(
    "INSERT INTO images (id, image_key, user_id, type, r2_key, status) VALUES (?, ?, 'owner', 'thumbnail', ?, 'ready')",
  ).run('variant', variantOnlyKey, `images/owner/${variantOnlyKey}/thumbnail.webp`);
  sqlite.exec("INSERT INTO users (id, created_at, updated_at) VALUES ('variant-owner', 0, 0)");
  sqlite.prepare(
    "INSERT INTO images (id, image_key, user_id, type, r2_key, status) VALUES (?, ?, 'variant-owner', 'thumbnail', ?, 'ready')",
  ).run('other-variant', imageKey, `images/variant-owner/${imageKey}/thumbnail.webp`);

  const objects = new Set([firstObjectKey, secondObjectKey, pendingObjectKey]);
  const { pair, publicKey } = await createRsaKeys();
  const owner = await makeProviderJwt(pair, { iss: 'twease-api', sub: 'owner', sid: 'owner-session' });
  const other = await makeProviderJwt(pair, { iss: 'twease-api', sub: 'other' });
  const clientOrigin = 'https://client.twease.example';
  const bearer = { Authorization: `Bearer ${other}` };
  const env = {
    TWEASE_JWT_PUBLIC_KEY: publicKey,
    ALLOW_CORS: true,
    ALLOWED_ORIGINS: [clientOrigin],
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            const statement = sqlite.prepare(sql);
            statement.setAllowBareNamedParameters(true);
            // D1's numbered bind placeholders are positional.
            const values = sql.includes('?1') ? Object.fromEntries(args.map((arg, index) => [`?${index + 1}`, arg])) : null;
            const bound = values ? [values] : args;
            return {
              first: async () => statement.get(...bound) ?? null,
              all: async () => ({ results: statement.all(...bound) }),
              async run() {
                if (sql.includes('RETURNING')) return { results: statement.all(...bound) };
                return { meta: { changes: statement.run(...bound).changes } };
              },
            };
          },
        };
      },
    },
    MEDIA_BUCKET: {
      async get(key) {
        return objects.has(key) ? { body: new Response('webp').body } : null;
      },
      async list({ prefix }) {
        return { objects: [...objects].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false };
      },
      async delete(keys) {
        keys.forEach(key => objects.delete(key));
      },
    },
  };
  const purges = [];
  const imageCache = new ProfileImageCache({
    cache: {
      async purge(options) {
        purges.push(options);
        return { success: true };
      },
    },
  }, env);
  const forwarded = [];
  const internalHeaders = [];
  const ctx = {
    exports: {
      ProfileImageCache: {
        async fetch(request) {
          forwarded.push(request);
          const response = await imageCache.fetch(request);
          internalHeaders.push(response.headers);
          return response;
        },
        purge: scope => imageCache.purge(scope),
      },
    },
  };
  const request = (path, init = {}) => app.request(`${WEB_ORIGIN}${path}`, init, env, ctx);
  const discovery = await request('/api/users/discovery', {
    method: 'POST',
    headers: { Authorization: `Bearer ${other}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: 1, excludeIds: [] }),
  });
  assert.equal(discovery.status, 200);
  assert.deepEqual((await discovery.json()).profiles[0].photoKeys, [imageKey, secondKey]);

  const sharedImagePath = `/api/images/owner/${imageKey}`;
  assert.equal((await request(sharedImagePath)).status, 401);
  assert.equal((await request(sharedImagePath, { headers: { Authorization: 'Bearer invalid' } })).status, 401);
  assert.equal((await request(`/images/${imageKey}`, { headers: bearer })).status, 404);
  assert.equal((await request(`/profile-images/owner/${imageKey}`, { headers: bearer })).status, 404);
  assert.equal((await request(`/api/images/${imageKey}`, { headers: bearer })).status, 404);
  assert.equal(forwarded.length, 0);

  const photo = await request(`/api/images/owner/${imageKey.toUpperCase()}?tracking=1`, {
    headers: {
      Cookie: `__Host-twease_access_token=${other}`,
      Origin: clientOrigin,
      'X-Profile-Image-Object': secondObjectKey,
    },
  });
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('Content-Type'), 'image/webp');
  assert.match(photo.headers.get('Cache-Control'), /\bno-store\b/);
  assert.equal(photo.headers.get('Cloudflare-CDN-Cache-Control'), null);
  assert.equal(photo.headers.get('Cache-Tag'), null);
  assert.equal(photo.headers.get('Access-Control-Allow-Origin'), clientOrigin);
  assert.equal(photo.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.equal(internalHeaders[0].get('Cache-Control'), 'public, max-age=300');
  assert.equal(internalHeaders[0].get('Cache-Tag'), `profile-image-${imageKey},profile-image-owner-owner`);
  assert.equal(await photo.text(), 'webp');
  assert.equal(forwarded[0].url, `${WEB_ORIGIN}/profile-images/owner/${imageKey}`);
  assert.equal(forwarded[0].headers.has('Authorization'), false);
  assert.equal(forwarded[0].headers.has('Cookie'), false);
  assert.equal(forwarded[0].headers.get('X-Profile-Image-Object'), firstObjectKey);
  assert.equal((await request(sharedImagePath)).status, 401);
  assert.equal(forwarded.length, 1);
  const head = await request(sharedImagePath, { method: 'HEAD', headers: bearer });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(forwarded[1].url, forwarded[0].url);
  assert.equal(forwarded[1].headers.has('Authorization'), false);
  const otherOwner = await request(`/api/images/variant-owner/${imageKey}`, { headers: bearer });
  assert.equal(otherOwner.status, 404);
  const pending = await request(`/api/images/owner/${pendingKey}`, { headers: bearer });
  assert.equal(pending.status, 404);
  assert.equal(pending.headers.get('Cache-Control'), 'no-store');
  assert.equal(forwarded.length, 2);

  const imagePath = `/api/users/me/images/${imageKey}`;
  assert.equal((await request(`${imagePath}/content`, { headers: bearer })).status, 404);
  assert.equal((await request(`${imagePath}/content`, { headers: { Authorization: `Bearer ${owner}` } })).status, 200);
  assert.equal((await request(imagePath, { method: 'DELETE' })).status, 401);
  assert.equal((await request(imagePath, {
    method: 'DELETE', headers: { Authorization: `Bearer ${other}` },
  })).status, 404);
  assert.deepEqual(purges, []);
  assert.equal((await request(imagePath, {
    method: 'DELETE', headers: { Authorization: `Bearer ${owner}` },
  })).status, 204);
  assert.deepEqual(purges, [{ tags: [`profile-image-${imageKey}`] }]);
  assert.equal(objects.has(firstObjectKey), false);
  assert.equal((await request(sharedImagePath, { headers: bearer })).status, 404);
  assert.equal((await request('/api/users/me', {
    method: 'DELETE', headers: { Authorization: `Bearer ${owner}` },
  })).status, 204);
  assert.deepEqual(purges.at(-1), { tags: ['profile-image-owner-owner'] });
  assert.equal(objects.size, 0);
  assert.equal((await request(`/api/images/owner/${secondKey}`, { headers: bearer })).status, 404);
  assert.equal(forwarded.length, 2);
});

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

async function pkceChallenge(verifier) {
  return base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

async function createRsaKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')}\n-----END PUBLIC KEY-----`;
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;

  return { pair, publicKey, privateKey };
}

async function makeProviderJwt(pair, payloadOverrides = {}) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iss: 't-auth', aud: 'twease', sub: 'provider-user-1', email: 'person@example.com',
    email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600, ...payloadOverrides,
  }));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${header}.${payload}`));

  return `${header}.${payload}.${base64url(Buffer.from(signature))}`;
}

function createDb() {
  const users = new Map();
  const userIdsByEmail = new Map();
  const connections = new Map();
  const sessions = new Map();
  const loginFlows = new Map();
  const otpLoginFlows = new Map();
  const googleAttempts = new Map();
  const googleCodeClaims = new Map();
  const swipes = new Map();
  const discoveryPreferences = new Map();
  const images = [];

  function connectionUser(provider, subject) {
    const connection = connections.get(`${provider}:${subject}`);

    return connection ? users.get(connection.user_id) ?? null : null;
  }

  function selectUserFields(query, user) {
    if (!user) return null;
    const selected = {};

    for (const [, column, field] of query.matchAll(/(\w+) AS (\w+)/g)) {
      selected[field] = user[column];
    }

    return selected;
  }

  const database = {
    users, connections, sessions, loginFlows, googleAttempts, googleCodeClaims, swipes, discoveryPreferences, images,
    prepare(query) {
      return {
        bind(...args) {
          return {
            query,
            args,
            async run() {
              let changes = 1;

              if (query.includes('INSERT OR IGNORE INTO users')) {
                if (args[4] && !userIdsByEmail.has(args[1])) {
                  users.set(args[0], {
                    id: args[0], email: args[1], name: null, bio: null, gender: null,
                    birthdate: null, profile_image_url: null, profile_completed: 0,
                    profile_skipped: 0, location: null, occupation: null,
                    education: null, relationship_goal: null,
                    height_cm: null, interests_json: '[]',
                  });
                  userIdsByEmail.set(args[1], args[0]);
                }
              } else if (query.includes('INSERT INTO oauth_connections')) {
                const key = `${args[1]}:${args[2]}`;
                const current = connections.get(key);
                const userId = userIdsByEmail.get(args[8]);
                if (!userId || (!args[9] && current?.user_id !== userId)) {
                  changes = 0;
                } else {
                  connections.set(key, {
                    id: current?.id ?? args[0], user_id: userId, provider: args[1],
                    provider_user_id: args[2], provider_email: args[3], encrypted_tokens: args[4],
                    id_token_expires_at: args[5], created_at: current?.created_at ?? args[6], updated_at: args[7],
                  });
                }
              } else if (query.includes('INSERT INTO sessions')) {
                sessions.set(args[0], {
                  id: args[0], user_id: args[1], refresh_token_hash: args[2], expires_at: args[3],
                  created_at: args[4], updated_at: args[5], revoked_at: null,
                });
              } else if (query.includes('SET refresh_token_hash = ?')) {
                const row = sessions.get(args[3]);
                if (row?.refresh_token_hash === args[4] && row.revoked_at === null) {
                  Object.assign(row, { refresh_token_hash: args[0], expires_at: args[1], updated_at: args[2] });
                }
              } else if (query.includes('SET revoked_at = ?')) {
                for (const row of sessions.values()) {
                  const matches = query.includes('WHERE user_id = ?') ? row.user_id === args[2] : row.refresh_token_hash === args[2];
                  if (matches && row.revoked_at === null) {
                    Object.assign(row, { revoked_at: args[0], updated_at: args[1] });
                  }
                }
              } else if (query.includes('INSERT INTO magic_link_flows')) {
                loginFlows.set(args[0], {
                  id_hash: args[0], link_digest: args[1], expires_at: args[2], created_at: args[3],
                });
              } else if (query.includes('DELETE FROM magic_link_flows')) {
                for (const [id, flow] of loginFlows) {
                  if (flow.expires_at <= args[0]) loginFlows.delete(id);
                }
              } else if (query.includes('INSERT INTO otp_login_flows')) {
                otpLoginFlows.set(args[0], { id_hash: args[0], attempt_id: args[1], expires_at: args[2] });
              } else if (query.includes('DELETE FROM otp_login_flows WHERE id_hash')) {
                otpLoginFlows.delete(args[0]);
              } else if (query.includes('DELETE FROM otp_login_flows')) {
                for (const [id, flow] of otpLoginFlows) {
                  if (flow.expires_at <= args[0]) otpLoginFlows.delete(id);
                }
              } else if (query.includes('INSERT INTO google_web_attempts')) {
                googleAttempts.set(args[0], {
                  state: args[1], nonce: args[2], verifier: args[3], expires_at: args[4], sign_out_others: args[5],
                });
              } else if (query.includes('DELETE FROM google_web_attempts')) {
                for (const [id, attempt] of googleAttempts) {
                  if (attempt.expires_at <= args[0]) googleAttempts.delete(id);
                }
              } else if (query.includes('DELETE FROM google_code_claims')) {
                for (const [hash, expiresAt] of googleCodeClaims) {
                  if (expiresAt <= args[0]) googleCodeClaims.delete(hash);
                }
              } else if (query.includes('INSERT INTO google_code_claims')) {
                if (googleCodeClaims.has(args[0])) changes = 0;
                else googleCodeClaims.set(args[0], args[1]);
              } else if (query.includes('INSERT OR IGNORE INTO profile_swipes')) {
                const key = `${args[0]}:${args[1]}`;
                const reverseSwipe = swipes.get(`${args[5]}:${args[6]}`);
                const dailySwipeCount = [...swipes.values()].filter((swipe) => (
                  swipe.user_id === args[11]
                  && swipe.direction === 'right'
                  && swipe.created_at >= args[12]
                  && swipe.created_at < args[13]
                )).length;
                if (
                  swipes.has(key)
                  || args[7] === args[8]
                  || !users.has(args[9])
                  || (args[15] !== 1 && args[10] !== 'left' && dailySwipeCount >= args[14])
                ) {
                  changes = 0;
                } else {
                  swipes.set(key, {
                    user_id: args[0], profile_id: args[1], direction: args[2],
                    created_at: args[3],
                    matched: args[4] === 'right' && reverseSwipe?.direction === 'right' ? 1 : 0,
                  });
                }
              } else if (query.includes('INSERT INTO discovery_preferences')) {
                discoveryPreferences.set(args[0], {
                  minAge: args[1],
                  maxAge: args[2],
                  preferredGenders: args[3],
                  preferredRelationshipGoals: args[4],
                  createdAt: args[5],
                  updatedAt: args[6],
                });
              }

              return { success: true, results: [], meta: { changes } };
            },
            async first() {
              if (query.includes('DELETE FROM google_web_attempts')) {
                for (const [id, attempt] of googleAttempts) {
                  if (attempt.state !== args[0] || attempt.expires_at <= args[1]) continue;
                  googleAttempts.delete(id);

                  return { ...attempt, id_hash: id };
                }

                return null;
              }
              if (query.includes('SELECT direction, matched FROM profile_swipes')) {
                const swipe = swipes.get(`${args[0]}:${args[1]}`);

                return swipe ? { direction: swipe.direction, matched: swipe.matched ?? 0 } : null;
              }
              if (query.includes('SELECT COUNT(*) AS swipeCount FROM profile_swipes')) {
                return {
                  swipeCount: [...swipes.values()].filter((swipe) => (
                    swipe.user_id === args[0]
                    && swipe.direction === 'right'
                    && swipe.created_at >= args[1]
                    && swipe.created_at < args[2]
                  )).length,
                };
              }
              if (query.includes('FROM discovery_preferences WHERE user_id')) {
                return discoveryPreferences.get(args[0]) ?? null;
              }
              if (query.includes('UPDATE users SET')) {
                const user = users.get(args.at(-1));
                if (!user) return null;
                if (query.includes('profile_completed = 1') && !user.profile_completed) {
                  const hasReadyPhoto = images.some((image) =>
                    image.user_id === user.id && image.type === 'default' && image.status === 'ready');
                  if (!query.includes('SELECT 1 FROM images') || !hasReadyPhoto) return null;
                }
                const assignments = query
                  .slice(query.indexOf('SET') + 3, query.indexOf('updated_at'))
                  .split(',')
                  .map((assignment) => assignment.trim().split(' ')[0])
                  .filter(Boolean);

                assignments.forEach((column, index) => { user[column] = args[index]; });
                user.updated_at = args.at(-2);

                return selectUserFields(query.slice(query.indexOf('RETURNING')), user);
              }
              if (query.includes('FROM oauth_connections')) {
                const user = connectionUser(args[0], args[1]);

                return user?.email === args[2] ? user : null;
              }
              if (query.includes('FROM users WHERE id')) {
                return selectUserFields(query, users.get(args[0]));
              }
              if (query.includes('FROM users WHERE email')) {
                const id = userIdsByEmail.get(args[0]);

                return id ? users.get(id) : null;
              }
              if (query.includes('FROM sessions JOIN users')) {
                const row = [...sessions.values()].find((session) => session.refresh_token_hash === args[0] && session.revoked_at === null && session.expires_at > args[1]);
                if (!row) return null;
                const user = users.get(row.user_id);

                return { session_id: row.id, expires_at: row.expires_at, ...user };
              }
              if (query.includes('DELETE FROM magic_link_flows')) {
                const flow = loginFlows.get(args[0]);
                if (!flow || flow.link_digest !== args[1] || flow.expires_at <= args[2]) return null;
                loginFlows.delete(args[0]);

                return { id_hash: flow.id_hash };
              }
              if (query.includes('FROM otp_login_flows')) {
                const flow = otpLoginFlows.get(args[0]);

                return flow?.attempt_id === args[1] && flow.expires_at > args[2] ? flow : null;
              }

              return null;
            },
            async all() {
              if (query.includes('profile_completed = 1')) {
                const preferences = discoveryPreferences.get(args[0]) ?? {
                  minAge: 18,
                  maxAge: 100,
                  preferredGenders: '[]',
                  preferredRelationshipGoals: '[]',
                };
                const preferredGenders = JSON.parse(preferences.preferredGenders);
                const preferredRelationshipGoals = JSON.parse(
                  preferences.preferredRelationshipGoals,
                );
                const excluded = new Set(JSON.parse(args[3]));
                const results = [...users.values()]
                  .filter((user) => (
                    user.id !== args[1]
                    && !swipes.has(`${args[2]}:${user.id}`)
                    && !excluded.has(user.id)
                    && user.profile_completed === 1
                    && user.name
                    && user.birthdate
                    && (() => {
                      const birthdate = new Date(`${user.birthdate}T00:00:00Z`);
                      const today = new Date();
                      let age = today.getUTCFullYear() - birthdate.getUTCFullYear();
                      if (
                        today.getUTCMonth() < birthdate.getUTCMonth()
                        || (
                          today.getUTCMonth() === birthdate.getUTCMonth()
                          && today.getUTCDate() < birthdate.getUTCDate()
                        )
                      ) age -= 1;

                      return age >= preferences.minAge && age <= preferences.maxAge;
                    })()
                    && (
                      preferredGenders.length === 0
                      || preferredGenders.includes(user.gender)
                    )
                    && (
                      preferredRelationshipGoals.length === 0
                      || preferredRelationshipGoals.includes(user.relationship_goal)
                    )
                  ))
                  .map((user) => ({
                    id: user.id,
                    name: user.name,
                    bio: user.bio,
                    gender: user.gender,
                    birthdate: user.birthdate,
                    location: user.location,
                    occupation: user.occupation,
                    education: user.education,
                    relationshipGoal: user.relationship_goal,
                    heightCm: user.height_cm,
                    interests: user.interests_json,
                  }))
                  .slice(0, args[4]);

                return { success: true, results, meta: { changes: 0 } };
              }

              return { success: true, results: [], meta: { changes: 0 } };
            },
          };
        },
      };
    },
    async batch(statements) {
      const results = [];

      for (const statement of statements) {
        if (statement.query.trimStart().startsWith('SELECT')) {
          const row = await statement.first();
          results.push({ success: true, results: row ? [row] : [], meta: { changes: 0 } });
        } else {
          results.push(await statement.run());
        }
      }

      return results;
    },
  };

  return database;
}

function getCookies(response) {
  return response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean);
}

function cookieHeader(cookies) {
  return cookies.map((cookie) => cookie.split(';')[0]).join('; ');
}

async function assertValidationFailure(response) {
  assert.equal(response.status, 400);
  const body = await response.json();

  assert.equal(body.error, 'validation_failed');
  assert.equal(Array.isArray(body.issues), true);
  assert.equal(body.issues.length > 0, true);
  assert.equal(body.issues.every((issue) => (
    typeof issue.path === 'string' && typeof issue.message === 'string'
  )), true);
}

async function createEnv() {
  const providerKeys = await createRsaKeys();
  const tweaseKeys = await createRsaKeys();
  const DB = createDb();
  const tokens = async (claims) => {
    const token = await makeProviderJwt(providerKeys.pair, claims);

    return { access_token: 'opaque-provider-access-token', id_token: token, refresh_token: 'provider-refresh-secret' };
  };
  const env = {
    DB,
    AUTH_JWT_PUBLIC_KEY: providerKeys.publicKey,
    TWEASE_JWT_PRIVATE_KEY: tweaseKeys.privateKey,
    TWEASE_JWT_PUBLIC_KEY: tweaseKeys.publicKey,
    OAUTH_TOKEN_ENCRYPTION_KEY: base64url(crypto.getRandomValues(new Uint8Array(32))),
    ALLOW_CORS: true,
    ALLOWED_ORIGINS: ['http://localhost:8081'],
    AUTH_SERVICE: {},
  };

  return { env, DB, tokens };
}

test('Magic-link login without a provider refresh token creates a user, encrypted connection, and Twease session', async () => {
  const { env, DB, tokens } = await createEnv();
  const providerTokens = await tokens();
  const verifier = 'v'.repeat(43);
  let confirmations = 0;
  let initiation;
  env.AUTH_SERVICE.initMagicLink = async (email, appName, challenge, options) => {
    initiation = { email, appName, challenge, options };

    return Response.json({ link_digest: await pkceChallenge('link-hash') });
  };
  env.AUTH_SERVICE.confirmMagicLink = async (hash, appName, receivedVerifier) => {
    confirmations += 1;
    assert.deepEqual({ hash, appName, verifier: receivedVerifier }, { hash: 'link-hash', appName: 'twease', verifier });

    return Response.json({
      access_token: providerTokens.access_token,
      id_token: providerTokens.id_token,
      token_type: 'Bearer',
      expires_in: 900,
    });
  };

  const foreignLogin = await app.request('https://twease.example/api/auth/magic-link', {
    method: 'POST',
    headers: { Origin: 'https://other.example', 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    body: JSON.stringify({ email: 'person@example.com', code_challenge: await pkceChallenge(verifier) }),
  }, env);
  assert.equal(foreignLogin.status, 403);
  assert.equal(initiation, undefined);

  const initiated = await app.request('https://twease.example/api/auth/magic-link', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    body: JSON.stringify({ email: 'person@example.com', code_challenge: await pkceChallenge(verifier) }),
  }, env);
  assert.equal(initiated.status, 200);
  assert.deepEqual(await initiated.json(), { ok: true });
  assert.deepEqual(initiation, {
    email: 'person@example.com',
    appName: 'twease',
    challenge: await pkceChallenge(verifier),
    options: { platform: 'web' },
  });
  const loginCookie = getCookies(initiated).find((cookie) => cookie.startsWith('twease_login_csrf='));
  assert.match(loginCookie, /HttpOnly/i);
  assert.match(loginCookie, /Secure/i);
  assert.match(loginCookie, /Path=\/api\/auth/i);
  assert.match(loginCookie, /SameSite=Lax/i);
  assert.equal(DB.loginFlows.size, 1);

  const confirm = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web', Cookie: loginCookie.split(';')[0] },
    body: JSON.stringify({ code_verifier: verifier }),
  }, env);
  assert.equal(confirm.status, 200);
  assert.deepEqual(await confirm.json(), { ok: true });

  const cookies = getCookies(confirm);
  const authCookies = cookies.filter((cookie) => /^__Host-twease_(access|refresh)_token=/.test(cookie));
  assert.equal(authCookies.length, 2);
  for (const cookie of authCookies) {
    assert.match(cookie, /; Path=\/(?:;|$)/i);
    assert.match(cookie, /; HttpOnly(?:;|$)/i);
    assert.match(cookie, /; Secure(?:;|$)/i);
    assert.match(cookie, /; SameSite=Lax(?:;|$)/i);
    assert.doesNotMatch(cookie, /; Domain=/i);
  }
  assert.equal(DB.loginFlows.size, 0);
  assert.equal(confirmations, 1);

  const replay = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web', Cookie: loginCookie.split(';')[0] },
    body: JSON.stringify({ code_verifier: verifier }),
  }, env);
  assert.equal(replay.status, 401);
  assert.equal(confirmations, 1);
  assert.equal(DB.users.size, 1);
  assert.equal(DB.connections.size, 1);
  assert.equal(DB.sessions.size, 1);

  const restored = await app.request('https://twease.example/api/users/me', {
    headers: { Cookie: cookieHeader(authCookies) },
  }, env);
  assert.equal(restored.status, 200);
  const legacyCookie = cookieHeader(authCookies).replaceAll('__Host-', '');
  const legacyRestored = await app.request('https://twease.example/api/users/me', {
    headers: { Cookie: legacyCookie },
  }, env);
  assert.equal(legacyRestored.status, 401);
  const localRestored = await app.request('http://localhost:8787/api/users/me', {
    headers: { Cookie: legacyCookie },
  }, { ...env, ALLOW_INSECURE_AUTH_COOKIES: true });
  assert.equal(localRestored.status, 200);
  const insecureProduction = await app.request('http://twease.example/api/users/me', {
    headers: { Cookie: legacyCookie },
  }, env);
  assert.equal(insecureProduction.status, 401);
  const body = await restored.json();
  assert.equal(body.user.email, 'person@example.com');
  assert.notEqual(body.user.id, 'provider-user-1');
  const connection = [...DB.connections.values()][0];
  assert.equal(connection.user_id, body.user.id);
  assert.equal(connection.encrypted_tokens.includes(providerTokens.access_token), false);

  const invalidAccess = await app.request('https://twease.example/api/users/me', {
    headers: {
      Cookie: `__Host-twease_access_token=invalid; ${authCookies
        .find((cookie) => cookie.startsWith('__Host-twease_refresh_token='))
        .split(';')[0]}`,
    },
  }, env);
  assert.equal(invalidAccess.status, 401);
  assert.deepEqual(getCookies(invalidAccess), []);

  for (const headers of [
    { 'X-Client-Type': 'native' },
    { Referer: `${WEB_ORIGIN}/profile-edit` },
    { Origin: 'null', Referer: `${WEB_ORIGIN}/profile-edit` },
    { Origin: 'https://other.example', Referer: `${WEB_ORIGIN}/profile-edit` },
  ]) {
    const denied = await app.request('https://twease.example/api/users/me', {
      method: 'PATCH',
      headers: { Cookie: cookieHeader(authCookies), 'Content-Type': 'application/json', ...headers },
      body: '{',
    }, env);
    assert.equal(denied.status, 403);
  }

  const updateProfile = (data, fields) => app.request('https://twease.example/api/users/me', {
    method: 'PATCH',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({ data, fields }),
  }, env);
  const details = {
    name: 'Test Person', bio: 'Hello', gender: 'not-specified', birthdate: '1997-02-01', profileCompleted: true,
  };
  const missingDetails = await updateProfile({ name: 'Test Person', profileCompleted: true });
  assert.equal(missingDetails.status, 400);
  assert.deepEqual(await missingDetails.json(), { error: 'profile_details_required' });

  const skipped = await updateProfile({ profileSkipped: true });
  assert.equal(skipped.status, 400);

  DB.images.push(
    { user_id: body.user.id, type: 'default', status: 'pending' },
    { user_id: body.user.id, type: 'preview', status: 'ready' },
    { user_id: 'another-user', type: 'default', status: 'ready' },
  );
  const missingPhoto = await updateProfile(details);
  assert.equal(missingPhoto.status, 409);
  assert.deepEqual(await missingPhoto.json(), { error: 'profile_photo_required' });
  assert.equal(DB.users.get(body.user.id).profile_completed, 0);

  DB.users.get(body.user.id).profile_skipped = 1;
  DB.images[0].status = 'ready';
  const updated = await updateProfile(details, ['id', 'name', 'profileCompleted', 'profileSkipped']);
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), {
    user: { id: body.user.id, name: 'Test Person', profileCompleted: true, profileSkipped: false },
  });

  const complete = await app.request('https://twease.example/api/users/me', {
    headers: { Cookie: cookieHeader(authCookies) },
  }, env);
  const completeUser = (await complete.json()).user;
  assert.deepEqual(Object.keys(completeUser).sort(), [
    'bio', 'birthdate', 'education', 'email', 'gender', 'heightCm', 'id',
    'interests', 'location', 'name', 'occupation',
    'profileCompleted', 'profileImageUrl', 'profileSkipped', 'relationshipGoal',
  ]);

  DB.images.length = 0;
  const completeUpdate = await updateProfile({ profileCompleted: true });
  assert.equal(completeUpdate.status, 200);
  const updatedUser = (await completeUpdate.json()).user;
  assert.deepEqual(Object.keys(updatedUser).sort(), Object.keys(completeUser).sort());
  assert.equal(updatedUser.profileSkipped, false);

  const datingProfileUpdate = await app.request('https://twease.example/api/users/me', {
    method: 'PATCH',
    headers: { Origin: 'http://localhost:8081', 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({
      data: {
        location: 'Sofia', occupation: 'Designer', education: 'Sofia University',
        relationshipGoal: 'long-term', heightCm: 172,
        interests: ['Hiking', 'Coffee', 'Hiking'],
      },
    }),
  }, env);
  assert.equal(datingProfileUpdate.status, 200);
  const datingProfile = (await datingProfileUpdate.json()).user;
  assert.equal(datingProfileUpdate.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8081');
  assert.equal(datingProfile.location, 'Sofia');
  assert.equal(datingProfile.heightCm, 172);
  assert.deepEqual(datingProfile.interests, ['Hiking', 'Coffee']);

  const defaultPreferencesResponse = await app.request(
    'https://twease.example/api/users/me/discovery-preferences',
    { headers: { Cookie: cookieHeader(authCookies) } },
    env,
  );
  assert.deepEqual(await defaultPreferencesResponse.json(), {
    preferences: {
      minAge: 18,
      maxAge: 100,
      preferredGenders: [],
      preferredRelationshipGoals: [],
    },
  });

  const preferences = {
    minAge: 25,
    maxAge: 40,
    preferredGenders: ['female'],
    preferredRelationshipGoals: ['long-term'],
  };
  const updatedPreferences = await app.request(
    'https://twease.example/api/users/me/discovery-preferences',
    {
      method: 'PUT',
      headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
      body: JSON.stringify(preferences),
    },
    env,
  );
  assert.equal(updatedPreferences.status, 200);
  assert.deepEqual(await updatedPreferences.json(), { preferences });

  DB.users.set('discovery-user-1', {
    id: 'discovery-user-1', email: 'discovery@example.com', name: 'Maya',
    bio: 'Weekend hiker', gender: 'female', birthdate: '1995-04-12',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: 'Sofia', occupation: 'Designer', education: 'Sofia University',
    relationship_goal: 'long-term', height_cm: 170,
    interests_json: '["Hiking","Coffee"]', updated_at: Math.floor(Date.now() / 1000),
  });
  DB.users.set('filtered-discovery-user', {
    id: 'filtered-discovery-user', email: 'filtered@example.com', name: 'Boris',
    bio: null, gender: 'male', birthdate: '1995-04-12',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: 'Sofia', occupation: null, education: null,
    relationship_goal: 'long-term', height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  const discovery = await app.request('https://twease.example/api/users/discovery', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({ limit: 1, excludeIds: [] }),
  }, env);
  assert.equal(discovery.status, 200);
  const discoveryProfiles = (await discovery.json()).profiles;
  assert.equal(discoveryProfiles[0].age >= 18, true);
  const { age: _age, ...discoveryProfile } = discoveryProfiles[0];
  assert.deepEqual(discoveryProfile, {
      id: 'discovery-user-1', name: 'Maya', bio: 'Weekend hiker', gender: 'female',
      location: 'Sofia', occupation: 'Designer', education: 'Sofia University',
      relationshipGoal: 'long-term', heightCm: 170, interests: ['Hiking', 'Coffee'], photoKeys: [],
  });

  const excludedDiscovery = await app.request('https://twease.example/api/users/discovery', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({ limit: 1, excludeIds: ['discovery-user-1'] }),
  }, env);
  assert.deepEqual(await excludedDiscovery.json(), { profiles: [] });

  const swipePayload = {
    swipes: [{ profileId: 'discovery-user-1', direction: 'left' }],
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const swiped = await app.request('https://twease.example/api/users/discovery/swipes', {
      method: 'POST',
      headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
      body: JSON.stringify(swipePayload),
    }, env);
    assert.equal(swiped.status, 200);
    assert.deepEqual(await swiped.json(), { type: 'ok', matched: false });
  }
  assert.equal(DB.swipes.size, 1);

  DB.users.set('match-user', {
    id: 'match-user', email: 'match@example.com', name: 'Alex',
    bio: null, gender: null, birthdate: '1994-03-05',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: null, occupation: null, education: null,
    relationship_goal: null, height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  DB.swipes.set(`match-user:${body.user.id}`, {
    user_id: 'match-user', profile_id: body.user.id, direction: 'right',
    created_at: Math.floor(Date.now() / 1000),
  });
  const matchPayload = {
    swipes: [{ profileId: 'match-user', direction: 'right' }],
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const matched = await app.request('https://twease.example/api/users/discovery/swipes', {
      method: 'POST',
      headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
      body: JSON.stringify(matchPayload),
    }, env);

    assert.equal(matched.status, 200);
    assert.deepEqual(await matched.json(), { type: 'ok', matched: true });
  }

  DB.users.set('stable-result-user', {
    id: 'stable-result-user', email: 'stable@example.com', name: 'Sam',
    bio: null, gender: null, birthdate: '1992-09-10',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: null, occupation: null, education: null,
    relationship_goal: null, height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  const stablePayload = {
    swipes: [{ profileId: 'stable-result-user', direction: 'right' }],
  };
  const initiallyUnmatched = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify(stablePayload),
  }, env);
  assert.deepEqual(await initiallyUnmatched.json(), { type: 'ok', matched: false });

  DB.swipes.set(`stable-result-user:${body.user.id}`, {
    user_id: 'stable-result-user', profile_id: body.user.id, direction: 'right',
    created_at: Math.floor(Date.now() / 1000), matched: 1,
  });
  const repeatedUnmatched = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify(stablePayload),
  }, env);
  assert.deepEqual(await repeatedUnmatched.json(), { type: 'ok', matched: false });

  env.DAILY_SWIPE_LIMIT = 3;
  DB.users.set('last-like-user', {
    id: 'last-like-user', email: 'last-like@example.com', name: 'Toni',
    bio: null, gender: null, birthdate: '1991-06-14',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: null, occupation: null, education: null,
    relationship_goal: null, height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  const lastAllowedLike = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({
      swipes: [{ profileId: 'last-like-user', direction: 'right' }],
    }),
  }, env);

  assert.equal(lastAllowedLike.status, 200);
  assert.deepEqual(await lastAllowedLike.json(), { type: 'ok', matched: false });

  DB.users.set('limited-user', {
    id: 'limited-user', email: 'limited@example.com', name: 'Niki',
    bio: null, gender: null, birthdate: '1993-07-08',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: null, occupation: null, education: null,
    relationship_goal: null, height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  const limited = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({
      swipes: [{ profileId: 'limited-user', direction: 'right' }],
    }),
  }, env);
  const limitResult = await limited.json();

  assert.equal(limited.status, 200);
  assert.equal(limitResult.code, 'daily_limit_reached');
  assert.equal(limitResult.resetsInSeconds > 0, true);
  assert.equal(DB.swipes.has(`${body.user.id}:limited-user`), false);

  DB.users.set('left-after-limit-user', {
    id: 'left-after-limit-user', email: 'left-after-limit@example.com', name: 'Dani',
    bio: null, gender: null, birthdate: '1996-02-19',
    profile_image_url: null, profile_completed: 1, profile_skipped: 0,
    location: null, occupation: null, education: null,
    relationship_goal: null, height_cm: null,
    interests_json: '[]', updated_at: Math.floor(Date.now() / 1000),
  });
  const leftAfterLimit = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({
      swipes: [{ profileId: 'left-after-limit-user', direction: 'left' }],
    }),
  }, env);

  assert.equal(leftAfterLimit.status, 200);
  assert.deepEqual(await leftAfterLimit.json(), { type: 'ok', matched: false });
  assert.equal(DB.swipes.has(`${body.user.id}:left-after-limit-user`), true);

  const afterSwipe = await app.request('https://twease.example/api/users/discovery', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({ limit: 1, excludeIds: ['match-user', 'limited-user'] }),
  }, env);
  assert.deepEqual(await afterSwipe.json(), { profiles: [] });

  env.SWIPE_LIMIT_EXEMPT_USER_ID = body.user.id;
  const exemptSwipe = await app.request('https://twease.example/api/users/discovery/swipes', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', Cookie: cookieHeader(authCookies) },
    body: JSON.stringify({ swipes: [{ profileId: 'limited-user', direction: 'right' }] }),
  }, env);
  assert.equal(exemptSwipe.status, 200);
  assert.deepEqual(await exemptSwipe.json(), { type: 'ok', matched: false });
  assert.equal(DB.swipes.has(`${body.user.id}:limited-user`), true);

  const refreshCookie = authCookies.find((cookie) => cookie.startsWith('__Host-twease_refresh_token='));
  for (const route of ['refresh', 'logout']) {
    for (const headers of [{}, { Origin: 'https://other.example' }]) {
      const denied = await app.request(`${WEB_ORIGIN}/api/auth/${route}`, {
        method: 'POST',
        headers: { Cookie: refreshCookie.split(';')[0], ...headers },
      }, env);
      assert.equal(denied.status, 403);
      assert.deepEqual(getCookies(denied), []);
    }
  }
  const refreshed = await app.request('https://twease.example/api/auth/refresh', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, Cookie: refreshCookie.split(';')[0] },
  }, env);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(await refreshed.clone().json(), { ok: true });
  const refreshedCookies = getCookies(refreshed);
  assert.equal(refreshedCookies.length, 2);
  const rejectedRefresh = await app.request('https://twease.example/api/auth/refresh', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, Cookie: refreshCookie.split(';')[0] },
  }, env);
  assert.equal(rejectedRefresh.status, 401);
  const clearedCookies = getCookies(rejectedRefresh);
  assert.equal(clearedCookies.length, 2);
  for (const name of ['__Host-twease_access_token', '__Host-twease_refresh_token']) {
    const cookie = clearedCookies.find((value) => value.startsWith(`${name}=`));
    assert.match(cookie, /; Max-Age=0(?:;|$)/i);
    assert.match(cookie, /; Path=\/(?:;|$)/i);
    assert.match(cookie, /; Secure(?:;|$)/i);
  }

  assert.notEqual(
    refreshedCookies.find((cookie) => cookie.startsWith('__Host-twease_refresh_token=')).split(';')[0],
    refreshCookie.split(';')[0],
  );

  const logout = await app.request('https://twease.example/api/auth/logout', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, Cookie: cookieHeader(refreshedCookies) },
  }, env);
  assert.equal(logout.status, 200);
  assert.notEqual([...DB.sessions.values()][0].revoked_at, null);
});

test('email codes require PKCE and a matching browser cookie for web', async () => {
  const { env, DB, tokens } = await createEnv();
  const providerTokens = await tokens();
  const issued = [];
  const confirmed = [];
  const attempts = new Map();
  const email = 'person@example.com';
  const code = '012345';
  const verifier = 'v'.repeat(43);
  const challenge = await pkceChallenge(verifier);
  let sendStatus = 200;
  env.AUTH_SERVICE.initOtp = async (...args) => {
    issued.push(args);

    if (sendStatus !== 200) return new Response(null, { status: sendStatus });
    const attemptId = crypto.randomUUID();
    attempts.set(attemptId, { challenge: args[2], platform: args[3] });

    return Response.json({ attempt_id: attemptId });
  };
  env.AUTH_SERVICE.confirmOtp = async (...args) => {
    confirmed.push(args);

    const [, , submittedCode, attemptId, submittedVerifier, platform] = args;
    const attempt = attempts.get(attemptId);
    if (submittedCode !== code || attempt?.platform !== platform || attempt.challenge !== await pkceChallenge(submittedVerifier)) {
      return new Response(null, { status: 401 });
    }

    attempts.delete(attemptId);
    return Response.json({ ...providerTokens, user: { email } });
  };

  const request = (path, body, client, headers = {}) => app.request(`${WEB_ORIGIN}/api/auth/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Type': client,
      ...(client === 'web' ? { Origin: WEB_ORIGIN } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  }, env);
  const requestBody = { email: ' Person@Example.com ', code_challenge: challenge };

  await assertValidationFailure(await request('otp', { email }, 'web'));
  const sent = await request('otp', requestBody, 'web');
  assert.equal(sent.status, 200);
  const webCookies = getCookies(sent);
  assert.equal(webCookies.length, 1);
  assert.match(webCookies[0], /^__Host-twease_otp_csrf=.*HttpOnly/);
  const webBody = { email, code, code_verifier: verifier, ...(await sent.json()) };
  const cookie = { Cookie: cookieHeader(webCookies) };
  assert.equal(DB.sessions.size, 0);
  assert.deepEqual(issued, [[email, 'twease', challenge, 'web']]);

  const foreign = await request('otp-confirm', webBody, 'web', { ...cookie, Origin: 'https://other.example' });
  assert.equal(foreign.status, 403);
  const missingOrigin = await app.request(`${WEB_ORIGIN}/api/auth/otp-confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    body: JSON.stringify(webBody),
  }, env);
  assert.equal(missingOrigin.status, 403);
  await assertValidationFailure(await request('otp-confirm', { ...webBody, code: 12345 }, 'native'));
  await assertValidationFailure(await request('otp-confirm', { email, code, attempt_id: webBody.attempt_id }, 'native'));
  assert.equal((await request('otp-confirm', webBody, 'web')).status, 401);
  assert.equal((await request('otp-confirm', { ...webBody, attempt_id: crypto.randomUUID() }, 'web', cookie)).status, 401);
  assert.deepEqual(confirmed, []);
  assert.equal((await request('otp-confirm', webBody, 'native')).status, 401);

  const invalid = await request('otp-confirm', { ...webBody, code: '999999' }, 'web', cookie);
  assert.equal(invalid.status, 401);
  assert.deepEqual(getCookies(invalid), []);
  assert.equal(DB.sessions.size, 0);

  const web = await request('otp-confirm', webBody, 'web', cookie);
  assert.equal(web.status, 200);
  assert.deepEqual(await web.json(), { ok: true });
  const cookies = getCookies(web);
  assert.equal(cookies.length, 3);
  assert.ok(cookies.some((value) => value.startsWith('__Host-twease_otp_csrf=') && value.includes('Max-Age=0')));
  const webMe = await app.request(`${WEB_ORIGIN}/api/users/me`, {
    headers: { Cookie: cookieHeader(cookies) },
  }, env);
  assert.equal(webMe.status, 200);
  assert.equal((await request('otp-confirm', webBody, 'web', cookie)).status, 401);

  const sentNative = await request('otp', requestBody, 'native');
  assert.equal(sentNative.status, 200);
  assert.deepEqual(getCookies(sentNative), []);
  const nativeBody = { email, code, code_verifier: verifier, sign_out_others: true, ...(await sentNative.json()) };
  assert.equal((await request('otp-confirm', { ...nativeBody, code_verifier: 'x'.repeat(43) }, 'native')).status, 401);
  assert.equal([...DB.sessions.values()][0].revoked_at, null);
  const native = await request('otp-confirm', nativeBody, 'native');
  assert.equal(native.status, 200);
  assert.deepEqual(getCookies(native), []);
  const nativeTokens = await native.json();
  assert.deepEqual(Object.keys(nativeTokens).sort(), ['access_token', 'refresh_token']);
  assert.ok(nativeTokens.access_token);
  assert.ok(nativeTokens.refresh_token);
  const nativeMe = await app.request(`${WEB_ORIGIN}/api/users/me`, {
    headers: { Authorization: `Bearer ${nativeTokens.access_token}` },
  }, env);
  assert.equal(nativeMe.status, 200);

  assert.equal((await webMe.json()).user.id, (await nativeMe.json()).user.id);
  assert.equal(DB.sessions.size, 2);
  assert.deepEqual([...DB.sessions.values()].map((session) => session.revoked_at === null), [false, true]);
  assert.deepEqual(confirmed, [
    [email, 'twease', code, webBody.attempt_id, verifier, 'native'],
    [email, 'twease', '999999', webBody.attempt_id, verifier, 'web'],
    [email, 'twease', code, webBody.attempt_id, verifier, 'web'],
    [email, 'twease', code, nativeBody.attempt_id, 'x'.repeat(43), 'native'],
    [email, 'twease', code, nativeBody.attempt_id, verifier, 'native'],
  ]);

  sendStatus = 429;
  assert.equal((await request('otp', requestBody, 'web')).status, 429);
});

test('Google confirmation exchanges a PKCE code, checks the ID token and links verified accounts', async (t) => {
  const { env, DB, tokens } = await createEnv();
  const { pair } = await createRsaKeys();
  const email = 'person@gmail.com';
  const nonce = crypto.randomUUID();
  const verifier = 'v'.repeat(43);
  const clientId = 'test-client.apps.googleusercontent.com';
  env.GOOGLE_AUTH_CLIENT_ID = clientId;
  env.GOOGLE_AUTH_SECRET = 'test-client-secret';
  env.AUTH_SERVICE.confirmOtp = async () => Response.json(await tokens({ email }));

  const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), alg: 'RS256', use: 'sig' };
  let claims = { sub: 'google-subject', iss: 'https://accounts.google.com', aud: clientId, nonce, email };
  let redirect = false;
  const callbacks = [];
  let webChallenge;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    const body = Object.fromEntries(init.body);
    assert.deepEqual({
      client_id: body.client_id,
      client_secret: body.client_secret,
      grant_type: body.grant_type,
    }, {
      client_id: clientId, client_secret: 'test-client-secret', grant_type: 'authorization_code',
    });
    assert.match(body.code, /^google-code-/);
    if (body.redirect_uri.endsWith('/api/auth/gauth-callback')) {
      assert.equal(await pkceChallenge(body.code_verifier), webChallenge);
    } else {
      assert.equal(body.code_verifier, verifier);
    }
    callbacks.push(body.redirect_uri);

    if (redirect) return Response.redirect('https://other.example/token', 307);

    return Response.json({ access_token: 'google-access', id_token: await makeProviderJwt(pair, claims) });
  });

  const confirm = (type, code = 'google-code-native', origin, signOutOthers = false) => app.request(`${WEB_ORIGIN}/api/auth/google-confirm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Type': type,
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify({ code, code_verifier: verifier, nonce, sign_out_others: signOutOthers }),
  }, env);
  const internal = await app.request(`${WEB_ORIGIN}/api/auth/otp-confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
    body: JSON.stringify({ email, code: '123456', attempt_id: crypto.randomUUID(), code_verifier: verifier }),
  }, env);
  assert.equal(internal.status, 200);
  assert.equal((await confirm('web', 'google-code-native', WEB_ORIGIN)).status, 400);
  assert.equal((await confirm('native', 'google-code-native', WEB_ORIGIN)).status, 400);
  assert.equal(callbacks.length, 0);

  const reject = (code) => app.request(`${WEB_ORIGIN}/api/auth/google-reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
    body: JSON.stringify({ code }),
  }, env);
  const rejectedCode = 'google-code-rejected';
  assert.equal((await reject(rejectedCode)).status, 204);
  assert.equal((await reject(rejectedCode)).status, 204);
  assert.ok(DB.googleCodeClaims.has(await pkceChallenge(rejectedCode)));
  assert.equal((await confirm('native', rejectedCode)).status, 401);
  assert.equal(callbacks.length, 0);

  const start = (api, origin, query = '') => app.request(`${api}/api/auth/google-start${query}`, {
    method: 'POST',
    headers: { 'X-Client-Type': 'web', ...(origin ? { Origin: origin } : {}) },
  }, env);
  assert.equal((await start('https://twease.app', 'https://other.example')).status, 403);
  assert.equal((await start('https://twease.app')).status, 403);
  assert.equal(DB.googleAttempts.size, 0);

  const started = await start('https://twease.app', 'https://twease.app');
  assert.equal(started.status, 200);
  const authorize = new URL((await started.json()).url);
  assert.equal(authorize.origin, 'https://accounts.google.com');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://twease.app/api/auth/gauth-callback');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  webChallenge = authorize.searchParams.get('code_challenge');
  const state = authorize.searchParams.get('state');
  claims = { ...claims, nonce: authorize.searchParams.get('nonce') };

  const cookies = getCookies(started);
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^__Host-twease_google_attempt=/);
  for (const attr of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) {
    assert.ok(cookies[0].includes(attr));
  }
  const callback = (params, cookie = cookieHeader(cookies), api = 'https://twease.app') =>
    app.request(`${api}/api/auth/gauth-callback?${new URLSearchParams(params)}`, {
      headers: cookie ? { Cookie: cookie } : {},
    }, env);
  const noCookieCode = 'google-code-no-cookie';
  for (const invalid of [
    await callback({ code: 'google-code-wrong-state', state: 'x'.repeat(43) }),
    await callback({ code: noCookieCode, state }, ''),
    await callback({ code: noCookieCode, state }),
    await callback({ code: 'google-code-consumed-state', state }),
  ]) {
    assert.equal(invalid.status, 303);
    assert.equal(invalid.headers.get('Location'), 'https://twease.app/gauth-callback?status=failed');
    assert.equal(getCookies(invalid).length, 0);
  }
  assert.equal(DB.googleAttempts.size, 0);
  assert.equal((await confirm('native', noCookieCode)).status, 401);
  assert.equal(callbacks.length, 0);

  const next = await start('https://twease.app', 'https://twease.app', '?sign_out_others=true');
  assert.equal([...DB.sessions.values()][0].revoked_at, null);
  const nextAuthorize = new URL((await next.json()).url);
  const nextCookie = cookieHeader(getCookies(next));
  webChallenge = nextAuthorize.searchParams.get('code_challenge');
  claims = { ...claims, nonce: nextAuthorize.searchParams.get('nonce') };
  const query = { code: 'google-code-web', state: nextAuthorize.searchParams.get('state') };
  const responses = await Promise.all([callback(query, nextCookie), callback(query, nextCookie)]);
  const web = responses.find((response) => response.headers.get('Location') === 'https://twease.app/gauth-callback');
  assert.ok(web);
  assert.equal(web.status, 303);
  assert.equal(web.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(web.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual([...DB.sessions.values()].map((session) => session.revoked_at === null), [false, true]);
  const sessionCookies = getCookies(web).filter((cookie) => /__Host-twease_(access|refresh)_token=/.test(cookie));
  assert.equal(sessionCookies.length, 2);
  assert.ok(sessionCookies.every((cookie) => cookie.includes('HttpOnly')));
  assert.ok(getCookies(web).some((cookie) => cookie.startsWith('__Host-twease_google_attempt=') && cookie.includes('Max-Age=0')));
  assert.equal(responses.filter((response) => response.headers.get('Location')?.endsWith('?status=failed')).length, 1);
  assert.deepEqual(callbacks, ['https://twease.app/api/auth/gauth-callback']);
  assert.equal(DB.googleAttempts.size, 0);
  assert.equal(DB.users.size, 1);
  assert.equal(DB.connections.size, 2);
  const me = await app.request('https://twease.app/api/users/me', {
    headers: { Cookie: cookieHeader(sessionCookies) },
  }, env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, email);

  env.ALLOW_INSECURE_AUTH_COOKIES = true;
  const localApi = 'http://localhost:8789';
  const local = await start(localApi, 'http://localhost:8081');
  assert.equal(local.status, 200);
  const localAuthorize = new URL((await local.json()).url);
  assert.equal(localAuthorize.searchParams.get('redirect_uri'), `${localApi}/api/auth/gauth-callback`);
  assert.match(getCookies(local)[0], /^twease_google_attempt=/);
  const declined = await callback(
    { state: localAuthorize.searchParams.get('state'), error: 'access_denied' },
    cookieHeader(getCookies(local)), localApi,
  );
  assert.equal(declined.headers.get('Location'), 'http://localhost:8081/gauth-callback?status=failed');
  assert.equal(DB.googleAttempts.size, 0);
  assert.equal(callbacks.length, 1);

  claims = { ...claims, iss: 'accounts.google.com', nonce };
  const native = await confirm('native', 'google-code-native', undefined, true);
  assert.equal(native.status, 200);
  assert.deepEqual(Object.keys(await native.json()).sort(), ['access_token', 'refresh_token']);
  assert.deepEqual(getCookies(native), []);
  assert.equal(callbacks.at(-1), 'https://twease.app/gauth-native-callback');
  assert.equal(DB.connections.size, 2);

  const goodClaims = claims;
  for (const [index, bad] of [{ nonce: crypto.randomUUID() }, { aud: 'wrong-audience' }, { email_verified: false }].entries()) {
    claims = { ...goodClaims, ...bad };
    assert.equal((await confirm('native', `google-code-invalid-${index}`)).status, 502);
  }
  claims = { ...goodClaims, sub: 'third-party-subject', email: 'person@other.example' };
  assert.equal((await confirm('native', 'google-code-email')).status, 409);
  redirect = true;
  assert.equal((await confirm('native', 'google-code-redirect')).status, 502);
  assert.equal((await confirm('native', 'google-code-redirect')).status, 401);
  assert.equal(DB.sessions.size, 3);
  assert.deepEqual([...DB.sessions.values()].map((session) => session.revoked_at === null), [false, false, true]);
  assert.equal(DB.users.size, 1);

  const googleKey = `https://accounts.google.com:${goodClaims.sub}`;
  const originalConnection = DB.connections.get(googleKey);
  const profileForSession = async (response) => {
    assert.equal(response.status, 200);
    const { access_token } = await response.json();
    const profile = await app.request(`${WEB_ORIGIN}/api/users/me`, {
      headers: { Authorization: `Bearer ${access_token}` },
    }, env);
    assert.equal(profile.status, 200);
    return (await profile.json()).user;
  };
  const emailSignIn = (address) => app.request(`${WEB_ORIGIN}/api/auth/otp-confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
    body: JSON.stringify({ email: address, code: '123456', attempt_id: crypto.randomUUID(), code_verifier: verifier }),
  }, env);
  const originalProfile = await profileForSession(await emailSignIn(email));
  assert.equal(originalProfile.id, originalConnection.user_id);

  redirect = false;
  claims = { ...goodClaims, email: 'changed@other.example' };
  assert.equal((await confirm('native', 'google-code-untrusted-change')).status, 409);
  assert.equal(DB.connections.get(googleKey).user_id, originalProfile.id);
  assert.equal(DB.users.size, 1);

  claims = { ...goodClaims, email: 'new-address@gmail.com' };
  const newProfile = await profileForSession(await confirm('native', 'google-code-new-email'));
  assert.equal(newProfile.email, claims.email);
  assert.notEqual(newProfile.id, originalProfile.id);
  assert.equal(DB.connections.get(googleKey).id, originalConnection.id);
  assert.equal(DB.connections.get(googleKey).user_id, newProfile.id);
  assert.equal(DB.connections.get(googleKey).provider_email, newProfile.email);
  assert.equal((await profileForSession(await emailSignIn(email))).id, originalProfile.id);

  const existingEmail = 'existing@gmail.com';
  env.AUTH_SERVICE.confirmOtp = async () => Response.json(await tokens({ sub: 'other-email-subject', email: existingEmail }));
  const existingProfile = await profileForSession(await emailSignIn(existingEmail));
  claims = { ...goodClaims, email: existingEmail };
  assert.equal((await profileForSession(await confirm('native', 'google-code-existing-email'))).id, existingProfile.id);
  assert.equal(DB.connections.get(googleKey).user_id, existingProfile.id);
  assert.equal(DB.connections.get(googleKey).provider_email, existingEmail);
  assert.equal(DB.users.size, 3);
});

test('web magic links require a matching single-use login CSRF cookie independently of PKCE', async () => {
  const { env, DB } = await createEnv();
  const verifier = 'v'.repeat(43);
  let confirmations = 0;
  let linkDigest;
  env.AUTH_SERVICE.initMagicLink = async () => linkDigest
    ? Response.json({ link_digest: linkDigest })
    : new Response(null, { status: 204 });
  env.AUTH_SERVICE.confirmMagicLink = async () => {
    confirmations += 1;

    return new Response(null, { status: 401 });
  };

  const withoutCookie = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    body: JSON.stringify({ code_verifier: verifier }),
  }, env);
  assert.equal(withoutCookie.status, 401);
  assert.equal(confirmations, 0);

  const initiate = async () => app.request('https://twease.example/api/auth/magic-link', {
    method: 'POST', headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    body: JSON.stringify({ email: 'person@example.com', code_challenge: await pkceChallenge(verifier) }),
  }, env);
  const missingDigest = await initiate();
  assert.equal(missingDigest.status, 502);
  assert.deepEqual(getCookies(missingDigest), []);
  assert.equal(DB.loginFlows.size, 0);

  linkDigest = await pkceChallenge('link-hash');
  const initiated = await initiate();
  const loginCookie = getCookies(initiated).find((cookie) => cookie.startsWith('twease_login_csrf='));

  const wrongLink = await app.request('https://twease.example/api/auth/magic-link-confirm/other-link', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web', Cookie: loginCookie.split(';')[0] },
    body: JSON.stringify({ code_verifier: 'x'.repeat(43) }),
  }, env);
  assert.equal(wrongLink.status, 401);
  assert.deepEqual(getCookies(wrongLink), []);
  assert.equal(confirmations, 0);
  assert.equal(DB.loginFlows.size, 1);

  const wrongVerifier = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web', Cookie: loginCookie.split(';')[0] },
    body: JSON.stringify({ code_verifier: 'x'.repeat(43) }),
  }, env);
  assert.equal(wrongVerifier.status, 401);
  assert.ok(getCookies(wrongVerifier).some((cookie) => cookie.startsWith('twease_login_csrf=') && cookie.includes('Max-Age=0')));
  assert.equal(confirmations, 1);
  assert.equal(DB.loginFlows.size, 0);

  const replay = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json', 'X-Client-Type': 'web', Cookie: loginCookie.split(';')[0] },
    body: JSON.stringify({ code_verifier: verifier }),
  }, env);
  assert.equal(replay.status, 401);
  assert.equal(confirmations, 1);
  assert.equal(DB.loginFlows.size, 0);
});

test('native sessions return token bodies, rotate refresh tokens, and reject mixed credentials', async () => {
  const { env, DB, tokens } = await createEnv();
  env.AUTH_SERVICE.confirmMagicLink = async () => Response.json(await tokens());

  const confirm = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
    body: JSON.stringify({ code_verifier: 'v'.repeat(43) }),
  }, env);
  assert.equal(confirm.status, 200);
  assert.equal(getCookies(confirm).length, 0);
  assert.equal(confirm.headers.get('Authorization'), null);
  assert.equal(confirm.headers.get('X-Refresh-Token'), null);
  const sessionTokens = await confirm.json();
  assert.deepEqual(Object.keys(sessionTokens).sort(), ['access_token', 'refresh_token']);
  assert.ok(sessionTokens.access_token);
  assert.ok(sessionTokens.refresh_token);
  const sessionId = JSON.parse(Buffer.from(sessionTokens.access_token.split('.')[1], 'base64url')).sid;
  assert.ok(DB.sessions.has(sessionId));

  const restored = await app.request('https://twease.example/api/users/me', {
    headers: { Authorization: `Bearer ${sessionTokens.access_token}` },
  }, env);
  assert.equal(restored.status, 200);

  const mixed = await app.request('https://twease.example/api/users/me', {
    headers: {
      Authorization: `Bearer ${sessionTokens.access_token}`,
      Cookie: '__Host-twease_refresh_token=unexpected-cookie',
    },
  }, env);
  assert.equal(mixed.status, 400);

  const refreshed = await app.request('https://twease.example/api/auth/refresh', {
    method: 'POST', headers: { Authorization: `Bearer ${sessionTokens.refresh_token}` },
  }, env);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.headers.get('Authorization'), null);
  assert.equal(refreshed.headers.get('X-Refresh-Token'), null);
  const refreshedTokens = await refreshed.json();
  assert.deepEqual(Object.keys(refreshedTokens).sort(), ['access_token', 'refresh_token']);
  assert.ok(refreshedTokens.access_token);
  assert.ok(refreshedTokens.refresh_token);
  assert.notEqual(refreshedTokens.refresh_token, sessionTokens.refresh_token);
  assert.equal(JSON.parse(Buffer.from(refreshedTokens.access_token.split('.')[1], 'base64url')).sid, sessionId);

  const replayedRefresh = await app.request('https://twease.example/api/auth/refresh', {
    method: 'POST', headers: { Authorization: `Bearer ${sessionTokens.refresh_token}` },
  }, env);
  assert.equal(replayedRefresh.status, 401);
  assert.equal([...DB.sessions.values()][0].revoked_at, null);

  const logout = await app.request('https://twease.example/api/auth/logout', {
    method: 'POST', headers: { Authorization: `Bearer ${refreshedTokens.refresh_token}` },
  }, env);
  assert.equal(logout.status, 200);
  assert.notEqual([...DB.sessions.values()][0].revoked_at, null);
});

test('magic-link sign-out of other devices is opt-in and scoped to the verified user', async () => {
  const { env, tokens } = await createEnv();
  const confirm = async (sub, email, options = {}) => {
    env.AUTH_SERVICE.confirmMagicLink = async () => Response.json(await tokens({ sub, email }));
    const response = await app.request(`${WEB_ORIGIN}/api/auth/magic-link-confirm/link-hash`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ code_verifier: 'v'.repeat(43), ...options }),
    }, env);
    assert.equal(response.status, 200);

    return response.json();
  };
  const refresh = (token) => app.request(`${WEB_ORIGIN}/api/auth/refresh`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  }, env);
  const old = await confirm('first', 'first@example.com');
  const second = await confirm('first', 'first@example.com', { sign_out_others: false });
  const unrelated = await confirm('other', 'other@example.com');
  const rotated = await refresh(old.refresh_token);
  assert.equal(rotated.status, 200);
  const current = await confirm('first', 'first@example.com', { sign_out_others: true });

  assert.equal((await refresh((await rotated.json()).refresh_token)).status, 401);
  assert.equal((await refresh(second.refresh_token)).status, 401);
  assert.equal((await refresh(unrelated.refresh_token)).status, 200);
  assert.equal((await refresh(current.refresh_token)).status, 200);
  const me = await app.request(`${WEB_ORIGIN}/api/users/me`, {
    headers: { Authorization: `Bearer ${old.access_token}` },
  }, env);
  assert.equal(me.status, 200);
});

test('email sign-in resolves the user by verified email even when a provider subject is already linked', async () => {
  const { env, DB, tokens } = await createEnv();
  const newEmail = 'new-address@example.com';
  const providerTokens = [
    await tokens({ sub: 'provider-user-1' }),
    await tokens({ sub: 'provider-user-2' }),
    await tokens({ sub: 'provider-user-1', email: newEmail }),
  ];
  env.AUTH_SERVICE.confirmMagicLink = async () => Response.json(providerTokens.shift());

  const users = [];
  for (const hash of ['first-link', 'second-link', 'changed-email-link']) {
    const response = await app.request(`https://twease.example/api/auth/magic-link-confirm/${hash}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ code_verifier: 'v'.repeat(43) }),
    }, env);
    const sessionTokens = await response.json();
    const session = await app.request('https://twease.example/api/users/me', {
      headers: { Authorization: `Bearer ${sessionTokens.access_token}` },
    }, env);
    users.push((await session.json()).user);
  }

  assert.equal(users[0].id, users[1].id);
  assert.notEqual(users[0].id, users[2].id);
  assert.equal(users[2].email, newEmail);
  assert.equal(DB.connections.get('t-auth:provider-user-1').user_id, users[2].id);
  assert.equal(DB.connections.get('t-auth:provider-user-2').user_id, users[0].id);
  assert.equal(DB.users.size, 2);
  assert.equal(DB.connections.size, 2);
});

test('changing sign-in email verifies the current address first and preserves the existing profile', async (t) => {
  const { env, tokens } = await createEnv();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const migration of ['0001_schema.sql', '0002_auth_flows.sql']) {
    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  }
  let cancelBeforeNewCodeSave = false;
  env.DB = {
    prepare(sql) {
      return {
        bind(...args) {
          if (cancelBeforeNewCodeSave && sql.startsWith('UPDATE email_changes SET new_email = ?')) {
            cancelBeforeNewCodeSave = false;
            db.prepare('DELETE FROM email_changes WHERE id = ?').run(args.at(-2));
          }
          const statement = db.prepare(sql);
          return {
            first: () => statement.get(...args) ?? null,
            run: () => /^SELECT\b/i.test(sql)
              ? { results: statement.all(...args), meta: { changes: 0 } }
              : { results: [], meta: { changes: statement.run(...args).changes } },
          };
        },
      };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const oldEmail = 'old@example.com';
  const newEmail = 'new@example.com';
  const takenEmail = 'taken@example.com';
  const attempts = new Map();
  let pauseOtpDelivery;
  let pauseOtpConfirmation;
  let failNewDelivery = false;
  let nextCode;
  env.AUTH_SERVICE.initOtp = async (email, appName, challenge, platform) => {
    if (failNewDelivery && email === newEmail) return new Response(null, { status: 429 });
    const id = crypto.randomUUID();
    const code = nextCode ?? (email === oldEmail ? '111111' : '222222');
    nextCode = undefined;
    attempts.set(id, { email, appName, challenge, platform, code });
    await pauseOtpDelivery?.(id);
    return Response.json({ attempt_id: id });
  };
  env.AUTH_SERVICE.confirmOtp = async (email, appName, code, id, verifier, platform) => {
    const attempt = attempts.get(id);
    if (!attempt || attempt.email !== email || attempt.code !== code ||
      attempt.appName !== appName || attempt.platform !== platform ||
      attempt.challenge !== await pkceChallenge(verifier)) return new Response(null, { status: 401 });
    attempts.delete(id);
    await pauseOtpConfirmation?.(email);
    return Response.json(await tokens({ sub: email, email }));
  };

  const post = (path, body, accessToken) => app.request(`${WEB_ORIGIN}/api/${path}`, {
    method: 'POST',
    headers: {
      'X-Client-Type': 'native',
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  }, env);
  const oldVerifier = 'a'.repeat(43);
  const oldChallenge = await pkceChallenge(oldVerifier);
  const findProfile = async (accessToken) => {
    const response = await app.request(`${WEB_ORIGIN}/api/users/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    }, env);
    assert.equal(response.status, 200);
    return (await response.json()).user;
  };
  const startLogin = async (email) => {
    const response = await post('auth/otp', { email, code_challenge: oldChallenge });
    assert.equal(response.status, 200);
    return (await response.json()).attempt_id;
  };
  const completeLogin = async (email, attemptId, code) => {
    const response = await post('auth/otp-confirm', {
      email, attempt_id: attemptId, code, code_verifier: oldVerifier,
    });
    assert.equal(response.status, 200);
    return (await response.json()).access_token;
  };

  const accessToken = await completeLogin(oldEmail, await startLogin(oldEmail), '111111');
  const original = await findProfile(accessToken);
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run('Original profile', original.id);
  const otherSession = await completeLogin(oldEmail, await startLogin(oldEmail), '111111');
  const taken = await completeLogin(takenEmail, await startLogin(takenEmail), '222222');
  const oldLoginAttempt = await startLogin(oldEmail);

  const path = 'users/me/email-change';
  const start = (token = accessToken) => post(`${path}/send`, { side: 'current' }, token);
  const submitNew = (email, token = accessToken) => post(`${path}/send`, { side: 'new', email }, token);
  const confirmCurrent = (code, token = accessToken) => post(`${path}/confirm`, { side: 'current', code }, token);
  const confirmNew = (code, token = accessToken) => post(`${path}/confirm`, { side: 'new', code }, token);
  const resend = (side, token = accessToken) => post(`${path}/send`, { side }, token);
  const statusResponse = (token = accessToken) => app.request(`${WEB_ORIGIN}/api/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  }, env);
  const status = async (token = accessToken) => {
    const response = await statusResponse(token);
    assert.equal(response.status, 200);
    return (await response.json()).change;
  };
  const cancel = (token = accessToken) => app.request(`${WEB_ORIGIN}/api/${path}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
  }, env);
  assert.equal((await start(null)).status, 401);
  assert.equal(await status(), null);
  const webStart = (origin) => app.request(`${WEB_ORIGIN}/api/${path}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `__Host-twease_access_token=${accessToken}` },
    body: JSON.stringify({ side: 'current' }),
  }, env);
  assert.equal((await webStart('https://unrelated.example')).status, 403);
  const beforeWebStart = attempts.size;
  assert.equal((await webStart(WEB_ORIGIN)).status, 204);
  assert.equal(attempts.size, beforeWebStart + 1);
  assert.deepEqual([...attempts.values()].slice(-1).map(({ email, platform }) => [email, platform]), [[oldEmail, 'web']]);
  assert.deepEqual(await status(), { current: { email: oldEmail, status: 'sent' }, new: null });
  assert.equal((await submitNew(newEmail)).status, 409);
  assert.equal((await resend('new')).status, 409);
  const prematureConfirmation = await confirmNew('222222');
  assert.equal(prematureConfirmation.status, 409);
  assert.deepEqual(await prematureConfirmation.json(), { error: 'Verify the current address first' });
  assert.equal((await confirmCurrent('111111', otherSession)).status, 410);
  assert.equal((await cancel(otherSession)).status, 204);

  const sessionId = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url')).sid;
  const readAttempt = db.prepare('SELECT * FROM email_changes WHERE session_id = ?');
  const started = readAttempt.get(sessionId);
  assert.equal(started.new_email, null);
  nextCode = '111112';
  assert.equal((await resend('current')).status, 204);
  const currentResent = readAttempt.get(sessionId);
  assert.equal(currentResent.id, started.id);
  assert.equal(currentResent.expires_at, started.expires_at);
  assert.notEqual(currentResent.current_attempt_id, started.current_attempt_id);
  const beforeCurrentConfirmation = attempts.size;
  assert.equal((await confirmCurrent('111112')).status, 204);
  assert.equal(attempts.size, beforeCurrentConfirmation - 1);
  assert.deepEqual(await status(), { current: { email: oldEmail, status: 'verified' }, new: null });
  assert.equal((await resend('current')).status, 409);
  assert.equal((await resend('new')).status, 400);
  assert.equal((await confirmNew('222222')).status, 409);
  assert.equal((await submitNew(newEmail, otherSession)).status, 410);
  assert.equal((await submitNew(oldEmail)).status, 400);
  const beforeTaken = attempts.size;
  assert.equal((await submitNew(takenEmail.toUpperCase())).status, 409);
  assert.equal(attempts.size, beforeTaken);
  assert.equal((await findProfile(taken)).email, takenEmail);

  assert.equal((await submitNew(newEmail.toUpperCase())).status, 204);
  assert.equal((await submitNew('different@example.com')).status, 409);
  assert.equal((await status()).new.email, newEmail);
  const beforeNewResend = readAttempt.get(sessionId);
  failNewDelivery = true;
  assert.equal((await resend('new')).status, 429);
  assert.deepEqual(
    { ...readAttempt.get(sessionId) },
    { ...beforeNewResend, version: beforeNewResend.version + 1 },
  );
  failNewDelivery = false;
  nextCode = '222223';
  assert.equal((await resend('new')).status, 204);
  const newResent = readAttempt.get(sessionId);
  assert.equal(newResent.id, started.id);
  assert.equal(newResent.current_verified_at, beforeNewResend.current_verified_at);
  assert.notEqual(newResent.new_attempt_id, beforeNewResend.new_attempt_id);

  const confirming = Promise.withResolvers();
  const finishConfirmation = Promise.withResolvers();
  pauseOtpConfirmation = () => {
    confirming.resolve();
    return finishConfirmation.promise;
  };
  const confirmation = confirmNew('222223');
  await confirming.promise;
  assert.equal(readAttempt.get(sessionId).version, newResent.version + 1);
  assert.equal((await resend('new')).status, 204);
  const replacementCode = readAttempt.get(sessionId);
  finishConfirmation.resolve();
  assert.equal((await confirmation).status, 410);
  assert.deepEqual(readAttempt.get(sessionId), replacementCode);
  assert.equal((await cancel()).status, 204);
  assert.equal((await start()).status, 204);
  pauseOtpConfirmation = undefined;
  assert.deepEqual(await status(), { current: { email: oldEmail, status: 'sent' }, new: null });
  assert.equal((await findProfile(accessToken)).email, oldEmail);

  assert.equal((await confirmCurrent('111111')).status, 204);
  failNewDelivery = true;
  assert.equal((await submitNew(newEmail)).status, 429);
  assert.equal(await status(), null);
  failNewDelivery = false;
  assert.equal((await start()).status, 204);
  assert.equal((await confirmCurrent('111111')).status, 204);
  cancelBeforeNewCodeSave = true;
  assert.equal((await submitNew(newEmail)).status, 410);
  assert.equal(await status(), null);

  const otherSessionId = JSON.parse(Buffer.from(otherSession.split('.')[1], 'base64url')).sid;
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(1, otherSessionId);
  assert.equal((await start(otherSession)).status, 204);
  assert.deepEqual(await status(otherSession), { current: { email: oldEmail, status: 'sent' }, new: null });
  assert.equal((await cancel(otherSession)).status, 204);
  assert.equal(await status(otherSession), null);

  const laterClaimedEmail = 'claimed-later@example.com';
  assert.equal((await start()).status, 204);
  assert.equal((await confirmCurrent('111111')).status, 204);
  assert.equal((await submitNew(laterClaimedEmail)).status, 204);
  const laterAccount = await completeLogin(laterClaimedEmail, await startLogin(laterClaimedEmail), '222222');
  assert.equal((await confirmNew('222222')).status, 409);
  assert.equal((await findProfile(laterAccount)).email, laterClaimedEmail);
  assert.equal((await findProfile(accessToken)).email, oldEmail);
  assert.equal(readAttempt.get(sessionId), undefined);

  assert.equal((await start()).status, 204);
  assert.equal((await start(otherSession)).status, 204);
  db.exec('UPDATE email_changes SET expires_at = 0');
  assert.equal((await confirmNew('222222')).status, 410);
  assert.equal(readAttempt.get(sessionId), undefined);
  assert.equal(readAttempt.get(otherSessionId).expires_at, 0);
  assert.deepEqual(await (await statusResponse(otherSession)).json(), { change: null });
  assert.equal(readAttempt.get(otherSessionId), undefined);

  assert.equal((await start()).status, 204);
  assert.equal((await confirmCurrent(undefined)).status, 400);
  assert.equal((await confirmNew(undefined)).status, 400);
  assert.equal((await confirmCurrent('999999')).status, 422);
  assert.equal(readAttempt.get(sessionId), undefined);
  assert.equal((await start()).status, 204);
  assert.equal((await confirmCurrent('111111')).status, 204);
  assert.equal((await submitNew(newEmail)).status, 204);
  assert.equal((await confirmNew('999999')).status, 422);
  assert.equal(readAttempt.get(sessionId), undefined);
  assert.equal((await start()).status, 204);
  assert.equal((await confirmCurrent('111111')).status, 204);
  assert.equal((await submitNew(newEmail)).status, 204);
  assert.equal((await confirmNew('222222')).status, 204);
  assert.equal(await status(), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM email_changes').get().count, 0);

  const changed = await findProfile(accessToken);
  assert.equal(changed.id, original.id);
  assert.equal(changed.name, 'Original profile');
  assert.equal(changed.email, newEmail);

  const currentLogin = await completeLogin(newEmail, await startLogin(newEmail), '222222');
  assert.equal((await findProfile(currentLogin)).id, original.id);
  const previousLogin = await completeLogin(oldEmail, oldLoginAttempt, '111111');
  assert.notEqual((await findProfile(previousLogin)).id, original.id);

  const firstDestination = 'first-device@example.com';
  const secondDestination = 'second-device@example.com';
  assert.equal((await start()).status, 204);
  assert.equal((await start(otherSession)).status, 204);
  assert.equal((await confirmCurrent('222222')).status, 204);
  assert.equal((await confirmCurrent('222222', otherSession)).status, 204);
  assert.equal((await submitNew(firstDestination)).status, 204);
  assert.equal((await submitNew(secondDestination, otherSession)).status, 204);
  const firstDeviceVerifying = Promise.withResolvers();
  const resumeFirstDevice = Promise.withResolvers();
  pauseOtpConfirmation = (email) => {
    if (email === firstDestination) {
      firstDeviceVerifying.resolve();
      return resumeFirstDevice.promise;
    }
  };
  const firstDevice = confirmNew('222222');
  await firstDeviceVerifying.promise;
  assert.equal((await statusResponse()).status, 200);
  assert.equal((await confirmNew('222222', otherSession)).status, 204);
  resumeFirstDevice.resolve();
  assert.equal((await firstDevice).status, 410);
  assert.equal((await findProfile(accessToken)).email, secondDestination);
  assert.equal(readAttempt.get(sessionId), undefined);
  assert.deepEqual(await (await statusResponse()).json(), { change: null });

  const firstDelivery = Promise.withResolvers();
  const secondDelivery = Promise.withResolvers();
  const resumeFirstDelivery = Promise.withResolvers();
  const resumeSecondDelivery = Promise.withResolvers();
  pauseOtpDelivery = (id) => {
    firstDelivery.resolve(id);
    pauseOtpDelivery = (replacementId) => {
      secondDelivery.resolve(replacementId);
      return resumeSecondDelivery.promise;
    };
    return resumeFirstDelivery.promise;
  };
  const firstSend = start();
  await firstDelivery.promise;
  const firstVersion = readAttempt.get(sessionId);
  assert.equal(firstVersion.version, 2);
  assert.equal(firstVersion.current_attempt_id, null);
  const replacementSend = start();
  const replacementAttempt = await secondDelivery.promise;
  const replacementVersion = readAttempt.get(sessionId).version;
  assert.equal(replacementVersion, firstVersion.version + 1);
  resumeFirstDelivery.resolve();
  assert.equal((await firstSend).status, 410);
  assert.equal(readAttempt.get(sessionId).version, replacementVersion);
  resumeSecondDelivery.resolve();
  assert.equal((await replacementSend).status, 204);
  assert.equal(readAttempt.get(sessionId).current_attempt_id, replacementAttempt);
  assert.equal(readAttempt.get(sessionId).version, replacementVersion + 1);

  pauseOtpDelivery = undefined;
  assert.equal((await start(otherSession)).status, 204);
  assert.equal((await confirmCurrent('222222', otherSession)).status, 204);
  const finalDestination = 'updated-during-resend@example.com';
  assert.equal((await submitNew(finalDestination, otherSession)).status, 204);

  const resendStarted = Promise.withResolvers();
  const resumeResend = Promise.withResolvers();
  pauseOtpDelivery = () => {
    resendStarted.resolve();
    return resumeResend.promise;
  };
  const staleResend = resend('current');
  await resendStarted.promise;
  assert.equal((await confirmNew('222222', otherSession)).status, 204);
  resumeResend.resolve();
  assert.equal((await staleResend).status, 410);
  assert.equal(readAttempt.get(sessionId), undefined);
  assert.equal((await findProfile(accessToken)).email, finalDestination);

  pauseOtpDelivery = undefined;
  assert.equal((await start()).status, 204);
  const staleChangeId = readAttempt.get(sessionId).id;
  assert.equal((await start(otherSession)).status, 204);
  assert.equal((await confirmCurrent('222222', otherSession)).status, 204);
  const resendDestination = 'updated-before-resend@example.com';
  assert.equal((await submitNew(resendDestination, otherSession)).status, 204);
  assert.equal((await confirmNew('222222', otherSession)).status, 204);
  assert.equal((await resend('current')).status, 204);
  const freshChange = readAttempt.get(sessionId);
  assert.notEqual(freshChange.id, staleChangeId);
  assert.equal(attempts.get(freshChange.current_attempt_id).email, resendDestination);

  assert.equal((await resend('current')).status, 204);
  assert.equal(readAttempt.get(sessionId).expires_at, freshChange.expires_at);

  const setExpiry = db.prepare('UPDATE email_changes SET expires_at = ? WHERE session_id = ?');
  const beforeResend = Math.floor(Date.now() / 1000);
  setExpiry.run(beforeResend + 30, sessionId);
  assert.equal((await resend('current')).status, 204);
  assert.ok(readAttempt.get(sessionId).expires_at >= beforeResend + 10 * 60);
  assert.ok(readAttempt.get(sessionId).expires_at <= Math.floor(Date.now() / 1000) + 10 * 60);

  setExpiry.run(0, sessionId);
  assert.equal((await resend('current')).status, 204);
  assert.notEqual(readAttempt.get(sessionId).id, freshChange.id);

  pauseOtpDelivery = () => { setExpiry.run(0, sessionId); };
  assert.equal((await resend('current')).status, 410);
  assert.equal(readAttempt.get(sessionId), undefined);
});

test('invalid provider token claims cannot create a local account', async () => {
  for (const claims of [
    { iss: undefined }, { iss: 'another-issuer' }, { aud: undefined },
    { aud: 'another-app' }, { sub: undefined }, { exp: undefined },
    { email_verified: undefined }, { email_verified: false },
    { exp: Math.floor(Date.now() / 1000) - 60 },
  ]) {
    const { env, DB, tokens } = await createEnv();
    env.AUTH_SERVICE.confirmMagicLink = async () => Response.json(await tokens(claims));
    const response = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ code_verifier: 'v'.repeat(43) }),
    }, env);

    assert.equal(response.status, 502);
    assert.equal(DB.users.size, 0);
  }
});

test('magic link confirmation accepts RFC 7636 verifier bounds', async () => {
  const forwarded = [];
  const env = { AUTH_SERVICE: { async confirmMagicLink(_hash, _app, verifier) { forwarded.push(verifier); return new Response(null, { status: 401 }); } } };
  const cases = [['a'.repeat(42), 400], ['a'.repeat(43), 401], ['a'.repeat(124) + '-._~', 401], ['a'.repeat(129), 400], ['a'.repeat(42) + '+', 400]];

  for (const [verifier, status] of cases) {
    const response = await app.request('https://twease.example/api/auth/magic-link-confirm/link-hash', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ code_verifier: verifier }),
    }, env);
    assert.equal(response.status, status);
  }
  assert.deepEqual(forwarded, [cases[1][0], cases[2][0]]);
});

test('magic link request accepts RFC 7636 challenge bounds', async () => {
  const forwarded = [];
  const env = { AUTH_SERVICE: { async initMagicLink(_email, _app, challenge, options) { forwarded.push({ challenge, options }); return new Response(null, { status: 204 }); } } };
  const cases = [['a'.repeat(42), 400], ['a'.repeat(43), 200], ['a'.repeat(124) + '-._~', 200], ['a'.repeat(129), 400], ['a'.repeat(42) + '+', 400]];

  for (const [challenge, status] of cases) {
    const response = await app.request('https://twease.example/api/auth/magic-link', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ email: 'person@example.com', code_challenge: challenge }),
    }, env);
    assert.equal(response.status, status);
  }
  assert.deepEqual(forwarded, [
    { challenge: cases[1][0], options: { platform: 'mobile' } },
    { challenge: cases[2][0], options: { platform: 'mobile' } },
  ]);
});

test('auth runs before parsing and route validators share one error shape', async () => {
  const { env, tokens } = await createEnv();
  env.AUTH_SERVICE.confirmMagicLink = async () => Response.json(await tokens());

  const unlistedRoute = await app.request(
    'https://twease.example/api/not-listed',
    {},
    env,
  );
  assert.equal(unlistedRoute.status, 401);

  const unlistedMethod = await app.request(
    'https://twease.example/api/auth/magic-link',
    {},
    env,
  );
  assert.equal(unlistedMethod.status, 401);

  const unauthenticatedMalformedRequest = await app.request(
    'https://twease.example/api/users/discovery',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    },
    env,
  );
  assert.equal(unauthenticatedMalformedRequest.status, 401);

  const invalidPublicRequest = await app.request(
    'https://twease.example/api/auth/magic-link',
    {
      method: 'POST',
      headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', code_challenge: 'short' }),
    },
    env,
  );
  await assertValidationFailure(invalidPublicRequest);

  const login = await app.request(
    'https://twease.example/api/auth/magic-link-confirm/link-hash',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'native' },
      body: JSON.stringify({ code_verifier: 'v'.repeat(43) }),
    },
    env,
  );
  const { access_token: accessToken } = await login.json();
  const authorization = { Authorization: `Bearer ${accessToken}` };

  const invalidProtectedBody = await app.request(
    'https://twease.example/api/users/discovery',
    {
      method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 0, excludeIds: [] }),
    },
    env,
  );
  await assertValidationFailure(invalidProtectedBody);
});
