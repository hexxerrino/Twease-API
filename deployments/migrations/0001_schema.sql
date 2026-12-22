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

CREATE INDEX oauth_connections_user_id_idx ON oauth_connections(user_id);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  fcm_token TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);
CREATE UNIQUE INDEX sessions_fcm_token_unique ON sessions(fcm_token) WHERE fcm_token IS NOT NULL;

CREATE TABLE magic_link_flows (
  id_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  link_digest TEXT
);

CREATE INDEX magic_link_flows_expires_at_idx ON magic_link_flows(expires_at);

CREATE TABLE profile_swipes (
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('left', 'right')),
  created_at INTEGER NOT NULL,
  matched INTEGER NOT NULL DEFAULT 0 CHECK (matched IN (0, 1)),
  seen_at INTEGER,
  PRIMARY KEY (user_id, profile_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (profile_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX profile_swipes_profile_id_idx ON profile_swipes(profile_id);
CREATE INDEX profile_swipes_user_created_at_idx ON profile_swipes(user_id, created_at);
CREATE INDEX profile_swipes_received_likes_idx
ON profile_swipes(profile_id, created_at DESC, user_id)
WHERE direction = 'right';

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

CREATE TABLE matches (
  id TEXT PRIMARY KEY NOT NULL,
  user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  user_a_seen_at INTEGER,
  user_b_seen_at INTEGER,
  CHECK (user_a_id < user_b_id),
  UNIQUE (user_a_id, user_b_id)
);

CREATE INDEX matches_user_b_idx ON matches(user_b_id, created_at DESC);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  user_a_read_through INTEGER NOT NULL DEFAULT 0,
  user_b_read_through INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL,
  UNIQUE (conversation_id, sender_id, client_id)
);

CREATE INDEX messages_conversation_history_idx ON messages(conversation_id, id DESC);

CREATE TRIGGER create_conversation_after_match
AFTER INSERT ON matches
BEGIN
  INSERT INTO conversations (id, created_at) VALUES (NEW.id, NEW.created_at);
END;

CREATE TRIGGER create_match_after_swipe
AFTER INSERT ON profile_swipes
WHEN NEW.direction = 'right' AND NEW.matched = 1
BEGIN
  INSERT INTO matches (id, user_a_id, user_b_id, created_at)
  VALUES (lower(hex(randomblob(16))), min(NEW.user_id, NEW.profile_id),
    max(NEW.user_id, NEW.profile_id), NEW.created_at)
  ON CONFLICT(user_a_id, user_b_id) DO NOTHING;
END;
