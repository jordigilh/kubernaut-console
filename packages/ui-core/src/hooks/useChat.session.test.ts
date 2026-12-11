import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useChatWithSession, PENDING_CONTEXT_SLOT } from "./useChat";
import { createPageChatSession, CONVERSATION_ID_SLOT } from "../lib/page-chat-session";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((text: string, contextId?: string) => ({
    method: "message/stream",
    params: { message: { parts: [{ kind: "text", text }], contextId } },
  })),
  streamA2A: vi.fn(async (_req: unknown, opts: { onComplete?: () => void }) => {
    opts.onComplete?.();
  }),
}));

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(),
}));

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * #294 (ADR-011): ADR-008 session awareness now runs against the production
 * page-memory session seam. The retired tab-global sessionStorage keys
 * (`kubernaut-console-context`, `kubernaut-pending-context`,
 * `kubernaut-console-messages`, …) must never be read or written by the
 * owner; residual data in them must not bind to a fresh owner.
 */
const LEGACY_KEYS = [
  "kubernaut-console-messages",
  "kubernaut-console-context",
  "kubernaut-pending-context",
  "kubernaut-console-phase",
  "kubernaut-console-workflow-resolved",
];

function mountChat(session = createPageChatSession()) {
  return { result: renderHook(() => useChatWithSession(session)).result, session };
}

describe("useChat — Session Awareness (ADR-008, page-memory session seam)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("SC-7: fresh context isolation on the session seam", () => {
    it("UT-CONSOLE-SESSION-009: the owner starts on a fresh UUID conversation id", () => {
      const { result, session } = mountChat();

      const context = result.current.getConversationId();
      expect(context).toBeTruthy();
      expect(context).toMatch(UUID_V4);
      expect(session.storage.getItem(CONVERSATION_ID_SLOT)).toBe(context);
    });

    it("UT-CONSOLE-SESSION-010: resetContext produces a different UUID on each call", () => {
      const { result } = mountChat();

      const before = result.current.getConversationId();
      act(() => {
        result.current.resetContext();
      });
      const first = result.current.getConversationId();
      act(() => {
        result.current.resetContext();
      });
      const second = result.current.getConversationId();

      expect(first).not.toBe(before);
      expect(second).not.toBe(first);
    });
  });

  describe("SC-7: addPendingContext persists deferred context on the session seam", () => {
    it("UT-CONSOLE-SESSION-011: addPendingContext stores the entry", () => {
      const { result, session } = mountChat();

      act(() => {
        result.current.addPendingContext("<previous_investigation>\n  rr_id: ns/rr-1\n</previous_investigation>");
      });

      const stored = session.storage.getItem(PENDING_CONTEXT_SLOT);
      expect(stored).toBeTruthy();
      const parsed = JSON.parse(stored!);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toContain("rr_id: ns/rr-1");
    });

    it("UT-CONSOLE-SESSION-012: addPendingContext accumulates multiple entries", () => {
      const { result, session } = mountChat();

      act(() => {
        result.current.addPendingContext("context-1");
        result.current.addPendingContext("context-2");
      });

      const stored = JSON.parse(session.storage.getItem(PENDING_CONTEXT_SLOT)!);
      expect(stored).toHaveLength(2);
      expect(stored[0]).toBe("context-1");
      expect(stored[1]).toBe("context-2");
    });

    it("UT-CONSOLE-SESSION-013: pending context survives across re-renders within the page session", () => {
      const session = createPageChatSession();
      const first = renderHook(() => useChatWithSession(session));

      act(() => {
        first.result.current.addPendingContext("pre-stored context");
      });

      // A new owner instance on the SAME session (the presenter-remount
      // case: F7 keeps the owner session above route-scoped presenters).
      const { result } = mountChat(session);
      act(() => {
        result.current.addPendingContext("new context");
      });

      const stored = JSON.parse(session.storage.getItem(PENDING_CONTEXT_SLOT)!);
      expect(stored).toHaveLength(2);
      expect(stored[0]).toBe("pre-stored context");
      expect(stored[1]).toBe("new context");
    });
  });

  describe("SC-7: sendMessage prepends pending context and clears it", () => {
    it("UT-CONSOLE-SESSION-014: sendMessage prepends pending context to request text", async () => {
      vi.useRealTimers();
      const { buildStreamRequest } = await import("../lib/a2a-client");
      (buildStreamRequest as ReturnType<typeof vi.fn>).mockClear();

      const { result } = mountChat();

      act(() => {
        result.current.addPendingContext("<previous_investigation>\n  rr_id: ns/rr-1\n</previous_investigation>");
      });

      await act(async () => {
        await result.current.sendMessage("show me the audit traces");
      });

      const lastCall = (buildStreamRequest as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(lastCall[0]).toContain("<previous_investigation>");
      expect(lastCall[0]).toContain("rr_id: ns/rr-1");
      expect(lastCall[0]).toContain("show me the audit traces");
    });

    it("UT-CONSOLE-SESSION-015: sendMessage clears pending context after consumption", async () => {
      vi.useRealTimers();
      const session = createPageChatSession();
      const { result } = mountChat(session);

      act(() => {
        result.current.addPendingContext("some context");
      });

      expect(session.storage.getItem(PENDING_CONTEXT_SLOT)).toBeTruthy();

      await act(async () => {
        await result.current.sendMessage("hello");
      });

      expect(session.storage.getItem(PENDING_CONTEXT_SLOT)).toBeNull();
    });

    it("UT-CONSOLE-SESSION-016: sendMessage does NOT prepend context for silent messages", async () => {
      vi.useRealTimers();
      const { buildStreamRequest } = await import("../lib/a2a-client");

      const { result } = mountChat();

      act(() => {
        result.current.addPendingContext("should-not-prepend");
      });

      await act(async () => {
        await result.current.sendMessage("silent msg", { silent: true });
      });

      const calls = (buildStreamRequest as ReturnType<typeof vi.fn>).mock.calls;
      const lastCall = calls[calls.length - 1];
      expect(lastCall[0]).toBe("silent msg");
      expect(lastCall[0]).not.toContain("should-not-prepend");
    });

    it("UT-CONSOLE-SESSION-017: sendMessage without pending context sends text unmodified", async () => {
      vi.useRealTimers();
      const { buildStreamRequest } = await import("../lib/a2a-client");
      (buildStreamRequest as ReturnType<typeof vi.fn>).mockClear();

      const { result } = mountChat();

      await act(async () => {
        await result.current.sendMessage("plain message");
      });

      const lastCall = (buildStreamRequest as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(lastCall[0]).toBe("plain message");
    });
  });

  describe("SI-10: residual legacy payloads are never bound to a fresh owner", () => {
    it("UT-CONSOLE-SESSION-021: a non-array messages payload in the retired key never reaches state", () => {
      sessionStorage.setItem("kubernaut-console-messages", JSON.stringify({ not: "a list" }));
      const { result } = mountChat();
      expect(result.current.messages).toEqual([]);
      expect(result.current.error).toBeNull();
    });

    it("UT-CONSOLE-SESSION-022: well-formed-looking legacy messages never reach state either", () => {
      sessionStorage.setItem(
        "kubernaut-console-messages",
        JSON.stringify([
          "just a string",
          null,
          { id: "valid-message", role: "user", text: "hello", timestamp: 1 },
          { noId: true },
        ]),
      );
      const { result } = mountChat();
      expect(result.current.messages).toHaveLength(0);
    });

    it("UT-CONSOLE-SESSION-023: a tampered pending-context payload in the retired key is discarded", () => {
      sessionStorage.setItem("kubernaut-pending-context", JSON.stringify({ ctx: "object" }));
      const { result, session } = mountChat();
      act(() => { result.current.addPendingContext("valid entry"); });
      // Only the legitimately added entry exists on the session seam; the
      // tampered payload never reaches request text.
      expect(session.storage.getItem(PENDING_CONTEXT_SLOT)).toBe(JSON.stringify(["valid entry"]));
      expect(sessionStorage.getItem("kubernaut-pending-context")).toBe(JSON.stringify({ ctx: "object" }));
    });

    it("UT-CONSOLE-SESSION-024: the retired keys are never written by the owner", async () => {
      vi.useRealTimers();
      const seeded: Record<string, string> = Object.fromEntries(
        LEGACY_KEYS.map((key) => [key, `residual-${key}`]),
      );
      for (const [key, value] of Object.entries(seeded)) sessionStorage.setItem(key, value);

      const { result } = mountChat();
      act(() => { result.current.addPendingContext("ctx"); });
      await act(async () => { await result.current.sendMessage("session-seam send"); });
      act(() => { result.current.clearHistory(); });

      const stored = Object.fromEntries(LEGACY_KEYS.map((key) => [key, sessionStorage.getItem(key)]));
      expect(stored).toEqual(seeded);
    });
  });

  describe("AC-6: clearHistory also clears pending context", () => {
    it("UT-CONSOLE-SESSION-018: clearHistory removes pending context from the session seam", () => {
      const session = createPageChatSession();
      const { result } = mountChat(session);

      act(() => {
        result.current.addPendingContext("leftover context");
      });

      expect(session.storage.getItem(PENDING_CONTEXT_SLOT)).toBeTruthy();

      act(() => {
        result.current.clearHistory();
      });

      expect(session.storage.getItem(PENDING_CONTEXT_SLOT)).toBeNull();
    });
  });
});
