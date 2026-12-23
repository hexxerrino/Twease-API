# Twease · API

Twease runs on Cloudflare Workers with Hono and TypeScript. D1 owns durable state for accounts, sessions, discovery, and conversations. Per-user Durable Objects handle live inbox delivery, and Firebase Cloud Messaging provides Android push notifications.

## Authentication and sessions

Email codes and magic links go through a separate auth service and bind confirmation to the original PKCE challenge. On web, an expiring record ties confirmation to the browser's cookie and the specific email-code attempt or magic link. Google sign-in uses an authorization-code exchange with PKCE and checks the ID token's nonce. The API tracks hashes of claimed Google codes to prevent a second exchange.

The [session layer](src/session.ts) validates provider token signatures, issuer, audience, expiry, and verified email before linking an identity to a local account. Automatic Google linking by email is limited to addresses Google is authoritative for. Provider tokens are encrypted with AES-GCM before storage.

```mermaid
flowchart TD
    A["Email auth or Google sign-in"] --> B["Verify the provider identity"]
    B --> C["Link the local account and create a D1 session"]
    C --> D["Issue a short-lived access JWT and a refresh token"]
    D --> E["Authenticate API requests with the access JWT"]
    D --> F["Rotate the stored refresh-token hash when refreshing"]
```

The access JWT is signed with RS256 and lasts 15 minutes. HTTP requests verify it without looking up a session row, which keeps D1 off the path for token verification. A separate refresh token is stored as a SHA-256 hash in D1. Rotation changes the hash only if it still matches the token presented, so only one concurrent refresh can succeed for that token. Refresh extends the rolling 30-day session. Signing out revokes the refresh session. Previously issued access JWTs can still be accepted until they expire.

Web sessions use secure, HTTP-only, host-scoped cookies in production. Native clients use bearer tokens. Requests that mix session cookies and a bearer credential are rejected. The Worker checks origins for browser writes and cookie-authenticated WebSocket upgrades. Changing the sign-in email requires verification of both addresses within the initiating session, with version checks to prevent stale requests from overwriting newer state.

## Discovery, matches, and messages

[Discovery](src/discovery.ts) filters and limits results in D1 using stored preferences, existing swipes, and the client's exclusions. Responses include age in years and omit email and exact birth date. Each swipe is unique per viewer and profile. The write checks the daily right-swipe limit and looks up a reciprocal like. When there is one, a database trigger creates the match as part of the swipe write. The match holds the participants and their chat state.

[Chat queries](src/data-layer/conversations.ts) scope reads and writes to match participants. Message history uses an ID cursor, while unread counts use each peer's send sequence minus the reader's acknowledged sequence. A message marked deleted keeps its row and appears as a placeholder. A client-generated message ID makes retries safe for the same send.

## Real-time delivery

After a write succeeds, the Worker dispatches a small change event to the affected [user inboxes](src/realtime.ts). Each inbox checks socket token expiry before sending. The client gets the updated records through the regular API, where the same access checks apply. If an event qualifies for Android push, the Worker skips sessions already reached over WebSocket and sends a generic notification to the remaining eligible registrations.

[Development migrations](migrations/) include the deployed baseline and pending changes. [Deployment migrations](deployments/migrations/) record the changes that have shipped.

The chat sequence migration (`0003`) expects a fresh database and requires the client and API to use sequence-based read receipts together.
