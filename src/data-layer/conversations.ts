import { getCurrentUnixTime } from "../helpers";

type Message = {
  id: number;
  senderId: string;
  clientId: string;
  text: string;
  createdAt: number;
};

type ConversationRow = {
  id: string;
  createdAt: number;
  user_a_id: string;
  user_b_id: string;
  user_a_read_through: number;
  user_b_read_through: number;
};

type Peer = { id: string; name: string | null };
type LatestMessage = Pick<Message, "id" | "text" | "createdAt"> & { conversationId: string };
type UnreadCount = { conversationId: string; count: number };

const conversationRows = `SELECT c.id, c.created_at AS createdAt, m.user_a_id, m.user_b_id,
  c.user_a_read_through, c.user_b_read_through
  FROM conversations c JOIN matches m ON m.id = c.id`;
const messageFields = "id, sender_id AS senderId, client_id AS clientId, text, created_at AS createdAt";
const PAGE_SIZE = 30;
const DEFAULT_PEER_NAME = "Twease member";

function conversationForUser(row: ConversationRow, userId: string) {
  const isUserA = row.user_a_id === userId;
  return {
    id: row.id,
    createdAt: row.createdAt,
    peerId: isUserA ? row.user_b_id : row.user_a_id,
    readThrough: isUserA ? row.user_a_read_through : row.user_b_read_through,
    peerReadThrough: isUserA ? row.user_b_read_through : row.user_a_read_through,
  };
}

export function createConversationManager(db: D1Database, userId: string) {
  return {
    async get(id: string) {
      const row = await db.prepare(
        `${conversationRows} WHERE c.id = ?1 AND (m.user_a_id = ?2 OR m.user_b_id = ?2)`,
      ).bind(id, userId).first<ConversationRow>();

      return row ? openConversation(db, userId, row) : null;
    },

    async list() {
      const { results } = await db.prepare(
        `${conversationRows} WHERE m.user_a_id = ?1 OR m.user_b_id = ?1`,
      ).bind(userId).all<ConversationRow>();
      const conversations = results.map((row) => conversationForUser(row, userId));
      if (conversations.length === 0) return [];

      const [peers, latest, unread] = await db.batch<Peer | LatestMessage | UnreadCount>([
        db.prepare("SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(conversations.map(({ peerId }) => peerId))),
        db.prepare(
          `SELECT msg.conversation_id AS conversationId, msg.id, msg.text, msg.created_at AS createdAt
           FROM json_each(?) AS threads JOIN messages msg ON msg.id = (
             SELECT id FROM messages WHERE conversation_id = threads.value ORDER BY id DESC LIMIT 1
           )`,
        ).bind(JSON.stringify(conversations.map(({ id }) => id))),
        db.prepare(
          `SELECT scope.value ->> 'id' AS conversationId,
            (SELECT count(*) FROM messages WHERE conversation_id = (scope.value ->> 'id')
              AND sender_id = (scope.value ->> 'peerId') AND id > (scope.value ->> 'readThrough')) AS count
           FROM json_each(?) AS scope`,
        ).bind(JSON.stringify(conversations.map(({ id, peerId, readThrough }) => ({ id, peerId, readThrough })))),
      ]);

      const names = new Map((peers.results as Peer[]).map(({ id, name }) => [id, name]));
      const latestByConversation = new Map(
        (latest.results as LatestMessage[]).map((message) => [message.conversationId, message]),
      );
      const unreadByConversation = new Map(
        (unread.results as UnreadCount[]).map(({ conversationId, count }) => [conversationId, count]),
      );

      return conversations.map((conversation) => {
        const message = latestByConversation.get(conversation.id);
        return {
          ...conversation,
          peerName: names.get(conversation.peerId) ?? DEFAULT_PEER_NAME,
          lastMessage: message?.text ?? null,
          lastMessageId: message?.id ?? null,
          lastMessageAt: message?.createdAt ?? null,
          unreadCount: unreadByConversation.get(conversation.id) ?? 0,
        };
      }).sort((a, b) =>
        (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt)
        || (b.lastMessageId ?? 0) - (a.lastMessageId ?? 0)
        || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
      );
    },
  };
}

function openConversation(db: D1Database, userId: string, row: ConversationRow) {
  const conversation = conversationForUser(row, userId);
  const { id, peerId } = conversation;
  const readColumn = row.user_a_id === userId ? "user_a_read_through" : "user_b_read_through";

  return {
    peerId,

    async getMessages(before?: number) {
      const [peers, messages] = await db.batch<Peer | Message>([
        db.prepare("SELECT id, name FROM users WHERE id = ?").bind(peerId),
        db.prepare(
          `SELECT ${messageFields} FROM messages WHERE conversation_id = ? AND id < ?
           ORDER BY id DESC LIMIT ?`,
        ).bind(id, before ?? Number.MAX_SAFE_INTEGER, PAGE_SIZE + 1),
      ]);
      const page = messages.results.slice(0, PAGE_SIZE) as Message[];
      return {
        conversation: { ...conversation, peerName: (peers.results[0] as Peer | undefined)?.name ?? DEFAULT_PEER_NAME },
        messages: page,
        nextCursor: messages.results.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
      };
    },

    async sendMessage({ clientId, text }: { clientId: string; text: string }) {
      const [insert, selected] = await db.batch<Message>([
        db.prepare(
          `INSERT INTO messages (conversation_id, sender_id, client_id, text, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?1)
           ON CONFLICT(conversation_id, sender_id, client_id) DO NOTHING`,
        ).bind(id, userId, clientId, text, getCurrentUnixTime()),
        db.prepare(
          `SELECT ${messageFields} FROM messages WHERE conversation_id = ? AND sender_id = ? AND client_id = ?`,
        ).bind(id, userId, clientId),
      ]);
      const message = selected.results[0];
      return message ? { message, created: insert.meta.changes > 0 } : null;
    },

    async markRead(through: number) {
      const peerMessage = "SELECT id FROM messages WHERE conversation_id = ?1 AND sender_id = ?2 AND id = ?3";
      const [updated, selected] = await db.batch<{ id: number }>([
        db.prepare(
          `UPDATE conversations SET ${readColumn} = ?3 WHERE id = ?1 AND ${readColumn} < ?3
           AND EXISTS (${peerMessage})`,
        ).bind(id, peerId, through),
        db.prepare(peerMessage).bind(id, peerId, through),
      ]);
      return selected.results.length > 0 ? { changed: updated.meta.changes > 0 } : null;
    },
  };
}
