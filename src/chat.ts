import { getCurrentUnixTime } from "./helpers";

type Message = {
  id: number;
  senderId: string;
  clientId: string;
  text: string;
  createdAt: number;
};

type Conversation = {
  id: string;
  createdAt: number;
  peerId: string;
  peerName: string;
  readThrough: number;
  peerReadThrough: number;
};

type ConversationSummary = Conversation & {
  lastMessage: string | null;
  lastMessageId: number | null;
  lastMessageAt: number | null;
  unreadCount: number;
};

const conversationFields = `
  SELECT c.id, c.created_at AS createdAt, u.id AS peerId,
    COALESCE(u.name, 'Twease member') AS peerName,
    CASE WHEN m.user_a_id = me.id THEN c.user_a_read_through ELSE c.user_b_read_through END AS readThrough,
    CASE WHEN m.user_a_id = me.id THEN c.user_b_read_through ELSE c.user_a_read_through END AS peerReadThrough
  FROM conversations c
  JOIN matches m ON m.id = c.id
  JOIN (SELECT ? AS id) me ON me.id IN (m.user_a_id, m.user_b_id)
  JOIN users u ON u.id = CASE WHEN m.user_a_id = me.id THEN m.user_b_id ELSE m.user_a_id END
`;

const messageFields = "msg.id, msg.sender_id AS senderId, msg.client_id AS clientId, msg.text, msg.created_at AS createdAt";
const PAGE_SIZE = 30;

export async function fetchConversations(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `WITH mine AS (${conversationFields})
    SELECT mine.*, latest.text AS lastMessage, latest.id AS lastMessageId,
      latest.created_at AS lastMessageAt,
      (SELECT count(*) FROM messages
        WHERE conversation_id = mine.id AND sender_id = mine.peerId AND id > mine.readThrough
      ) AS unreadCount
    FROM mine LEFT JOIN messages latest ON latest.id = (
      SELECT id FROM messages WHERE conversation_id = mine.id ORDER BY id DESC LIMIT 1
    )
    ORDER BY COALESCE(latest.created_at, mine.createdAt) DESC, latest.id DESC, mine.id DESC`,
  ).bind(userId).all<ConversationSummary>();

  return results;
}

export async function fetchMessages(db: D1Database, userId: string, id: string, before?: number) {
  const [conversations, messages] = await db.batch<Conversation | Message>([
    db.prepare(`${conversationFields} WHERE c.id = ?`).bind(userId, id),
    db.prepare(
      `SELECT ${messageFields} FROM messages msg
      WHERE conversation_id = ? AND id < ?
        AND EXISTS (SELECT 1 FROM matches WHERE id = ? AND ? IN (user_a_id, user_b_id))
      ORDER BY id DESC LIMIT ?`,
    ).bind(id, before ?? Number.MAX_SAFE_INTEGER, id, userId, PAGE_SIZE + 1),
  ]);
  const conversation = conversations.results[0] as Conversation | undefined;
  if (!conversation) return null;

  const page = messages.results.slice(0, PAGE_SIZE) as Message[];

  return {
    conversation,
    messages: page,
    nextCursor: messages.results.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
  };
}

export async function saveMessage(
  db: D1Database,
  userId: string,
  id: string,
  input: { clientId: string; text: string },
) {
  const [insert, selected] = await db.batch<Message & { peerId: string }>([
    db.prepare(
      `INSERT INTO messages (conversation_id, sender_id, client_id, text, created_at)
      SELECT c.id, ?, ?, ?, ? FROM conversations c JOIN matches m ON m.id = c.id
      WHERE c.id = ? AND ? IN (m.user_a_id, m.user_b_id)
      ON CONFLICT(conversation_id, sender_id, client_id) DO NOTHING`,
    ).bind(userId, input.clientId, input.text, getCurrentUnixTime(), id, userId),
    db.prepare(
      `SELECT ${messageFields},
        CASE WHEN m.user_a_id = ? THEN m.user_b_id ELSE m.user_a_id END AS peerId
      FROM messages msg JOIN matches m ON m.id = msg.conversation_id
      WHERE msg.conversation_id = ? AND msg.sender_id = ? AND msg.client_id = ?
        AND ? IN (m.user_a_id, m.user_b_id)`,
    ).bind(userId, id, userId, input.clientId, userId),
  ]);
  const row = selected.results[0];
  if (!row) return null;
  const { peerId, ...message } = row;

  return { message, peerId, created: insert.meta.changes > 0 };
}

export async function markConversationRead(
  db: D1Database,
  userId: string,
  id: string,
  through: number,
) {
  const [updated, participant] = await db.batch<{ peerId: string }>([
    db.prepare(
      `UPDATE conversations SET
        user_a_read_through = CASE WHEN m.user_a_id = ? THEN max(user_a_read_through, ?) ELSE user_a_read_through END,
        user_b_read_through = CASE WHEN m.user_b_id = ? THEN max(user_b_read_through, ?) ELSE user_b_read_through END
      FROM matches m WHERE conversations.id = m.id AND m.id = ?
        AND ((m.user_a_id = ? AND user_a_read_through < ?) OR (m.user_b_id = ? AND user_b_read_through < ?))
        AND EXISTS (SELECT 1 FROM messages WHERE conversation_id = m.id AND id = ? AND sender_id != ?)`,
    ).bind(userId, through, userId, through, id, userId, through, userId, through, through, userId),
    db.prepare(
      `SELECT CASE WHEN m.user_a_id = ? THEN m.user_b_id ELSE m.user_a_id END AS peerId
      FROM matches m JOIN messages msg ON msg.conversation_id = m.id
      WHERE m.id = ? AND ? IN (m.user_a_id, m.user_b_id) AND msg.id = ? AND msg.sender_id != ?`,
    ).bind(userId, id, userId, through, userId),
  ]);
  const peer = participant.results[0];

  return peer ? { peerId: peer.peerId, changed: updated.meta.changes > 0 } : null;
}
