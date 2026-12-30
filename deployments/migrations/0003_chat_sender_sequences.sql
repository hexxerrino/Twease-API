-- Message sequences are installed on an empty chat schema.
CREATE TABLE chat_migration_guard (messages_present INTEGER CHECK (messages_present = 0));

INSERT INTO chat_migration_guard VALUES ((SELECT EXISTS (SELECT 1 FROM messages)));

DROP TABLE chat_migration_guard;

DROP TRIGGER create_conversation_after_match;

DROP TABLE messages;

DROP TABLE conversations;

ALTER TABLE matches ADD COLUMN user_a_sent_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN user_b_sent_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN user_a_read_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN user_b_read_sequence INTEGER NOT NULL DEFAULT 0;

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL,
  sender_sequence INTEGER NOT NULL CHECK (sender_sequence > 0),
  deleted_at INTEGER,
  UNIQUE (match_id, sender_id, client_id)
);

CREATE INDEX messages_match_history_idx ON messages(match_id, id DESC);

CREATE UNIQUE INDEX messages_sender_sequence_idx ON messages(match_id, sender_id, sender_sequence);

CREATE TRIGGER advance_chat_sender_sequence AFTER INSERT ON messages
BEGIN
  UPDATE matches SET
    user_a_sent_sequence = user_a_sent_sequence + (user_a_id = NEW.sender_id),
    user_b_sent_sequence = user_b_sent_sequence + (user_b_id = NEW.sender_id)
  WHERE id = NEW.match_id
    AND NEW.sender_id IN (user_a_id, user_b_id)
    AND NEW.sender_sequence = 1 + CASE
      WHEN user_a_id = NEW.sender_id THEN user_a_sent_sequence ELSE user_b_sent_sequence END;

  SELECT RAISE(ABORT, 'Invalid chat sender sequence') WHERE changes() != 1;
END;
