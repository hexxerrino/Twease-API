# Local Twease D1 schema

Snapshot generated on 2026-11-18 from the active local D1 SQLite database under
`.wrangler/state/v3/d1`.

## Tables

### Application tables

| Table | Purpose |
| --- | --- |
| `users` | Twease user accounts and dating-profile data |
| `oauth_connections` | External identity-provider connections and encrypted provider tokens |
| `sessions` | Twease refresh-token sessions |
| `magic_link_flows` | Single-use web login-CSRF flows |
| `profile_swipes` | Left/right discovery decisions and their stable match result |
| `discovery_preferences` | Per-user discovery age, gender, and relationship-goal filters |

### Infrastructure tables

| Table | Owner |
| --- | --- |
| `d1_migrations` | Wrangler D1 migration tracking |
| `_cf_METADATA` | Cloudflare local D1 metadata |
| `sqlite_sequence` | SQLite autoincrement tracking |

## `users`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `id` | `TEXT` | Yes | — | Primary key |
| `email` | `TEXT COLLATE NOCASE` | No | — | Unique |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |
| `updated_at` | `INTEGER` | Yes | — | Unix timestamp |
| `name` | `TEXT` | No | — | — |
| `bio` | `TEXT` | No | — | — |
| `gender` | `TEXT` | No | — | — |
| `birthdate` | `TEXT` | No | — | — |
| `profile_image_url` | `TEXT` | No | — | — |
| `profile_completed` | `INTEGER` | Yes | `0` | Boolean-like value |
| `profile_skipped` | `INTEGER` | Yes | `0` | Boolean-like value |
| `location` | `TEXT` | No | — | — |
| `occupation` | `TEXT` | No | — | — |
| `education` | `TEXT` | No | — | — |
| `relationship_goal` | `TEXT` | No | — | — |
| `height_cm` | `INTEGER` | No | — | — |
| `interests_json` | `TEXT` | Yes | `'[]'` | JSON-encoded array |

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  name TEXT,
  bio TEXT,
  gender TEXT,
  birthdate TEXT,
  profile_image_url TEXT,
  profile_completed INTEGER NOT NULL DEFAULT 0,
  profile_skipped INTEGER NOT NULL DEFAULT 0,
  location TEXT,
  occupation TEXT,
  education TEXT,
  relationship_goal TEXT,
  height_cm INTEGER,
  interests_json TEXT NOT NULL DEFAULT '[]'
);
```

SQLite also created unique automatic indexes for the primary key and `email`.

## `oauth_connections`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `id` | `TEXT` | Yes | — | Primary key |
| `user_id` | `TEXT` | Yes | — | References `users.id`, cascade delete |
| `provider` | `TEXT` | Yes | — | Unique together with `provider_user_id` |
| `provider_user_id` | `TEXT` | Yes | — | Unique together with `provider` |
| `provider_email` | `TEXT` | No | — | — |
| `encrypted_tokens` | `TEXT` | Yes | — | Encrypted provider token bundle |
| `id_token_expires_at` | `INTEGER` | Yes | — | Unix timestamp |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |
| `updated_at` | `INTEGER` | Yes | — | Unix timestamp |

```sql
CREATE TABLE oauth_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  provider_email TEXT,
  encrypted_tokens TEXT NOT NULL,
  id_token_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (provider, provider_user_id)
);

CREATE INDEX oauth_connections_user_id_idx
ON oauth_connections(user_id);
```

## `sessions`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `id` | `TEXT` | Yes | — | Primary key |
| `user_id` | `TEXT` | Yes | — | References `users.id`, cascade delete |
| `refresh_token_hash` | `TEXT` | Yes | — | Unique |
| `expires_at` | `INTEGER` | Yes | — | Unix timestamp |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |
| `updated_at` | `INTEGER` | Yes | — | Unix timestamp |
| `revoked_at` | `INTEGER` | No | — | Unix timestamp |

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);
```

## `magic_link_flows`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `id_hash` | `TEXT` | Yes | — | Primary key |
| `expires_at` | `INTEGER` | Yes | — | Unix timestamp |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |

```sql
CREATE TABLE magic_link_flows (
  id_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX magic_link_flows_expires_at_idx
ON magic_link_flows(expires_at);
```

## `profile_swipes`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `user_id` | `TEXT` | Yes | — | Composite primary key; references `users.id`, cascade delete |
| `profile_id` | `TEXT` | Yes | — | Composite primary key; references `users.id`, cascade delete |
| `direction` | `TEXT` | Yes | — | Must be `left` or `right` |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |
| `matched` | `INTEGER` | Yes | `0` | Must be `0` or `1` |

```sql
CREATE TABLE profile_swipes (
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('left', 'right')),
  created_at INTEGER NOT NULL,
  matched INTEGER NOT NULL DEFAULT 0 CHECK (matched IN (0, 1)),
  PRIMARY KEY (user_id, profile_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (profile_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX profile_swipes_profile_id_idx
ON profile_swipes(profile_id);

CREATE INDEX profile_swipes_user_created_at_idx
ON profile_swipes(user_id, created_at);
```

## `discovery_preferences`

| Column | Type | Required | Default | Constraint |
| --- | --- | --- | --- | --- |
| `user_id` | `TEXT` | Yes | — | Primary key; references `users.id`, cascade delete |
| `min_age` | `INTEGER` | Yes | `18` | Between 18 and 100; no greater than `max_age` |
| `max_age` | `INTEGER` | Yes | `100` | Between 18 and 100 |
| `preferred_genders_json` | `TEXT` | Yes | `'[]'` | Valid JSON array; empty means any gender |
| `preferred_relationship_goals_json` | `TEXT` | Yes | `'[]'` | Valid JSON array; empty means any goal |
| `created_at` | `INTEGER` | Yes | — | Unix timestamp |
| `updated_at` | `INTEGER` | Yes | — | Unix timestamp |

```sql
CREATE TABLE discovery_preferences (
  user_id TEXT PRIMARY KEY,
  min_age INTEGER NOT NULL DEFAULT 18,
  max_age INTEGER NOT NULL DEFAULT 100,
  preferred_genders_json TEXT NOT NULL DEFAULT '[]',
  preferred_relationship_goals_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CHECK (min_age BETWEEN 18 AND 100),
  CHECK (max_age BETWEEN 18 AND 100),
  CHECK (min_age <= max_age),
  CHECK (json_valid(preferred_genders_json)),
  CHECK (json_type(preferred_genders_json) = 'array'),
  CHECK (json_valid(preferred_relationship_goals_json)),
  CHECK (json_type(preferred_relationship_goals_json) = 'array')
);
```

## Infrastructure schemas

```sql
CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE _cf_METADATA (
  key INTEGER PRIMARY KEY,
  value BLOB
);

CREATE TABLE sqlite_sequence (
  name,
  seq
);
```

## Applied migrations

| ID | Migration | Applied locally |
| ---: | --- | --- |
| 1 | `0001_sessions.sql` | 2026-09-19 12:16:09 |
| 2 | `0002_access_token_expiry.sql` | 2026-09-22 12:56:41 |
| 3 | `0003_local_identity.sql` | 2026-09-23 14:28:50 |
| 4 | `0004_opaque_provider_access_tokens.sql` | 2026-09-24 14:17:13 |
| 5 | `0005_magic_link_login_csrf.sql` | 2026-09-26 15:44:44 |
| 6 | `0006_separate_login_csrf_from_pkce.sql` | 2026-09-26 16:01:55 |
| 7 | `0007_user_profile.sql` | 2026-09-26 23:48:47 |
| 8 | `0008_dating_profile.sql` | 2026-10-04 23:37:48 |
| 9 | `0009_profile_swipes.sql` | 2026-10-07 12:08:37 |
| 10 | `0010_daily_swipe_limit.sql` | 2026-10-09 22:27:32 |
| 11 | `0011_swipe_match_result.sql` | 2026-10-09 22:29:10 |
| 12 | `0012_remove_swiped_at.sql` | 2026-11-16 14:47:09 |
| 13 | `0013_discovery_preferences.sql` | 2026-11-18 14:58:22 |
| 14 | `0014_move_interested_in_to_preferences.sql` | 2026-11-18 15:04:36 |
