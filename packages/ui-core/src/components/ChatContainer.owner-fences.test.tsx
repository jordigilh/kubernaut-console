/**
 * ChatContainer owner-fences integration tests — the four #360 round-18
 * presenter findings carried by the #358-D split (sub-issue #371).
 *
 * Control objectives: FedRAMP AU-2/AU-3 (each decision/selection leaves a
 * distinct, attributable server-side record — a duplicate or
 * cross-investigation dispatch would corrupt that trail), AC-12 (abandonment
 * termination must fire for the LIVE investigation, never be suppressed by a
 * retired sibling's pending Cancel); OWASP ASVS V4.1.1 (the action a user
 * took is the action recorded — no cross-object writes via stale identity),
 * V5.1.1 (approval decisions are single-dispatch per RAR while in flight);
 * WCAG 4.1.2 (disabled state of Approve/Decline must reflect the real
 * in-flight request across presenter remounts).
 *
 * R18-1 (4956070387): an rrId-less decision card retains the RR identity it
 * had when it associated with its turn; clicking a rotated card never pairs
 * A's workflow_id with a newer investigation's rr_id.
 * R18-2 (4956070392): a retired approval-fetch releases only its own latch
 * entry — a status replay re-fetches instead of returning at a stale latch.
 * R18-3 (4956070397): the close gate's pending-Cancel check is scoped to its
 * target RR — Cancel pending for A never suppresses abandonment for live B.
 * R18-4 (4956070405): the OWNER holds pending approval decisions by RAR —
 * a minimize→restore remount cannot dispatch a duplicate (possibly
 * opposite) kubernaut_approve.
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { useState } from "react";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { parseApprovalToolResult } from "../lib/approval-request-dto";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { _resetSession } from "../lib/mcp-client";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string) => ({
    task: { message: { role: "user", parts: [{ kind: "text", text: _text }] } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(),
}));

vi.mock("../lib/mcp-client", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/mcp-client")>();
  return {
    ...orig,
    callMcpTool: vi.fn().mockResolvedValue({ error: { code: -1, message: "mock" } }),
  };
});

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);
const mockCallMcpTool = vi.mocked(callMcpTool);
const mockBuildStreamRequest = vi.mocked(buildStreamRequest);

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

function renderChat() {
  return render(
    <PageLifetimeChatOwnerProvider>
      <ChatPresenter />
    </PageLifetimeChatOwnerProvider>,
  );
}

/**
 * R18-4 needs the PRESENTER (not the owner) to remount while the owner stays
 * mounted — the minimize→restore cycle. The host toggles the presenter
 * subtree; PageLifetimeChatOwnerProvider keeps the owner (and its
 * RAR-keyed pending set) alive across the toggle.
 */
function renderRemountableChat() {
  let setPresenterActive: ((active: boolean) => void) | undefined;
  function Host() {
    const [active, setActive] = useState(true);
    setPresenterActive = setActive;
    return (
      <PageLifetimeChatOwnerProvider>
        {active ? <ChatPresenter /> : null}
      </PageLifetimeChatOwnerProvider>
    );
  }
  const utils = render(<Host />);
  const toggle = (active: boolean) => {
    act(() => { setPresenterActive?.(active); });
  };
  return { ...utils, toggle };
}

function approvalDetailPayload(reviewToken?: string) {
  return {
    result: parseApprovalToolResult({
      name: "kubernaut-system/rar-fences",
      reason: "Rollback requires approval",
      confidence: 0.9,
      confidenceLevel: "High",
      requiredBy: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      ...(reviewToken ? { review_token: reviewToken } : {}),
    }),
  };
}

/**
 * Emits the investigation-summary decision artifact for the given RR.
 * `withRrId: false` produces the rrId-less decision shape (R18-1): the
 * payload omits rr_id entirely, so the card's identity must be resolved and
 * retained by the owner when the decision associates with its turn.
 */
function decisionArtifact(rrId: string | undefined, taskId: string, options: Array<Record<string, unknown>> | undefined = undefined) {
  return {
    kind: "artifact-update",
    taskId,
    contextId: `ctx-${taskId}`,
    lastChunk: true,
    artifact: {
      artifactId: `a-${taskId}`,
      parts: [{
        kind: "data",
        data: {
          ...(rrId ? { rr_id: rrId } : {}),
          signal_name: "KubePodCrashLooping",
          summary: "Decision required.",
          rca: {
            severity: "critical",
            confidence: 0.95,
            causal_chain: ["Signal"],
            target: "demo/app",
            tool_calls_count: 4,
            llm_turns: 2,
            prompt_tokens: 100,
            completion_tokens: 25,
            total_tokens: 125,
          },
          options: options ?? [
            {
              workflow_id: "git-revert-v2",
              name: "git-revert-v2",
              description: "Reverts the most recent commit.",
              risk: "low",
              recommended: true,
              parameters: {},
            },
          ],
        },
        mediaType: "application/json",
      }],
      metadata: { schema: "investigation_summary" },
    },
  };
}

describe("ChatContainer owner fences — #360 round 18 (#358-D / #371)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockBuildStreamRequest.mockClear();
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Control objective: AU-2/AU-3 (the server-side record reflects the action
  // actually taken), OWASP ASVS V4.1.1 (no cross-object write via stale
  // identity). R18-1: the pre-fix live-effective-RR fallback dispatched A's
  // workflow_id with rr_id: B after a rotation.
  it("IT-CONSOLE-WORKFLOW-SELECTION-003: a rotated rrId-less decision card fails closed instead of sending A's workflow_id with rr_id: B", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const selectCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_select_workflow") {
        selectCalls.push(rest);
        return Promise.resolve({ result: { status: "selected" } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      const rrId = `rr-fences-${streams.length}`;
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: rrId, phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      // The FIRST investigation's decision artifact carries NO rr_id: the
      // card's RR identity must be retained from the turn it landed in.
      opts.onEvent?.(decisionArtifact(streams.length === 1 ? undefined : rrId, `task-${streams.length}`));
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());

    // B takes over the pane; its rr becomes live-observed.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /execute git-revert-v2/i })).toHaveLength(2));

    // Click A's OLD card (first rendered). The countdown auto-fires the
    // selection — the owner guard must refuse the dispatch: the card's
    // retained RR (A) is no longer current.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: /execute git-revert-v2/i })[0]);
      // Tick second-by-second: each countdown change re-creates the
      // interval, so one big advance would only fire the first tick.
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    // Fail closed: no select_workflow left the console — pre-fix this sent
    // { rr_id: "rr-fences-2", workflow_id: "git-revert-v2" }.
    expect(selectCalls).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/belongs to a previous remediation request/i)).toBeInTheDocument();
    });
    // No kubernaut_approve/other dispatches happened either — the error
    // banner is the only side effect.
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_select_workflow")).toHaveLength(0);
  });

  // Control objective: AU-2/AU-3. R18-2 (4956070392): the RR fence retiring
  // a fetch must release THAT fetch's latch entry, so a later status replay
  // re-fetches the card instead of returning at a stale latch.
  it("IT-CONSOLE-APPROVAL-PICKUP-009: an RR-fence-rejected fetch releases its own latch entry — a later status replay re-fetches", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const reads: Array<unknown[]> = [];
    let resolveFirstRead: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads.push(rest);
        if (reads.length === 1) {
          return new Promise((resolve) => { resolveFirstRead = resolve; });
        }
        return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: `rr-fences-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-fences-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    // Fetch 1 dispatched under A's RR and latches.
    await waitFor(() => expect(reads).toHaveLength(1));

    // B takes over mid-fetch: A's response is now fenced out.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await act(async () => {
      resolveFirstRead?.(approvalDetailPayload("v1:" + "aa".repeat(32)));
      await Promise.resolve();
    });
    // R18-2: the fenced-out fetch released its own latch entry.

    // A #295-style watchdog replay re-delivers AwaitingApproval for the same
    // RAR under the LIVE conversation: the released latch must re-fetch
    // (pre-fix this replay returned at the stale latch — exactly one read).
    await act(async () => {
      statusOpts!.onPhaseChange("Verifying", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
      await Promise.resolve();
    });
    await waitFor(() => expect(reads).toHaveLength(2));
    // The re-fetched card renders against the live conversation.
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
  });

  // Control objective: AC-12 (abandonment termination of the LIVE
  // investigation). R18-3 (4956070397): the close gate's pending-Cancel
  // check is scoped to its target RR — Cancel pending for A never disarms
  // abandonment for live B.
  it("IT-CONSOLE-340-016 [AC-12, AU-2/AU-3]: Cancel pending for A does not suppress abandonment for live B", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_cancel") {
        return new Promise((resolve) => { resolveCancel = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: `rr-fences-${streams.length}`, phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /cancel investigation/i })).toBeInTheDocument());

    // Cancel for A hangs mid-flight — the pane-wide flag is set.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /cancel investigation/i }));
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    // Suppression is preserved for the RR the Cancel targets: pagehide with
    // A still live and A's Cancel pending does NOT dispatch abandonment.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(fetchMock).not.toHaveBeenCalled();

    // B takes over the pane; its rr becomes live-observed while A's Cancel
    // is still pending.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // R18-3: abandonment for the LIVE B must fire — pre-fix the pane-wide
    // cancellingInvestigation flag suppressed it.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("rr-fences-2");
    vi.unstubAllGlobals();
  });

  // Control objective: OWASP ASVS V5.1.1 + WCAG 4.1.2. R18-4 (4956070405):
  // the OWNER holds pending approval decisions by RAR; a minimize→restore
  // remount resets ApprovalCard's local `submitted` latch but must NOT
  // re-enable the buttons or allow a second (possibly opposite) dispatch.
  it("IT-CONSOLE-APPROVAL-DECISION-003: an owner-held pending decision survives a presenter remount — no duplicate kubernaut_approve", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      }
      if (toolName === "kubernaut_approve") {
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    const { toggle } = renderRemountableChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // The operator approves; the decision is in flight (server pending).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);

    // Minimize → restore: the PRESENTER remounts (the owner stays mounted).
    // ApprovalCard's local `submitted` latch resets on the remount — the
    // owner-held RAR-scoped pending set is what must keep both buttons
    // disabled and the dispatch guarded.
    toggle(false);
    await act(async () => { await Promise.resolve(); });
    toggle(true);
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();

    // The in-flight decision settles: the pending entry clears, the buttons
    // re-enable, and exactly ONE kubernaut_approve was ever dispatched.
    await act(async () => {
      resolveApprove?.({ result: { status: "recorded" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    // Resolution state persists for the completed decision (only the
    // pending marker cleared; the card renders its resolution).
    await waitFor(() => expect(screen.getByText("Approved", { selector: "small" })).toBeInTheDocument());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4962341992 (round-1 fresh finding against 36757bc): a decision card
  // whose turn observed NO RR must never borrow a LATER turn's first live
  // RR. Pre-fix, the owner's transcript-wide stamping effect (and the
  // live-RR fallbacks) re-bound the earlier card to the new RR and Execute
  // dispatched A's workflow_id with rr_id: B.
  // CodeRabbit 4962342059 follow-up: the escape-hatch clicks run BEFORE the
  // Execute click, and a presenter REMOUNT (minimize→restore) between each
  // hatch resets the card's local `executed` latch — the click the bot
  // flagged as vacuous — so every refusal genuinely exercises the OWNER
  // guard. The escalation SUBMIT path is probed too.
  it("IT-CONSOLE-WORKFLOW-SELECTION-004: an unbound decision card never borrows a later turn's RR — Execute, Dismiss, and the escalation submit are all refused", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const dispatchCalls: string[] = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_select_workflow" || toolName === "kubernaut_complete_no_action") {
        dispatchCalls.push(toolName);
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      if (streams.length === 1) {
        // Turn A reports NO rr at all: the decision artifact (no rr_id in
        // the payload either) lands on an rrId-less active message. The
        // card stays UNBOUND forever — its turn observed no RR.
        opts.onEvent?.(decisionArtifact(undefined, "task-1"));
      } else {
        // Turn B supplies the first live RR.
        opts.onEvent?.({
          kind: "status-update",
          taskId: "task-2",
          contextId: "ctx-2",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
          metadata: { type: "rr_update", rr_id: "rr-fences-2", phase: "Investigating", alert_name: "KubePodCrashLooping" },
        });
      }
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    const { toggle } = renderRemountableChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());

    // Turn B starts; its rr becomes live-observed. The old card must NOT
    // have borrowed it.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // The escape hatch on the unbound card is refused by the OWNER guard:
    // no kubernaut_complete_no_action leaves the console and the honest
    // banner names the unbound state. (The click latches the card locally;
    // the remount below resets that latch — the owner state persists.)
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "No action needed" })[0]);
      await Promise.resolve();
    });
    expect(dispatchCalls).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/not bound to a remediation request/i)).toBeInTheDocument();
    });

    // Minimize → restore: fresh card (local latch reset), same owner.
    toggle(false);
    await act(async () => { await Promise.resolve(); });
    toggle(true);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Escalate to team" })[0]).toBeInTheDocument());

    // The escalation SUBMIT path is refused too: the form opens (the card
    // is unlatched), the reason submits, and the owner guard rejects the
    // unbound RR before any dispatch.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Escalate to team" })[0]);
      await Promise.resolve();
    });
    const reasonInput = screen.getByRole("textbox", { name: "Escalation reason" });
    fireEvent.change(reasonInput, { target: { value: "stale card" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit escalation" }));
      await Promise.resolve();
    });
    expect(dispatchCalls).toHaveLength(0);

    // Remount again; Execute on A's unbound card: refused — no dispatch
    // leaves the console.
    toggle(false);
    await act(async () => { await Promise.resolve(); });
    toggle(true);
    await waitFor(() => expect(screen.getAllByRole("button", { name: /execute git-revert-v2/i })[0]).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: /execute git-revert-v2/i })[0]);
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    expect(dispatchCalls).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/not bound to a remediation request/i)).toBeInTheDocument();
    });
  });

  // Control objectives: FedRAMP AU-2/AU-3, ASVS V4.1.1. Boundary cell for
  // CodeRabbit 4962341992: the decision artifact lands BEFORE its own
  // turn's rr_update. The card must bind to the turn's RR when the rr
  // event subsequently merges into the still-active message — and Execute
  // then succeeds for that RR. If the merge ever regressed, every such
  // Execute would silently refuse (the guard rejects the unbound card).
  it("IT-CONSOLE-WORKFLOW-SELECTION-005: a card landing before its turn's rr_update still binds to that RR and Execute succeeds", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const selectCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_select_workflow") {
        selectCalls.push(rest);
        return Promise.resolve({ result: { status: "selected", phase: "Executing" } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      // The decision artifact (rrId-less payload) lands FIRST…
      opts.onEvent?.(decisionArtifact(undefined, "task-1"));
      // …then the turn's rr_update merges into the still-active message.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());

    // Execute on the card: its own turn's RR is current, so the dispatch
    // proceeds with that RR (never refused, never a live-RR fallback).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /execute git-revert-v2/i }));
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    await waitFor(() => expect(selectCalls).toHaveLength(1));
    expect(selectCalls[0][0]).toEqual({ rr_id: "rr-fences-1", workflow_id: "git-revert-v2" });
  });

  // Control objectives: FedRAMP AU-2/AU-3 (one decision per RAR; the
  // confirmation records on the card it belongs to), ASVS V4.1.1.
  // CodeRabbit 4962342051: a CONFIRMED approval success records its
  // resolution on the matching RETAINED RAR card even after a newer
  // investigation took over — only the local feedback (banners, phase
  // flips) stays investigation-fenced. Mirror of APPROVAL-DECISION-001
  // (the error path) for the success path.
  it("IT-CONSOLE-APPROVAL-DECISION-004: a late approval SUCCESS records its resolution on A's retained card and never surfaces in B", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") return new Promise((resolve) => { resolveApprove = resolve; });
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: `rr-fences-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-fences-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // The operator approves A: the decision dispatches and stays in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);

    // B takes over mid-decision.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's decision SUCCEEDS server-side: the resolution records on A's
    // retained card (RAR-scoped), B's conversation stays untouched — no
    // error banner, no phase change applied to B, B's stream not aborted.
    await act(async () => {
      resolveApprove?.({ result: { status: "recorded" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Approved", { selector: "small" })).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(streams[1].signal?.aborted).toBe(false);
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);
  });

  // Control objective: FedRAMP AU-2/AU-3. CodeRabbit 4962342099 (owner-side
  // half): while a workflow selection is PENDING for the current RR, the
  // owner rejects a Dismiss raced through the UI (the card disables its
  // button, but the owner guard is the backstop — WorkflowCards' local
  // latch resets on a remount).
  it("IT-CONSOLE-WORKFLOW-SELECTION-006: Dismiss during a pending selection for the same RR never dispatches kubernaut_complete_no_action", async () => {
    let resolveSelect: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const completeCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_select_workflow") {
        return new Promise((resolve) => { resolveSelect = resolve; });
      }
      if (toolName === "kubernaut_complete_no_action") {
        completeCalls.push(rest);
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      opts.onEvent?.(decisionArtifact("rr-fences-1", "task-1"));
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());

    // A selection is dispatched and stays pending.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /execute git-revert-v2/i }));
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    await waitFor(() => expect(resolveSelect).toBeDefined());

    // The escape hatch's card-side disable is asserted in the WorkflowCards
    // unit suite; this cell proves the OWNER-side backstop: a Dismiss raced
    // through (e.g. a remounted card re-enabling its local latch) must not
    // dispatch kubernaut_complete_no_action while the selection is pending.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "No action needed" })[0]);
      await Promise.resolve();
    });
    expect(completeCalls).toHaveLength(0);

    // The selection settles with an ERROR (no action recorded — the card
    // stays retryable): the escape hatch becomes available again.
    await act(async () => {
      resolveSelect?.({ error: { code: -1, message: "transient backend failure" } });
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "No action needed" })[0]);
      await Promise.resolve();
    });
    await waitFor(() => expect(completeCalls).toHaveLength(1));
    expect(completeCalls[0][0]).toEqual({ rr_id: "rr-fences-1", reason: "Dismissed by operator: no action needed" });
  });

  // Control objectives: FedRAMP AU-2/AU-3, WCAG 4.1.2. CodeRabbit
  // 4962342059 follow-up: the CURRENT-RR escape-hatch cell for the
  // escalation submit path — a card whose turn-bound RR is still current
  // and TERMINAL (selectBlocked: Execute is blocked, the hatches are not)
  // escalates with the card's own RR when no action was recorded.
  it("IT-CONSOLE-WORKFLOW-SELECTION-007: the escalation submit dispatches with the card's current terminal RR when no action was recorded", async () => {
    const completeCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_complete_no_action") {
        completeCalls.push(rest);
        return Promise.resolve({ result: {} });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      opts.onEvent?.(decisionArtifact("rr-fences-1", "task-1"));
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void; onTerminal?: (phase: string) => void }) => {
      // TERMINAL RR: the subscription delivers both the terminal phase and
      // the onTerminal signal — Execute is select-blocked (isTerminal), the
      // escape hatches stay on the workflowActionTaken gate so a terminal
      // RR that executed nothing remains dismissible.
      opts.onPhaseChange("Completed", {});
      opts.onTerminal?.("Completed");
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "No action needed" })).toBeInTheDocument());

    // Execute is blocked (terminal RR); the escape hatches are not.
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Escalate to team" })).toBeEnabled();

    // The escalation submit dispatches with the CARD's RR.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Escalate to team" }));
      await Promise.resolve();
    });
    const reasonInput = screen.getByRole("textbox", { name: "Escalation reason" });
    fireEvent.change(reasonInput, { target: { value: "needs a human" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit escalation" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(completeCalls).toHaveLength(1));
    expect(completeCalls[0][0]).toEqual({ rr_id: "rr-fences-1", reason: "Escalated by operator", escalation_reason: "needs a human" });
  });

  // Control objectives: FedRAMP AU-2/AU-3, ASVS V4.1.1. CodeRabbit
  // 4962342059 follow-up: the ROTATED-card escape-hatch cells — a card
  // bound to A's RR with B current must refuse BOTH escape hatches (no
  // kubernaut_complete_no_action for B's RR). Each hatch click latches the
  // card locally, so a presenter remount (minimize→restore) resets the
  // latch between the two probes — the clicks genuinely reach the owner
  // guards both times.
  it("IT-CONSOLE-WORKFLOW-SELECTION-008: escape hatches on a rotated card are refused — Dismiss and the escalation submit never dispatch for the newer RR", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const completeCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_complete_no_action") {
        completeCalls.push(rest);
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      const rrId = `rr-fences-${streams.length}`;
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: rrId, phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      // A's decision artifact carries NO rr_id — the rr_update above bound
      // the card to its own turn's RR (rr-fences-1); B's carries its own.
      opts.onEvent?.(decisionArtifact(streams.length === 1 ? undefined : rrId, `task-${streams.length}`));
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    const { toggle } = renderRemountableChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());

    // B takes over; A's card stays bound to rr-fences-1.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // Dismiss on A's rotated card: refused by the owner guard — the banner
    // names the rotated state and NOTHING dispatches for rr-fences-2.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "No action needed" })[0]);
      await Promise.resolve();
    });
    expect(completeCalls).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/belongs to a previous remediation request/i)).toBeInTheDocument();
    });

    // Minimize → restore (resets the local latch), then the escalation
    // submit on the same rotated card: refused the same way.
    toggle(false);
    await act(async () => { await Promise.resolve(); });
    toggle(true);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Escalate to team" })[0]).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Escalate to team" })[0]);
      await Promise.resolve();
    });
    const reasonInput = screen.getByRole("textbox", { name: "Escalation reason" });
    fireEvent.change(reasonInput, { target: { value: "stale card" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit escalation" }));
      await Promise.resolve();
    });
    expect(completeCalls).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/belongs to a previous remediation request/i)).toBeInTheDocument();
    });
  });

  // Round 18 (#377 review): an OWNER refusal must release the card's local
  // `executed` latch — a later SAME-TURN rr binding must make the card
  // actionable without a presenter remount.
  it("IT-CONSOLE-WORKFLOW-SELECTION-009: a refused Dismiss releases the card latch — a later same-turn RR binding is actionable", async () => {
    const completeCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_complete_no_action") {
        completeCalls.push(rest);
        return Promise.resolve({ result: {} });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    let emitTurnRr: (() => void) | undefined;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      // The decision artifact lands BEFORE its turn's rr_update — the card
      // is UNBOUND at that moment.
      opts.onEvent?.(decisionArtifact(undefined, "task-1"));
      emitTurnRr = () => opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating", alertName: "KubePodCrashLooping" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "No action needed" })).toBeInTheDocument());

    // Unbound refusal: NOTHING dispatches and the honest banner names it.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No action needed" }));
      await Promise.resolve();
    });
    expect(completeCalls).toHaveLength(0);
    await waitFor(() => expect(screen.getByText(/not bound to a remediation request/i)).toBeInTheDocument());

    // Round 18: the latch was released — the button is clickable again
    // (pre-fix it rendered "Executed"/disabled until a remount).
    const dismiss = screen.getByRole("button", { name: "No action needed" }) as HTMLButtonElement;
    expect(dismiss).not.toBeDisabled();
    expect(dismiss.textContent).not.toBe("Executed");

    // The SAME turn now supplies its RR: the card binds and Dismiss
    // dispatches with the card's own RR.
    await act(async () => {
      emitTurnRr?.();
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No action needed" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(completeCalls).toHaveLength(1));
    expect(completeCalls[0][0]).toEqual({ rr_id: "rr-fences-1", reason: "Dismissed by operator: no action needed" });
  });

  // 4973276697 ("both card shapes"): SELECTION-009 pins the workflow-card
  // shape. THIS cell pins the options-less escape-hatch card — its own
  // WorkflowCards instance, which does not forward the reset token until
  // the AgentBubble fix — against the same unbind → refuse → same-turn
  // bind → actionable sequence. The rrId-less decision carries NO
  // workflow options (no_matching_workflows), so only the hatches render.
  it("IT-CONSOLE-WORKFLOW-SELECTION-010: a refused Dismiss on the options-less card releases its latch — the same turn's RR binding then makes it actionable", async () => {
    const completeCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_complete_no_action") {
        completeCalls.push(rest);
        return Promise.resolve({ result: {} });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    let emitTurnRr: (() => void) | undefined;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      // rrId-less decision with NO workflow options, then the turn
      // completes without ever reporting an RR — the card stays unbound
      // until the held-back rr_update below binds it. (The completed-then-
      // working ordering is synthetic on purpose: useChat binds rr
      // metadata from the turn's events regardless of task state — the
      // same merge path SELECTION-009 exercises with the realistic
      // order.)
      opts.onEvent?.(decisionArtifact(undefined, "task-1", []));
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "Investigation complete." }] } },
      });
      emitTurnRr = () => opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    const dismiss = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "No action needed" }) as HTMLButtonElement;
      expect(btn).toBeInTheDocument();
      return btn;
    });

    // Unbound refusal: nothing dispatches, the banner names it, and the
    // options-less card's latch is released (no remount).
    await act(async () => {
      fireEvent.click(dismiss);
      await Promise.resolve();
    });
    expect(completeCalls).toHaveLength(0);
    await waitFor(() => expect(screen.getByText(/not bound to a remediation request/i)).toBeInTheDocument());
    await waitFor(() => expect(dismiss).not.toBeDisabled());
    expect(dismiss.textContent).not.toBe("Executed");

    // The same turn now supplies its RR: the card binds and the hatch
    // dispatches with the card's own RR.
    await act(async () => {
      emitTurnRr?.();
      await Promise.resolve();
    });
    // Re-query: the bind re-rendered the transcript.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No action needed" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(completeCalls).toHaveLength(1));
    expect(completeCalls[0][0]).toEqual({ rr_id: "rr-fences-1", reason: "Dismissed by operator: no action needed" });
  });

  // Round 18 (#377 review): an OLD approval submission's finally must not
  // release a NEWER submission's per-RAR guard (pre-fix the name-keyed set
  // was cleared by the older finally).
  it("IT-CONSOLE-APPROVAL-DECISION-005: an old approval's settlement never releases a newer submission's pending guard", async () => {
    const approveResolvers: Array<(value: Awaited<ReturnType<typeof callMcpTool>>) => void> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") return new Promise((resolve) => { approveResolvers.push(resolve); });
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: `rr-fences-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // Submission A is in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(approveResolvers).toHaveLength(1));

    // New conversation while A is still in flight (clears the pending map).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      await Promise.resolve();
    });
    const confirmButton = screen.queryByRole("button", { name: "Clear history" });
    if (confirmButton) {
      await act(async () => { fireEvent.click(confirmButton); await Promise.resolve(); });
    }

    // Investigation B starts and presents the SAME RAR; submission B is in
    // flight too (fresh conversation, fresh guard).
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(approveResolvers).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();

    // A's OLD submission settles (fenced: its conversation is gone). Round
    // 18: its token no longer owns the RAR — B's guard must SURVIVE.
    await act(async () => {
      approveResolvers[0]?.({ result: { status: "recorded" } });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    // A's fenced settlement recorded nothing on B's card.
    expect(screen.queryByText("Approved", { selector: "small" })).not.toBeInTheDocument();
    // Exactly one dispatch per submission; no third call appears.
    expect(approveResolvers).toHaveLength(2);

    // B's own settlement releases its guard AND records its resolution
    // (the resolution disables the card afterwards — a completed decision).
    await act(async () => {
      approveResolvers[1]?.({ result: { status: "recorded" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Approved", { selector: "small" })).toBeInTheDocument());
    expect(approveResolvers).toHaveLength(2);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. Follow-up to
  // CodeRabbit 4973276697 (approval sibling of the refused-actions
  // finding): a tokenless approval card — the read carried no
  // review_token and the binding re-read still yields none — REFUSES the
  // decision without dispatching. Pre-fix, the card latched `submitted`
  // on the click and stayed disabled until a presenter remount, while the
  // banner instructed the operator to "decide again". Post-fix the
  // refusal returns false, the latch releases, and the card stays
  // decidable with NO remount — every retry is a fresh refusal (still
  // zero kubernaut_approve dispatches).
  it("IT-CONSOLE-APPROVAL-DECISION-006: a refused tokenless decision releases the card's latch — it stays decidable without a remount", async () => {
    const approveCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") {
        // Tokenless on EVERY read — the initial status-path fetch and the
        // click-triggered binding refresh both lack a review_token.
        return Promise.resolve(approvalDetailPayload(undefined));
      }
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // First decision: refused — no review_token in hand, nothing sent. The
    // always-tokenless mock's refresh LANDS without a binding (the
    // "unbound" arm), so pin THAT banner (not the looser /No decision was
    // sent/i) plus the click having driven a fresh binding read.
    const readsBeforeClick = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/No decision was sent: the reviewed-content binding for this approval request was re-read but carried no binding\. Review the current card and decide again/i)).toBeInTheDocument());
    expect(approveCalls).toHaveLength(0);
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length).toBeGreaterThan(readsBeforeClick);

    // The refusal released the latch: the card is decidable again with NO
    // presenter remount (pre-fix the buttons stayed disabled here).
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();

    // A retry is a fresh refusal — still nothing dispatches, and the
    // retry itself drove another binding read (the banner alone can't pin
    // this: the first refusal's banner never cleared).
    const readsBeforeRetry = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length).toBeGreaterThan(readsBeforeRetry);
    });
    expect(approveCalls).toHaveLength(0);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4981715911 (PR #385): the acceptance signal must survive the
  // local-feedback fence — a DEFINITIVE pre-execution rejection (JSON-RPC
  // -32602 invalid params) that provably recorded nothing releases the
  // card's latch even though the banner is shown.
  it("IT-CONSOLE-APPROVAL-DECISION-007: a definitive protocol rejection releases the card's latch (whitelist, non-drift)", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());

    // -32602 (invalid params): rejected BEFORE execution — provably nothing
    // recorded. The card must release its latch and stay decidable.
    await act(async () => {
      resolveApprove?.({ error: { code: -32602, message: "Invalid params: decision must be Approved or Rejected" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Invalid params/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
    expect(approveCalls).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3. CodeRabbit 4981715904's
  // owner-level half (PR #385): a code -1 (the MCP client's
  // unknown-outcome synthesis — transport, parse, and now MALFORMED
  // post-dispatch envelopes) KEEPS the card's latch: the approve may have
  // recorded server-side and a re-enabled button must not re-fire it.
  it("IT-CONSOLE-APPROVAL-DECISION-008: an unknown-outcome (-1) approval failure keeps the card latched", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());

    // -1: unknown outcome — the card STAYS latched (no re-fire window).
    // The message is deliberately POISONED with a binding-denial marker:
    // the client-synthesized -1 family embeds raw backend body text, but
    // only a SERVER-carried code can match isReviewBindingDenial
    // (r4982044419 follow-up review) — the latch must stay kept even
    // though the substring is present.
    await act(async () => {
      resolveApprove?.({ error: { code: -1, message: "Malformed MCP response (invalid isError content item): {\"result\":{\"isError\":true,\"content\":[{\"text\":\"reviewed content is stale: poisoned\"},{\"text\":{\"toString\":null}}]}}" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Malformed MCP response/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    expect(approveCalls).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4981715911 (PR #385), drift half: the local-feedback fence suppresses
  // the BANNER for an older investigation, not the acceptance signal — a
  // definitive 4xx on A's submission releases A's retained card's latch
  // with NO banner surfacing in B's conversation.
  it("IT-CONSOLE-APPROVAL-DECISION-009: a definitive 4xx under drift releases A's retained card — and never banners in B", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: unknown[][] = [];
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: `rr-fences-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      if (rrId === "rr-fences-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());

    // B takes over mid-decision.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's submission settles with a definitive pre-execution 4xx (404 here
    // doubles as the session-expiry code: callTool treats it as
    // session-not-initialized, i.e. the backend rejected BEFORE the tool
    // ran — provably nothing recorded): A's retained card releases its
    // latch; NO banner surfaces for B.
    await act(async () => {
      resolveApprove?.({ error: { code: 404, message: "HTTP 404: Not Found" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
    expect(screen.queryByText(/HTTP 404/i)).not.toBeInTheDocument();
    expect(approveCalls).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3. CodeRabbit 4981715911 (PR #385),
  // the fence's OTHER arm: an unknown-outcome 5xx under drift keeps A's
  // retained card latched — the proxy may have returned 502 AFTER the
  // backend recorded the approve.
  it("IT-CONSOLE-APPROVAL-DECISION-010: an unknown-outcome 5xx under drift keeps A's retained card latched", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: unknown[][] = [];
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: `rr-fences-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      if (rrId === "rr-fences-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());

    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // 5xx under drift: unknown outcome — the latch is KEPT (no re-fire
    // window on a possibly-recorded approve), no banner in B.
    await act(async () => {
      resolveApprove?.({ error: { code: 502, message: "HTTP 502: Bad Gateway" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    expect(screen.queryByText(/HTTP 502/i)).not.toBeInTheDocument();
    expect(approveCalls).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4981715923 (PR #385): a stale-token binding denial whose re-read FAILS
  // must invalidate the binding on BOTH the cache and the CARD — the retry
  // (Decline, discharging the finding's "apply to both handlers" clause
  // via the shared dispatch path) re-reads and NEVER re-sends the token
  // the backend just rejected.
  it("IT-CONSOLE-APPROVAL-DECISION-011: a failed binding re-read strips the card's stale token — the retry re-reads instead of re-sending it", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: Array<Record<string, unknown>> = [];
    let reads = 0;
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads += 1;
        // Only the initial status-path read carries a token; every
        // click-driven refresh FAILS.
        return reads === 1
          ? Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)))
          : Promise.resolve({ error: { code: -32000, message: "Tool call failed" } });
      }
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest[0] as Record<string, unknown>);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // Approve with the card's token v1: the backend rejects it as a
    // reviewed-content denial; the re-read fails, so the CARD token is
    // stripped too — the card re-enables with the honest notice.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    await act(async () => {
      resolveApprove?.({ error: { code: -32000, message: "invalid input: reviewed content is stale: this request changed after it was read" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/could not be re-read/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    expect(approveCalls).toHaveLength(1);
    expect(approveCalls[0]).toMatchObject({ review_token: "v1:" + "aa".repeat(32) });

    // The retry (Decline) must NOT re-send v1: the stripped card routes it
    // through the missing-token branch for a fresh (failing) read.
    const readsBeforeRetry = reads;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(reads).toBeGreaterThan(readsBeforeRetry));
    expect(approveCalls).toHaveLength(1);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4982606523 (PR #385): a LATE status-path fetch resolving after a
  // stale-binding denial must never land its token in the cache — the
  // cache write now happens only together with the card content it
  // describes, and the strip clears the cache under both keys. Reachable
  // shape (per plan review): the FIRST status fetch errors (releasing the
  // fetch latch), the SSE artifact renders the card with token v1, a
  // replayed status fetch stays pending with a v2 payload, the denial
  // settles with a failed re-read, and only THEN does the replay resolve
  // — the retry must re-read, never send v2.
  it("IT-CONSOLE-APPROVAL-DECISION-013 (#406): a stale-binding denial strips the side card's token — the re-read replaces card+cache TOGETHER and the retry binds to the displayed content", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let resolveRefreshRead: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const approveCalls: Array<Record<string, unknown>> = [];
    let reads = 0;
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads += 1;
        if (reads === 1) {
          // Status fetch #1 succeeds and renders the side card with token v1.
          return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
        }
        if (reads === 2) {
          // The denial's binding re-read stays pending (it carries the v2
          // content that must replace the stripped card).
          return new Promise((resolve) => { resolveRefreshRead = resolve; });
        }
        return Promise.resolve({ error: { code: -32000, message: "Tool call failed" } });
      }
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest[0] as Record<string, unknown>);
        return new Promise((resolve) => { resolveApprove = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      // Starts status fetch #1 (renders the card with token v1).
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    // The permission-gated side card renders from the verified read;
    // the transcript carries only the inert marker.
    await waitFor(() => expect(screen.getByTestId("approval-side-card")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument());

    // Approve with the READ's token v1: stale-binding denial. The strip
    // removes the card token and clears the cache; the re-read (fetch #2)
    // starts and stays pending.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    expect(approveCalls[0]).toMatchObject({ review_token: "v1:" + "aa".repeat(32) });
    await act(async () => {
      resolveApprove?.({ error: { code: -32000, message: "invalid input: reviewed content is stale: this request changed after it was read" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveRefreshRead).toBeDefined());
    // While the re-read is in flight the decision stays latched (nothing
    // was recorded; the pending guard holds the RAR).
    expect(approveCalls).toHaveLength(1);

    // The re-read resolves with the v2 payload. The side card and
    // the token cache are written TOGETHER (the cache can never hold a
    // binding the reviewer is not looking at) — the card is replaced with
    // the v2 content the next decision will bind to. The refusal provably
    // recorded nothing, so the latch releases and the card is decidable.
    await act(async () => {
      resolveRefreshRead?.({
        result: parseApprovalToolResult({
          name: "kubernaut-system/rar-fences",
          reason: "Rollback requires approval (v2)",
          confidence: 0.9,
          confidenceLevel: "High",
          requiredBy: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          review_token: "v2:" + "bb".repeat(32),
        }),
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Rollback requires approval \(v2\)/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // The retry (Decline) binds to the DISPLAYED v2 content — never the
    // stripped v1 — and needs no further read.
    const readsBeforeRetry = reads;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(approveCalls).toHaveLength(2));
    expect(approveCalls[1]).toMatchObject({ review_token: "v2:" + "bb".repeat(32) });
    expect(reads).toBe(readsBeforeRetry);
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. CodeRabbit
  // 4981715933 (PR #385): the recovery notice ("No decision was sent…")
  // is cleared by the SAME RAR's later SUCCESS (the banner must not linger
  // beside the resolution), and the clear is prefix-gated so an UNRELATED
  // error that replaced the notice survives it.
  it("IT-CONSOLE-APPROVAL-DECISION-012: a success clears its own recovery notice — an unrelated error survives the clear", async () => {
    let streamOpts: Parameters<typeof streamA2A>[1] | undefined;
    let reads = 0;
    let approveSucceeds = false;
    const approveCalls: unknown[][] = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads += 1;
        // First read (status path) is tokenless; the click-driven re-read
        // supplies the binding; reads after that keep it.
        return Promise.resolve(approvalDetailPayload(reads === 1 ? undefined : "v1:" + "aa".repeat(32)));
      }
      if (toolName === "kubernaut_approve") {
        approveCalls.push(rest);
        return Promise.resolve(approveSucceeds
          ? { result: { status: "recorded" } }
          : { error: { code: -32000, message: "unexpected approve" } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streamOpts = opts;
      opts.onEvent?.({
        kind: "status-update",
        taskId: "task-1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-fences-1", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-fences" });
    });

    // Leg 1 (happy clear): tokenless refusal sets the recovery notice…
    const first = renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate redis" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/No decision was sent/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // …the re-read supplied a binding, so the retry SUCCEEDS: the notice
    // is cleared and the resolution shows.
    approveSucceeds = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Approved", { selector: "small" })).toBeInTheDocument());
    expect(screen.queryByText(/No decision was sent/i)).not.toBeInTheDocument();

    // Leg 2 (unrelated error survives the clear): a fresh conversation
    // where the refusal notice is REPLACED by an unrelated stream error
    // before the retry succeeds — the prefix-gated clear must remove only
    // its own notice family, never the unrelated error.
    first.unmount();
    sessionStorage.clear();
    reads = 0;
    approveSucceeds = false;
    approveCalls.length = 0;
    const second = renderChat();
    const input2 = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input2, { target: { value: "investigate redis again" } });
      fireEvent.keyDown(input2, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // Refusal notice set…
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/No decision was sent/i)).toBeInTheDocument());

    // …then REPLACED by an unrelated stream error…
    await act(async () => {
      streamOpts?.onError?.(new Error("stream disconnected mid-flight"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/stream disconnected/i)).toBeInTheDocument());

    // …and the retry SUCCEEDS: the resolution shows, the unrelated error
    // SURVIVES the success clear, and no recovery notice returns.
    approveSucceeds = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Approved", { selector: "small" })).toBeInTheDocument());
    expect(screen.getByText(/stream disconnected/i)).toBeInTheDocument();
    expect(screen.queryByText(/No decision was sent/i)).not.toBeInTheDocument();
    expect(approveCalls).toHaveLength(1);
    second.unmount();
  });
});
