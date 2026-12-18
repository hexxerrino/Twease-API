# Twease API

The Expo client starts magic-link authentication with a PKCE challenge. The
`AUTH_SERVICE` Worker is treated as an OAuth identity provider. Twease links the
provider identity to a local user, stores encrypted provider credentials in D1,
and issues its own access JWT and rotating refresh token. Web clients receive
`HttpOnly` cookies, while native clients receive tokens in response bodies and
store them with Expo SecureStore.

Use Node.js 22.13 or newer for Wrangler and Expo 57.

## D1 setup

The single D1 database for the app is named `twease`. The development binding
uses `migrations/`, which includes the deployed baseline and pending changes.
The production binding uses `deployments/migrations/`, which tracks the deployed
schema and currently contains only `0001_schema.sql`. Use a fresh local database
for the consolidated migration history. Local databases created from the old
incremental history need their migration records reconciled before using the
new files with their existing data.

```sh
wrangler d1 create twease
```

Put the UUID returned by Wrangler in both `env.dev.d1_databases[0].database_id`
and `env.production.d1_databases[0].database_id` in `wrangler.jsonc`. Both
environments intentionally refer to the same remote D1 database. Local
development uses a separate local copy of that database.

```sh
wrangler d1 migrations apply DB --env dev --local
wrangler d1 migrations apply DB --env production --remote
```

Configure these secrets locally and in production:

- `AUTH_JWT_PUBLIC_KEY`: verifies tokens issued by the auth provider.
- `TWEASE_JWT_PRIVATE_KEY`: signs Twease access tokens.
- `TWEASE_JWT_PUBLIC_KEY`: verifies Twease access tokens and is shared with
  trusted Twease services that accept them.
- `OAUTH_TOKEN_ENCRYPTION_KEY`: a base64url-encoded 32-byte AES key used to
  encrypt provider credentials in D1.

The service binding `AUTH_SERVICE` must point to the auth Worker.

Run `npm run test:auth` for the HTTP flow test, and
`wrangler deploy --dry-run --env dev` to check the Worker bundle.

## Current session behavior

The client sends `X-Client-Type: web` or `X-Client-Type: native` when starting
and completing login. The API forwards this to the auth service as the magic
link platform (`web` or `mobile`), allowing the service to select its configured
platform URL. A web magic-link request creates a 15-minute HttpOnly login CSRF
cookie. D1 stores the hashed cookie identifier, a digest of the specific link,
and timing information. Confirmation atomically consumes the record only when
both the cookie and the link match, then the auth provider independently checks
PKCE. Native clients use PKCE and skip the login CSRF cookie.

The internal `AUTH_SERVICE.initMagicLink` success response for web must include
`{ "link_digest": "..." }`. The digest is SHA-256 over the UTF-8 bytes of the
emailed `hash` parameter, encoded as unpadded base64url. Deploy the auth service
response change and apply the D1 migration before releasing the updated Twease
Worker. Web links issued before this rollout need to be requested again.

Email codes are bound to the login screen that requested them. Both clients
send an S256 challenge on initiation and the verifier and attempt ID on
confirmation. The auth service enforces the attempt ID, PKCE, and the original
platform. On web the Twease API also requires a matching HttpOnly cookie.
An incorrect code can be retried from that screen until the provider attempt
expires or reaches its attempt limit. Releasing this change requires the OTP
migrations in both Workers and coordinated rollout of the client and APIs.

Protected API routes accept the 15-minute Twease access JWT from its cookie or
from `Authorization: Bearer <access-token>`. `POST /api/auth/refresh` accepts
the rotating refresh token through the matching transport and returns a new
access and refresh token through cookies for web or a JSON response body for
native. Login follows the same response contract and does not return user data.
Refresh sessions have a rolling 30-day lifetime. A request containing both
cookie and header credentials is rejected. `POST /api/auth/logout` revokes the
local refresh session.

Selecting “Sign out of all other devices” at login revokes the verified user’s
older refresh sessions in the same D1 transaction that creates the new session.
Previously issued access tokens can still be used until their 15-minute expiry.
Apply the Google attempt preference migration before deploying the Worker
(`0022_google_attempt_sign_out_others.sql` locally and
`0006_google_attempt_sign_out_others.sql` in production).

### Google sign-in

Set `GOOGLE_AUTH_CLIENT_ID` and `GOOGLE_AUTH_SECRET` on the API. Android builds
also need the same client ID in `EXPO_PUBLIC_GOOGLE_AUTH_CLIENT_ID`. Register
these exact callback URLs on that Google Web application OAuth client:

- `http://localhost:8789/api/auth/gauth-callback` for local web testing with Wrangler on port 8789.
- `https://twease.app/api/auth/gauth-callback` for deployed web.
- `https://twease.app/gauth-native-callback` for Android.

Web sign-in starts at `POST /api/auth/google-start` and requires the
`google_web_attempts` and `google_code_claims` tables from
`migrations/0002_auth_flows.sql`. Android reports
a code it cannot accept through `POST /api/auth/google-reject`. The Worker
stores only a short-lived hash and skips the exchange for previously claimed
codes. Keep the Expo web app on
`http://localhost:8081` for local testing.

Before publishing the web build, fill in `sha256_cert_fingerprints` in
`client/public/.well-known/assetlinks.json` with the certificate fingerprints
for the Android builds you distribute. The EAS development build fingerprint is
available under its profile in `eas credentials -p android`. For Play builds,
use the Play app signing certificate fingerprint. Verify that Cloudflare serves
`https://twease.app/.well-known/assetlinks.json` directly over HTTPS. Rebuild the
Android app to include the verified intent filter.

`GET /api/users/me` returns the complete current user.
`PATCH /api/users/me` updates only the fields supplied in `data` and returns the
complete current user when `fields` is omitted. An optional `fields` array can
select a smaller response. Alongside the essential name, bio, gender, and
birthdate fields, profiles support `location`, `occupation`, `education`,
`relationshipGoal`, `heightCm`, and up to 10 `interests`:

```json
{
  "data": { "name": "Example", "profileCompleted": true },
  "fields": ["id", "name", "profileCompleted"]
}
```

`POST /api/users/discovery` accepts `limit` and `excludeIds`, and returns
completed profiles the authenticated user has not already swiped, filtered by
their discovery age, gender, and relationship-goal preferences. It returns
calculated age instead of exposing exact birthdate or email. Preferences are
read and replaced through `GET` and `PUT`
`/api/users/me/discovery-preferences`.

`POST /api/users/discovery/swipes` accepts exactly one swipe decision. Writes
are idempotent per authenticated user and profile.

Populate the local D1 database with 60 idempotent sample profiles by running:

```sh
npm run db:seed:local
```

Only provider ID tokens are verified as JWTs. The unverified issuer is decoded
and used only to find a matching entry in the server-side provider allowlist.
The selected public key then verifies the signature, the same issuer, the fixed
`twease` audience, expiry, subject, email, and `email_verified === true`.
Provider access tokens may be opaque and are encrypted at rest with the other
provider tokens.
