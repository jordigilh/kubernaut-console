import { describe, it, expect, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { AuthContext, type AuthContextValue, type AuthLifecycle, type KubernautAuthProvider } from "../providers/auth";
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
    await waitFor(() => expect(lastAgent(result)?.text).toContain("failed unexpectedly"));
  });

  it("a RETIRED-lifecycle send's callTool rejection settles silently — the fence returns before the failure surfacing", async () => {
    // The lifecycle is current at dispatch, retires mid-flight, THEN the
    // callTool rejects — the catch's lifecycle fence must fire before the
    // error outcome/placeholder write.
    let current = true;
    const lifecycle: AuthLifecycle = { generation: 1, isCurrent: () => current, invalidate: () => { current = false; } };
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
});
