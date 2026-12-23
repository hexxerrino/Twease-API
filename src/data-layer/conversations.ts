import { getCurrentUnixTime } from "../helpers";

type Message = {
  id: number;
  senderId: string;
  senderSequence: number;
  clientId: string;
  text: string;
  createdAt: number;
};

type Participants = {
  id: string;
  user_a_id: string;
  user_b_id: string;
};

type ConversationRow = Participants & {
  createdAt: number;
  user_a_read_sequence: number;
  user_b_read_sequence: number;
  user_a_sent_sequence: number;
  user_b_sent_sequence: number;
};

type NamedConversation = ConversationRow & { peerName: string | null };
type ConversationSummary = NamedConversation & {
  lastMessage: string | null;
  lastMessageId: number | null;
  lastMessageAt: number | null;
};
const conversationFields = `m.id, m.created_at AS createdAt, m.user_a_id, m.user_b_id,
  m.user_a_read_sequence, m.user_b_read_sequence, m.user_a_sent_sequence, m.user_b_sent_sequence`;
const participant = "(m.user_a_id = ?1 OR m.user_b_id = ?1)";
const DELETED_MESSAGE = "Message deleted";
const messageFields = `id, sender_id AS senderId, sender_sequence AS senderSequence,
  client_id AS clientId, CASE WHEN deleted_at IS NULL THEN text ELSE '${DELETED_MESSAGE}' END AS text,
  created_at AS createdAt`;
const PAGE_SIZE = 30;
const DEFAULT_PEER_NAME = "Twease member";

function conversationForUser(row: ConversationRow, userId: string) {
  const isUserA = row.user_a_id === userId;
  return {
    id: row.id,
    createdAt: row.createdAt,
    peerId: isUserA ? row.user_b_id : row.user_a_id,
    readThroughSequence: isUserA ? row.user_a_read_sequence : row.user_b_read_sequence,
    peerReadThroughSequence: isUserA ? row.user_b_read_sequence : row.user_a_read_sequence,
    peerSentSequence: isUserA ? row.user_b_sent_sequence : row.user_a_sent_sequence,
  };
}

export function createConversationManager(db: D1Database, userId: string) {
  return {
    async get(id: string) {
      const row = await db.prepare(
        `SELECT m.id, m.user_a_id, m.user_b_id FROM matches m WHERE ${participant} AND m.id = ?2`,
      ).bind(userId, id).first<Participants>();

      return row ? openConversation(db, userId, row) : null;
    },

    async list() {
      const { results } = await db.prepare(
        `SELECT ${conversationFields}, peer.name AS peerName,
            CASE WHEN latest.deleted_at IS NULL THEN latest.text ELSE '${DELETED_MESSAGE}' END AS lastMessage,
            latest.id AS lastMessageId, latest.created_at AS lastMessageAt
          FROM matches m
          JOIN users peer ON peer.id = CASE WHEN m.user_a_id = ?1 THEN m.user_b_id ELSE m.user_a_id END
          LEFT JOIN messages latest ON latest.id = (
            SELECT id FROM messages WHERE match_id = m.id ORDER BY id DESC LIMIT 1
          )
          WHERE ${participant}
          ORDER BY COALESCE(latest.created_at, m.created_at) DESC, latest.id DESC, m.id DESC`,
      ).bind(userId).all<ConversationSummary>();

      return results.map((row) => {
        const conversation = conversationForUser(row, userId);
        return {
          ...conversation,
          peerName: row.peerName ?? DEFAULT_PEER_NAME,
          lastMessage: row.lastMessage,
          lastMessageId: row.lastMessageId,
          lastMessageAt: row.lastMessageAt,
          unreadCount: conversation.peerSentSequence - conversation.readThroughSequence,
        };
      });
    },
  };
}

function openConversation(db: D1Database, userId: string, { id, user_a_id, user_b_id }: Participants) {
  const isUserA = user_a_id === userId;
  const peerId = isUserA ? user_b_id : user_a_id;
  const ownSide = isUserA ? "user_a" : "user_b";
  const readSequenceColumn = `${ownSide}_read_sequence`;

  return {
    peerId,

    async getMessages(before?: number) {
      const [conversations, messages] = await db.batch<NamedConversation | Message>([
        db.prepare(
          `SELECT ${conversationFields}, peer.name AS peerName
          FROM matches m JOIN users peer ON peer.id = ?3 WHERE ${participant} AND m.id = ?2`,
        ).bind(userId, id, peerId),
        db.prepare(
          `SELECT ${messageFields} FROM messages WHERE match_id = ? AND id < ?
           ORDER BY id DESC LIMIT ?`,
        ).bind(id, before ?? Number.MAX_SAFE_INTEGER, PAGE_SIZE + 1),
      ]);
      const current = conversations.results[0] as NamedConversation | undefined;
      if (!current) return null;

      const page = messages.results.slice(0, PAGE_SIZE) as Message[];
      return {
        conversation: {
          ...conversationForUser(current, userId),
          peerName: current.peerName ?? DEFAULT_PEER_NAME,
        },
        messages: page,
        nextCursor: messages.results.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
      };
    },

    async sendMessage({ clientId, text }: { clientId: string; text: string }) {
      const [insert, selected] = await db.batch<Message & { originalText: string }>([
        db.prepare(
          `INSERT INTO messages (match_id, sender_id, client_id, text, created_at, sender_sequence)
           SELECT id, ?1, ?2, ?3, ?4, ${ownSide}_sent_sequence + 1 FROM matches WHERE id = ?5 AND ${ownSide}_id = ?1
           ON CONFLICT(match_id, sender_id, client_id) DO NOTHING`,
        ).bind(userId, clientId, text, getCurrentUnixTime(), id),
        db.prepare(
          `SELECT ${messageFields}, text AS originalText
           FROM messages WHERE match_id = ? AND sender_id = ? AND client_id = ?`,
        ).bind(id, userId, clientId),
      ]);
      const stored = selected.results[0];
      if (!stored) return null;

      const { originalText, ...message } = stored;
      return { message, matchesInput: originalText === text, created: insert.meta.changes > 0 };
    },

    async markRead(throughSequence: number) {
      const peerMessage = "match_id = ?1 AND sender_id = ?2 AND sender_sequence = ?3";
      const [updated, selected] = await db.batch<{ id: number }>([
        db.prepare(
          `UPDATE matches SET ${readSequenceColumn} = ?3
           WHERE id = ?1 AND ${readSequenceColumn} < ?3 AND EXISTS (SELECT 1 FROM messages WHERE ${peerMessage})`,
        ).bind(id, peerId, throughSequence),
        db.prepare(`SELECT id FROM messages WHERE ${peerMessage}`).bind(id, peerId, throughSequence),
      ]);
      return selected.results.length > 0 ? { changed: updated.meta.changes > 0 } : null;
    },
  };
}
