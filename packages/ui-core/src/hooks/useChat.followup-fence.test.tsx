import { describe, it, expect, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { AuthContext, type AuthLifecycle, type KubernautAuthProvider } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import { useChatWithSession } from "./useChat";
import { createPageChatSession } from "../lib/page-chat-session";
import type { McpClient, McpResult } from "../lib/mcp-client";

// Grounded round-7 (F11): the follow-up callTool catch arms FENCE FIRST —
// an ABORTED (superseded) send whose callTool rejects (wired-callback
// throw, the only throw source under the 491715904 contract — a throwing
// fetchFn is swallowed to a result by sendMcpRequest) never writes the
// failure into the live conversation. The test controls the follow-up
// client directly, so the rejection timing is deterministic.

function useTestChat() {
  const [session] = useState(() => createPageChatSession());
  return useChatWithSession(session);
}

const lastAgent = (result: { current: ReturnType<typeof useTestChat> }) =>
  result.current.messages.filter((m) => m.role === "agent").at(-1);

type FollowupSendOutcome = { kind: string; message?: string };

describe("Grounded round-7 (F11): follow-up catch-arm fence ordering", () => {
  it("a superseded send's callTool rejection settles silently — no error bubble, no error outcome", async () => {
    // Send 1's callTool is held; send 2 supersedes it (aborting send 1's
    // controller); ONLY THEN does send 1's callTool REJECT.
    let rejectFirst!: (err: Error) => void;
    const held = new Promise<McpResult>((_resolve, reject) => { rejectFirst = reject; });
    let calls = 0;
    const client = {
      callTool: vi.fn(async () => {
        calls += 1;
        if (calls === 1) return held;
        return { result: { content: [{ type: "text", text: JSON.stringify({ answer: "second answer" }) }] } };
      }),
    } as unknown as McpClient;
    const outcomes: FollowupSendOutcome[] = [];
    const followup = { client, rrId: "rr-42", onOutcome: (o: FollowupSendOutcome) => { outcomes.push(o); } };

    const { result } = renderHook(() => useTestChat());

    // Fire send 1 WITHOUT awaiting it — the follow-up branch awaits the
    // held callTool; act must return so the supersede can happen.
    let firstDispatched!: Promise<boolean>;
    act(() => {
      firstDispatched = result.current.sendMessage("first question", { followup });
    });
    await act(async () => { await Promise.resolve(); });
    // Clear the 500ms rate-limit window: send 2 must DISPATCH (a rate-limited
    // send returns false BEFORE the abortRef supersede — send 1 would never
    // be aborted and the probe would pin nothing).
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    // Supersede: send 2 aborts send 1's controller, then send 1's callTool
    // rejects (the wired-callback throw class).
    await act(async () => {
      const dispatched = result.current.sendMessage("second question", { followup });
      rejectFirst(new Error("wired callback threw"));
      await dispatched;
      await firstDispatched;
    });

    // The superseded send settled SILENTLY: no error outcome, no failure
    // bubble — the finally's ownership logic settled its placeholder.
    expect(outcomes.filter((o) => o.kind === "error")).toHaveLength(0);
    // Grounded round-10: the POSITIVE pin — send 1's placeholder settled
    // with the "not delivered" note, never left streaming and never
    // carrying the failure text.
    const firstAgent = result.current.messages.filter((m) => m.role === "agent")[0];
    expect(firstAgent?.isStreaming).toBe(false);
    expect(firstAgent?.text).toContain("was not delivered");
    // The superseding send's answer rendered.
    await waitFor(() => expect(lastAgent(result)?.text).toContain("second answer"));
    expect(client.callTool).toHaveBeenCalledTimes(2);
  });

  it("a CURRENT send's callTool rejection still settles honestly with the error outcome", async () => {
    const client = {
      callTool: vi.fn(async () => { throw new Error("wired callback threw"); }),
    } as unknown as McpClient;
    const outcomes: FollowupSendOutcome[] = [];
    const followup = { client, rrId: "rr-42", onOutcome: (o: FollowupSendOutcome) => { outcomes.push(o); } };

    const { result } = renderHook(() => useTestChat());
    await act(async () => {
      await result.current.sendMessage("only question", { followup });
    });

    expect(outcomes).toContainEqual({ kind: "error", message: "wired callback threw" });
    // One message, two roles (the wire catch matches the tail catch's shape,
    // with the SPECIFIC failure in the banner — A2A onError parity):
    expect(result.current.error).toBe("wired callback threw");
    await waitFor(() => expect(lastAgent(result)?.text).toContain("was not delivered"));
  });

  it("Grounded round-9: the SI-10 byte boundary at the hook level — oversize returns false with the typed error, no wire call; exactly-budget dispatches", async () => {
    const client = { callTool: vi.fn(async () => ({ result: { content: [{ type: "text", text: JSON.stringify({ answer: "ok" }) }] } })) } as unknown as McpClient;
    const followup = { client, rrId: "rr-42", onOutcome: (_o: FollowupSendOutcome) => {} };
    const { result } = renderHook(() => useTestChat());

    // The REFUSAL comes first on a fresh hook (no prior send consumed the
    // rate-limit budget): 8193 bytes via multi-byte content (UTF-16 length
    // 4097 < 8192, UTF-8 bytes 8193 > 8192 — the byte-vs-code-unit
    // regression SI-10 warns of) — refused BEFORE publication: false
    // return, typed error, no wire call.
    const oversize = "\u00fc".repeat(4096) + "x";
    let refused = true;
    await act(async () => { refused = await result.current.sendMessage(oversize, { followup }); });
    expect(refused).toBe(false);
    expect(client.callTool).not.toHaveBeenCalled();
    expect(result.current.error).toContain("exceeds the follow-up 8192-byte limit");
    // Grounded round-10: the central "unsent text" pin — NO user bubble
    // and NO placeholder agent message were published (the pre-publication
    // ordering the source comment guards).
    expect(result.current.messages).toHaveLength(0);
    // The refusal consumed no rate-limit budget: an immediate shortened
    // resend dispatches (the refusal instructs exactly that).
    let resent = false;
    await act(async () => { resent = await result.current.sendMessage("shortened", { followup }); });
    expect(resent).toBe(true);
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it("Grounded round-9: exactly 8192 UTF-8 bytes dispatches (the > vs >= boundary)", async () => {
    const client = { callTool: vi.fn(async () => ({ result: { content: [{ type: "text", text: JSON.stringify({ answer: "ok" }) }] } })) } as unknown as McpClient;
    const followup = { client, rrId: "rr-42", onOutcome: (_o: FollowupSendOutcome) => {} };
    const { result } = renderHook(() => useTestChat());
    const exact = "a".repeat(8192);
    let dispatched = false;
    await act(async () => { dispatched = await result.current.sendMessage(exact, { followup }); });
    expect(dispatched).toBe(true);
    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });

  it("a RETIRED-lifecycle send's callTool rejection settles silently — the fence returns before the failure surfacing", async () => {
    // The lifecycle is current at dispatch, retires mid-flight, THEN the
    // callTool rejects — the catch's lifecycle fence must fire before the
    // error outcome/placeholder write.
    let current = true;
    const lifecycle: AuthLifecycle = { generation: 1, isCurrent: () => current, invalidate: () => { current = false; return true; } };
    const provider: KubernautAuthProvider = {
      getToken: async () => "tok-123",
      getUser: async () => ({ name: "op", email: "op@example", initials: "OP", principalKey: "op" }),
    };
    let rejectCall!: (err: Error) => void;
    const held = new Promise<McpResult>((_resolve, reject) => { rejectCall = reject; });
    const client = {
      callTool: vi.fn(async () => held),
    } as unknown as McpClient;
    const outcomes: FollowupSendOutcome[] = [];
    const followup = { client, rrId: "rr-42", onOutcome: (o: FollowupSendOutcome) => { outcomes.push(o); } };

    const wrapper = ({ children }: { children: ReactNode }) => (
      <AuthContext.Provider value={{ provider, user: null, isLoading: false, error: null, lifecycle }}>
        <ConfigContext.Provider value={{ backendUrl: "https://backend.example" }}>
          {children}
        </ConfigContext.Provider>
      </AuthContext.Provider>
    );
    const { result } = renderHook(() => useTestChat(), { wrapper });

    let dispatched!: Promise<boolean>;
    act(() => {
      dispatched = result.current.sendMessage("only question", { followup });
    });
    await act(async () => { await Promise.resolve(); });
    // Retire the lifecycle mid-flight, then reject.
    current = false;
    await act(async () => {
      rejectCall(new Error("wired callback threw"));
      await dispatched;
    });

    expect(outcomes).toHaveLength(0);
    expect(result.current.messages.filter((m) => m.role === "agent").every((m) => !m.text.includes("failed unexpectedly"))).toBe(true);
    // Grounded round-8: the POSITIVE pin — the retired send's placeholder
    // settled via the finally's ownership logic ("not delivered"), never
    // left stuck streaming.
    const settled = result.current.messages.filter((m) => m.role === "agent").at(-1);
    expect(settled?.isStreaming).toBe(false);
    expect(settled?.text).toContain("was not delivered");
  });

  // the follow-up branch's try/finally gains a fence-first
  // catch — an unexpected throw in the tail (here: the outcome callback
  // throwing from inside the wire-catch) settles IN the hook with the shared
  // follow-up failure message; it never rejects to the container's generic
  // dispatch fallback, which would also restore the draft over the
  // published user bubble.
  it("UT-CONSOLE-418-003: an unexpected follow-up tail throw settles in the hook — never rejects to the generic container fallback", async () => {
    const client = {
      callTool: vi.fn(async () => { throw new Error("wired callback threw"); }),
    } as unknown as McpClient;
    const followup = {
      client,
      rrId: "rr-42",
      // The wire-catch reports the outcome; the callback itself throws —
      // the throw escapes callFollowupQuery's catch and hits the branch
      // catch (pre-fix: rejects sendMessage).
      onOutcome: (_o: FollowupSendOutcome) => { throw new Error("outcome callback exploded"); },
    };

    const { result } = renderHook(() => useTestChat());
    let dispatched: boolean | undefined;
    await act(async () => { dispatched = await result.current.sendMessage("only question", { followup }); });

    expect(dispatched).toBe(true);
    // One message, two roles: the banner carries the failure, the bubble the
    // neutral not-delivered note (never the identical text on both surfaces).
    // (UT-CONSOLE-418-003's pin updated for the two-role contract per the
    // settle-residuals plan.)
    expect(result.current.error).toBe("The follow-up query failed unexpectedly; ask again in a moment.");
    const settled = result.current.messages.filter((m) => m.role === "agent").at(-1);
    expect(settled?.isStreaming).toBe(false);
    expect(settled?.text).toBe("The follow-up question was not delivered.");
    expect(result.current.isStreaming).toBe(false);
  });
});
