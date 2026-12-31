import { CHAT_HISTORY_MAX_MESSAGES } from "../lib/chat-history-store";

/**
 * #510: the over-cap keyed-loss fixture shared by the store contract cells
 * (chat-history-store.test.ts) and the hook cells (useChat.rotation.test.ts)
 * — one definition of the shape both suites pin, so the trim-victim
 * arithmetic cannot drift between them (the same consolidation precedent
 * as test/css-rule-pin.ts).
 *
 * The shape: TWO complete bridge pairs ascending in serverTime (the oldest
 * is the trim's keyed victim, the newer the exempt floor anchor) plus
 * cap−1 keyless messages — cap+1 total, so the read-side count-cap trim
 * drops exactly one keyed pair. AU-2/AU-3: the trimmed window must never
 * render as complete history.
 */
export const overCapKeyedLossMessages = (prefix: string) => [
  { id: `${prefix}-oldest`, role: "agent" as const, text: "t", timestamp: 1, serverMessageId: `mid-${prefix}-oldest`, serverTime: "2026-12-21T09:00:00Z" },
  { id: `${prefix}-anchor`, role: "agent" as const, text: "t", timestamp: 2, serverMessageId: `mid-${prefix}-anchor`, serverTime: "2026-12-21T11:00:00Z" },
  ...Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 1 }, (_, i) => ({ id: `${prefix}-k-${i}`, role: "agent" as const, text: "t", timestamp: 10 + i })),
];
