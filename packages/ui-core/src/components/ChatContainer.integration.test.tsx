/**
 * Chat Integration Tests
 *
 * These tests exercise the full production dispatch path: owner/presenter -> useChat -> streamA2A ->
 * AgentBubble -> {ThinkingPanel, RCACard, AgentCTA, WorkflowCards}.
 *
 * They prove wiring completeness per the Pyramid Invariant (IT proves wiring).
 *
 * #294 (ADR-011): the suite mounts the production page-memory owner/presenter
 * pair (the retired standalone ChatContainer entry persisted to tab-global
 * sessionStorage instead).
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import type { StatusSubscribeOptions } from "../lib/a2a-status-client";
import { _resetSession } from "../lib/mcp-client";
import { ConfigContext } from "../providers/config";
import { setShowRawThinking } from "../lib/preferences";

const ChatSurfaceFixture = () => (
  <PageLifetimeChatOwnerProvider>
    <ChatPresenter />
  </PageLifetimeChatOwnerProvider>
);

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string) => ({
    task: { message: { role: "user", parts: [{ kind: "text", text: _text }] } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(async () => {}),
}));

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("Chat Integration", () => {
  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockSubscribeStatus.mockImplementation(async () => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    // Restore any fetch stub a cell installed — a failed
    // assertion before a cell's own cleanup must not leak the mock.
    vi.unstubAllGlobals();
  });

  function setupFullJourneyStream() {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      onError?: (err: Error) => void;
      signal?: AbortSignal;
    }) => {
      const { onEvent, onComplete } = opts;
      const taskId = "mock-task-1";
      const contextId = "mock-ctx-1";

      // Preflight
      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Analyzing..." }] } },
        metadata: { type: "preflight" },
      });

      // Tool call
      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "kubectl_previous_logs Pod/web-frontend-c8dc85956-qm7hq" }] } },
        metadata: { type: "tool_call" },
      });

      // Reasoning
      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Container failing due to invalid config file." }] } },
        metadata: { type: "reasoning" },
      });

      // investigation_summary artifact (#1408 contract: single combined artifact)
      onEvent?.({
        kind: "artifact-update",
        taskId,
        contextId,
        artifact: {
          artifactId: "inv-summary-1",
          parts: [{
            kind: "data",
            data: {
              session_id: "sess-1",
              rr_id: "rr-demo-webui-001",
              signal_name: "KubePodCrashLooping",
              summary: "ConfigMap app-config contains an invalid directive. In-cluster patches won't persist -- ArgoCD selfHeal will revert them.",
              rca: {
                severity: "critical",
                confidence: 0.95,
                causal_chain: [
                  "Signal: Pod web-frontend in CrashLoopBackOff (4 restarts, exit code 1)",
                  "Why? ConfigMap app-config contains 'invalid_directive: true'",
                  "Root cause: Bad commit synced via ArgoCD with selfHeal:true",
                ],
                target: "demo-webui/app-config",
                tool_calls_count: 19,
                llm_turns: 17,
                prompt_tokens: 1200,
                completion_tokens: 450,
                total_tokens: 1650,
              },
              options: [
                {
                  workflow_id: "git-revert-v2",
                  name: "git-revert-v2",
                  description: "Reverts the most recent commit.",
                  risk: "low",
                  recommended: true,
                  parameters: {
                    TARGET_RESOURCE_NAMESPACE: "demo-webui",
                    TARGET_RESOURCE_KIND: "v1/ConfigMap",
                    TARGET_RESOURCE_NAME: "app-config",
                  },
                },
                {
                  workflow_id: "patch-configuration-v1",
                  name: "patch-configuration-v1",
                  description: "Patches ConfigMap directly in the cluster.",
                  risk: "high",
                  recommended: false,
                  ruled_out_reason: "selfHeal:true will revert in-cluster patches",
                },
              ],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });

      onComplete?.();
    });
  }

  /**
   * IT-CONSOLE-JOURNEY-001 through IT-CONSOLE-JOURNEY-008
   * FedRAMP Controls: IR-4 (Incident Handling), AU-2 (Audit Events), SC-5 (DoS Protection)
   */
  it("IT-CONSOLE-RCA-127-001: renders final cumulative metrics through production dispatch path", async () => {
    setupFullJourneyStream();
    // #294: the page owner's raw-thinking preference defaults off and is
    // switched on via its env-gated header toggle, not the module seam.
    vi.stubEnv("VITE_SHOW_RAW_THINKING_TOGGLE", "true");
    try {
      render(<ChatSurfaceFixture />);
      fireEvent.click(screen.getByRole("button", { name: "Show raw thinking" }));

    // Send investigation message (AU-10: audit event generation)
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // User bubble appears
    expect(screen.getByText("Investigate this alert")).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-002: ThinkingPanel renders (AU-2: investigation visibility)
    await waitFor(() => {
      expect(screen.getByText("Analyzing...")).toBeInTheDocument();
    });

    // Tool calls appear in thinking panel (IR-4: investigation trail)
    expect(screen.getByText(/kubectl_previous_logs/)).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-003: RCA Card renders after decision (IR-4)
    await waitFor(() => {
      expect(screen.getByText("Root Cause Analysis")).toBeInTheDocument();
      expect(screen.getByTestId("rca-metadata")).toHaveTextContent("Tokens: 1,650 (1,200 in / 450 out)");
      expect(screen.getByTestId("rca-metadata")).not.toHaveTextContent(/RR:/);
    });

    // Severity badge
    expect(screen.getByText("critical")).toBeInTheDocument();

    // Causal chain entries
    expect(screen.getByText(/Pod web-frontend in CrashLoopBackOff/)).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-004: RCA summary contains recommendation (IR-5)
    expect(screen.getByText(/In-cluster patches won't persist/)).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-001: PhaseIndicator remains "Investigating" during workflow discovery
    expect(screen.getByText("Investigating")).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-005: WorkflowCards render (SC-5)
    expect(screen.getByTestId("workflow-card-git-revert-v2")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-card-patch-configuration-v1")).toBeInTheDocument();

    // Recommended card has parameters
    expect(screen.getByText(/TARGET_RESOURCE_NAMESPACE=demo-webui/)).toBeInTheDocument();

    // Ruled out card shows description
    expect(screen.getByText(/Patches ConfigMap directly in the cluster/)).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-007: Execute button is visible, click to start countdown (SC-5)
    const executeButton = screen.getByRole("button", { name: /execute/i });
    expect(executeButton).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(executeButton);
    });
    expect(screen.getByText(/Executing in \d+s/)).toBeInTheDocument();

    // IT-CONSOLE-JOURNEY-008: Cancel stops countdown (SC-5: execution guard)
    const cancelButton = screen.getByLabelText("Cancel execution");
    await act(async () => {
      fireEvent.click(cancelButton);
    });

    // After cancel, countdown text should disappear
    await waitFor(() => {
      expect(screen.queryByText(/Executing in \d+s/)).not.toBeInTheDocument();
    });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("IT-CONSOLE-RCA-SCROLL-001: anchors the viewport at a newly presented RCA while workflow discovery is pending", async () => {
    vi.useRealTimers();
    let emitEvent: ((event: unknown) => void) | undefined;
    let releaseStream!: () => void;
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
      emitEvent = opts.onEvent;
      await new Promise<void>((resolve) => { releaseStream = resolve; });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    fireEvent.change(input, { target: { value: "Investigate this alert" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(emitEvent).toBeDefined());

    await act(async () => {
      emitEvent?.({
        kind: "status-update",
        taskId: "task-rca-scroll",
        contextId: "ctx-rca-scroll",
        status: {
          state: "input-required",
          message: {
            role: "agent",
            parts: [{ kind: "text", text: JSON.stringify({
              summary: "The workload is failing because its memory limit is too low.",
              rca: {
                severity: "high",
                confidence: 0.9,
                target: "Deployment/worker",
                causal_chain: ["Memory limit exceeded"],
                tool_calls_count: 5,
                llm_turns: 3,
              },
            }) }],
          },
        },
        metadata: { type: "decision", rr_id: "rr-rca-scroll" },
        final: true,
      });
    });

    expect(await screen.findByText("Root Cause Analysis")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-discovery-pending")).toBeInTheDocument();
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });

    releaseStream();
  });

  it("IT-CONSOLE-CHAT-SCROLL-002: keyboard submit re-anchors after the user scrolls up", async () => {
    const scrollToMock = vi.fn();
    Element.prototype.scrollTo = scrollToMock;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const main = screen.getByRole("log");
    Object.defineProperty(main, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(main, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(main, "scrollTop", { configurable: true, value: 0, writable: true });

    // Let the initial programmatic scroll guard expire, then simulate a user
    // scrolling away from the live edge before submitting with Enter.
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.scroll(main);
    scrollToMock.mockClear();

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "follow up" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(50);
    });

    expect(scrollToMock).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" });
  });

  it("IT-CONSOLE-RCA-127-002: renders metrics and escape hatches for options: []", async () => {
    vi.useRealTimers();
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "task-127-002",
        contextId: "ctx-127-002",
        artifact: {
          artifactId: "artifact-127-002",
          parts: [{
            kind: "data",
            data: {
              type: "investigation_summary",
              schema_version: "1.0",
              rr_id: "rr-127-002",
              summary: "No matching remediation workflow was found.",
              rca: {
                severity: "warning",
                confidence: 0.82,
                target: "Deployment/worker",
                causal_chain: ["Resource is healthy"],
                tool_calls_count: 4,
                llm_turns: 2,
                prompt_tokens: 100,
                completion_tokens: 25,
                total_tokens: 125,
              },
              options: [],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("rca-metadata")).toHaveTextContent("Tokens: 125 (100 in / 25 out)");
    });
    expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
  });

  /**
   * IT-CONSOLE-REASONING-001: reasoning_content wiring completeness
   * FedRAMP Controls: AU-2/AU-3 (Audit Events), IR-4 (Incident Handling)
   *
   * BR-AI-086 / #1634, #1635: captured LLM reasoning content must reach the
   * operator through the full production dispatch path (ChatContainer ->
   * useChat -> AgentBubble -> ThinkingPanel), visually distinguished from
   * plain orchestration narration. Per the Pyramid Invariant, UT coverage of
   * useChat.ts and ThinkingPanel.tsx in isolation is not sufficient — this
   * proves the wiring point between those two units is actually connected.
   */
  it("IT-CONSOLE-REASONING-001 [AU-2/AU-3, IR-4]: reasoning_content streams through the full dispatch path and renders with the 'Reasoning' label", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const { onEvent, onComplete } = opts;
      const taskId = "mock-task-reasoning-1";
      const contextId = "mock-ctx-reasoning-1";

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Checking pod status..." }] } },
        metadata: { type: "reasoning" },
      });

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: {
          state: "working",
          message: { role: "agent", parts: [{ kind: "text", text: "Memory usage climbed steadily before the OOMKill, consistent with a slow leak." }] },
        },
        metadata: { type: "reasoning_content" },
      });

      onComplete?.();
    });

    // #170/#294: the page-memory owner keeps raw thinking off by default and
    // switches it on via its header toggle (env-gated), not the module-seam
    // preference the retired legacy owner read.
    vi.stubEnv("VITE_SHOW_RAW_THINKING_TOGGLE", "true");
    try {
      render(<ChatSurfaceFixture />);
      fireEvent.click(screen.getByRole("button", { name: "Show raw thinking" }));

      const input = screen.getByRole("textbox", { name: /type your message/i });
      await act(async () => {
        fireEvent.change(input, { target: { value: "Why did the pod restart?" } });
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
        vi.advanceTimersByTime(100);
      });

      await waitFor(() => {
        expect(screen.getByText("Checking pod status...")).toBeInTheDocument();
      });

      // Genuine captured reasoning reaches the DOM visually distinguished from narration
      const reasoningText = screen.getByText("Memory usage climbed steadily before the OOMKill, consistent with a slow leak.");
      expect(screen.getByText("Reasoning")).toBeInTheDocument();
      expect(reasoningText.closest(".kn-reasoning-content")).not.toBeNull();

      // Plain narration is NOT wrapped in the reasoning_content styling class
      const narrationText = screen.getByText("Checking pod status...");
      expect(narrationText.closest(".kn-reasoning-content")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /**
   * IT-CONSOLE-REASONING-002: redaction-aware placeholder wiring completeness
   * FedRAMP Controls: AU-3 (Audit Content), IR-4 (Incident Handling)
   *
   * kubernaut-console#32 / upstream kubernaut#1716 (contract signed off):
   * a redacted turn reuses the same reasoning_content SSE channel with
   * metadata.redacted=true and always-empty text. Per the Pyramid Invariant,
   * UT coverage of useChat.ts and ThinkingPanel.tsx in isolation is not
   * sufficient — this proves the redacted signal actually reaches the DOM
   * through the full production dispatch path.
   */
  it("IT-CONSOLE-REASONING-002 [AU-3, IR-4]: redacted reasoning_content streams through the full dispatch path and renders the placeholder", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const { onEvent, onComplete } = opts;

      onEvent?.({
        kind: "status-update",
        taskId: "mock-task-redacted-1",
        contextId: "mock-ctx-redacted-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "" }] } },
        metadata: { type: "reasoning_content", redacted: true },
      });

      onComplete?.();
    });

    vi.stubEnv("VITE_SHOW_RAW_THINKING_TOGGLE", "true");
    try {
      render(<ChatSurfaceFixture />);
      fireEvent.click(screen.getByRole("button", { name: "Show raw thinking" }));

      const input = screen.getByRole("textbox", { name: /type your message/i });
      await act(async () => {
        fireEvent.change(input, { target: { value: "Why did the pod restart?" } });
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
        vi.advanceTimersByTime(100);
      });

      await waitFor(() => {
        const thinkingBody = screen.getByTestId("thinking-body");
        expect(thinkingBody).toHaveTextContent("Reasoning hidden by provider");
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /**
   * IT-CONSOLE-JOURNEY-006: ExecutionProgress renders after workflow execution
   * FedRAMP Control: IR-4 (Incident Handling - remediation tracking)
   */
  it("renders execution progress when remediation is triggered", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);

    // Send a remediation trigger message
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Use git-revert-v2" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Now simulate execution progress coming from a second stream
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const taskId = "mock-task-2";
      const contextId = "mock-ctx-2";

      opts.onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: {
          state: "working",
          message: {
            role: "agent",
            parts: [{
              kind: "text",
              text: JSON.stringify({
                steps: [
                  { id: "s1", label: "Cloning GitOps repository", state: "running" },
                  { id: "s2", label: "Reverting commit caa704e8", state: "pending" },
                ],
                completed: false,
              }),
            }],
          },
        },
        metadata: { type: "output", rr_id: "rr-mock-exec", phase: "Executing" },
      });
      opts.onComplete?.();
    });

    // Advance past rate limiter
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Send a second message to trigger the execution stream
    await act(async () => {
      fireEvent.change(input, { target: { value: "Execute now" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // IT-CONSOLE-JOURNEY-006: Phase status reflects execution via PhaseIndicator
    await waitFor(() => {
      expect(screen.getByTestId("phase-indicator")).toBeInTheDocument();
    });
  });

  /**
   * IT-CONSOLE-VERIFY-WIRING-001: VerificationTimer wiring completeness
   * FedRAMP Controls: IR-4 (Incident Handling — remediation verification tracking), AU-2 (Audit Events)
   *
   * Per the Pyramid Invariant: VerificationTimer.tsx and useChat.ts's
   * stabilization_window parsing each previously had UT-only coverage
   * (rendered/asserted in isolation) — nothing proved AgentBubble actually
   * renders VerificationTimer when a real "Verifying" execution_progress
   * artifact flows through the full production dispatch path. This closes
   * that wiring gap.
   */
  it("IT-CONSOLE-VERIFY-WIRING-001 [IR-4, AU-2]: Verifying execution_progress artifact renders VerificationTimer through the full dispatch path", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "mock-task-verify-1",
        contextId: "mock-ctx-verify-1",
        artifact: {
          artifactId: "progress-verify-1",
          parts: [{
            kind: "data",
            data: {
              type: "execution_progress",
              schema_version: "1.0",
              rr_name: "rr-verify-001",
              current_phase: "Verifying",
              started_at: "2026-06-11T10:00:00Z",
            },
            mediaType: "application/json",
          }],
          metadata: { type: "execution_progress", stabilization_window: "60s" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Execute git-revert-v2" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByTestId("verification-timer")).toBeInTheDocument();
    });

    expect(screen.getByText("Verifying stability")).toBeInTheDocument();
  });

  /**
   * B2: Error/Reconnect IT
   * FedRAMP Control: SI-17 (Fail-Safe Procedures)
   */
  it("renders error banner when streamA2A calls onError", async () => {
    vi.useRealTimers();

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      onError?: (err: Error) => void;
    }) => {
      opts.onError?.(new Error("SSE connection reset"));
    });

    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    // SI-17: Error state is surfaced to operator
    await waitFor(() => {
      expect(screen.getByText("SSE connection reset")).toBeInTheDocument();
    });
  });

  /**
   * B2: Reconnecting status IT
   * FedRAMP Control: SI-17 (Fail-Safe Procedures)
   */
  it("SI-17: chat stream reconnecting does NOT show Reconnecting in header (status stream owns banner)", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      onError?: (err: Error) => void;
      onReconnecting?: (attempt: number) => void;
    }) => {
      opts.onReconnecting?.(1);
    });

    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    expect(screen.queryByText("Reconnecting...")).not.toBeInTheDocument();
  });

  /**
   * B2: Cancel stream IT
   * FedRAMP Control: SC-5 (DoS Protection - operator can halt runaway streams)
   */
  it("cancel stops streaming and hides stop button", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      signal?: AbortSignal;
    }) => {
      return new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => {
          opts.onComplete?.();
          resolve();
        });
      });
    });

    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Stop button should be visible while streaming
    const stopButton = screen.getByRole("button", { name: /stop/i });
    expect(stopButton).toBeInTheDocument();

    // SC-5: Operator can cancel
    await act(async () => {
      fireEvent.click(stopButton);
      vi.advanceTimersByTime(100);
    });

    // Stop button disappears, send button returns
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /send/i })).toBeInTheDocument();
    });
  });

  /**
   * B3: Rate limit IT
   * FedRAMP Control: SC-5 (DoS Protection - double-submit protection)
   */
  it("rejects double-submit within 500ms resulting in only one user bubble", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onComplete?: () => void;
    }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });

    // First submit
    await act(async () => {
      fireEvent.change(input, { target: { value: "First message" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Second submit within 500ms -- should be rejected
    await act(async () => {
      fireEvent.change(input, { target: { value: "Second message" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Only one user message should appear
    const userBubbles = screen.getAllByText("First message");
    expect(userBubbles.length).toBe(1);
    // A rate-limited (pre-dispatch) rejection now
    // RESTORES the draft instead of silently discarding it — the second
    // message lives in the composer (toHaveValue), never as a chat bubble
    // (in jsdom queryByText DOES match the textarea, so the bubble check
    // excludes the composer element).
    expect(screen.queryAllByText("Second message").filter((el) => el.tagName !== "TEXTAREA")).toHaveLength(0);
    expect(input).toHaveValue("Second message");
  });

  /**
   * B4: Page-memory owner IT (#294: the legacy sessionStorage transcript
   * persistence retired with the standalone chat path; ADR-011).
   * FedRAMP Control: AU-10 / session isolation — an owner swap must not
   * surface the previous conversation, and no transcript may spill into
   * browser storage.
   */
  it("a re-mounted page owner starts a fresh conversation and never persists to browser storage", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Agent reply persisted" }] },
        append: true,
      });
      opts.onComplete?.();
    });

    const { unmount } = render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Persistent message" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Verify initial render
    await waitFor(() => {
      expect(screen.getByText("Persistent message")).toBeInTheDocument();
      expect(screen.getByText("Agent reply persisted")).toBeInTheDocument();
    });

    // Unmount and re-mount: the page-memory owner starts fresh (#170), and
    // nothing leaked into the retired tab-global keys.
    unmount();
    mockStreamA2A.mockImplementation(async () => {});
    render(<ChatSurfaceFixture />);

    await waitFor(() => {
      expect(screen.queryByText("Persistent message")).not.toBeInTheDocument();
      expect(screen.queryByText("Agent reply persisted")).not.toBeInTheDocument();
    });
    for (const key of ["kubernaut-console-messages", "kubernaut-console-context", "kubernaut-pending-context", "kubernaut-console-phase", "kubernaut-console-workflow-resolved"]) {
      expect(sessionStorage.getItem(key)).toBeNull();
    }
  });

  // AC-6/IR-4: Approval side-card wiring — the #406 split. The transcript
  // carries ONLY the reference marker; the permission-gated side card is fed
  // by the authoritative kubernaut_get_approval_request read (status path),
  // and the decision binds to the FETCHED review_token (kubernaut#2760).
  /**
   * #406 driver: the SSE stream delivers the live RR identity, the status
   * subscription replays AwaitingApproval + approval_request_name, and the
   * fetch mock answers kubernaut_get_approval_request with the RAR payload
   * (the read the side card and the decision binding come from).
   */
  function setupStatusDrivenApproval(opts: {
    rrId: string;
    rarName: string;
    reviewToken: string;
    reason?: string;
    confidenceLevel?: string;
    // Default: a success envelope for every other /mcp call (handshake,
    // kubernaut_approve, notifications).
    otherCall?: (body: { method?: string; params?: { name?: string }; id?: number }) => Response;
  }) {
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, o: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      o.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Analyzing..." }] } },
        metadata: { rr_id: opts.rrId },
      });
      o.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, statusOpts: {
      onPhaseChange?: (phase: string, metadata: unknown) => void;
    }) => {
      statusOpts.onPhaseChange?.("AwaitingApproval", { approval_request_name: opts.rarName });
    });
    // Echo the request's own id (the sibling branch above does): a
    // hardcoded id desyncs any handshake/notification response from its
    // request.
    const generic = opts.otherCall ?? ((body: { id?: number }) => new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { content: [{ type: "text", text: "ok" }] } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ));
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: { name?: string }; id?: number };
      if (body.method === "tools/call" && body.params?.name === "kubernaut_get_approval_request") {
        return Promise.resolve(new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify({
              metadata: { name: opts.rarName, namespace: "kubernaut-system" },
              confidence: 0.85,
              confidence_level: opts.confidenceLevel ?? "High",
              reason: opts.reason ?? "Production namespace requires approval",
              requiredBy: new Date(Date.now() + 3600_000).toISOString(),
              review_token: opts.reviewToken,
            }) }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ));
      }
      return generic(body);
    });
    // Stub the global (restored by the file's
    // afterEach via vi.unstubAllGlobals) instead of vi.spyOn, so a failed
    // assertion mid-cell can never leak the mock into sibling cells.
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    return fetchMock;
  }

  it("IT-CONSOLE-APPROVAL-001 (#406): the status path renders the transcript marker + permission-gated side card and sends silent approve via MCP (no A2A follow-up)", async () => {
    const reviewToken = `v1:${"1f".repeat(32)}`;
    const fetchMock = setupStatusDrivenApproval({ rrId: "rr-drift-xyz", rarName: "rar-rr-drift-xyz", reviewToken });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // #406: the transcript carries ONLY the inert reference marker…
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
      expect(screen.getByText("rar-rr-drift-xyz")).toBeInTheDocument();
    });
    // …and the side card (fed by the verified read) carries the decision
    // surface with the READ's content.
    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
      expect(screen.getByText(/Production namespace requires approval/)).toBeInTheDocument();
    });

    // Click Approve — triggers the MCP call then local confirmation (no A2A follow-up)
    const approveBtn = screen.getByRole("button", { name: /approve/i });
    fireEvent.click(approveBtn);
    await act(async () => { vi.advanceTimersByTime(600); });
    await act(async () => { vi.advanceTimersByTime(600); });

    // The decision forwarded the FETCHED reviewed-content binding — the
    // read the reviewer saw (kubernaut#2760), never a stream-supplied token.
    // The probe waits — the MCP round-trip resolves
    // asynchronously past the two timer advances.
    let approveCall: { params?: { name?: string; arguments?: Record<string, unknown> } } | undefined;
    await waitFor(() => {
      approveCall = fetchMock.mock.calls.map((c) => {
        const body = JSON.parse(String((c[1] as RequestInit).body)) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        return body;
      }).find((b) => b.method === "tools/call" && b.params?.name === "kubernaut_approve");
      expect(approveCall).toBeDefined();
    });
    expect(approveCall!.params!.arguments!.review_token).toBe(reviewToken);
    // Verify no user bubble with "Approve rar-..." (silent)
    expect(screen.queryByText("Approve rar-rr-drift-xyz")).not.toBeInTheDocument();
    // Resolution shown on the marker (single source)
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument();
    });
    // No follow-up stream opened
    expect(mockStreamA2A).toHaveBeenCalledTimes(1);
  });

  // #406: the live SSE approval_request artifact alone (no AwaitingApproval
  // status metadata) renders ONLY the marker — no side card, no action
  // surface (named plan residual §1 row 2: the status path is the pickup
  // contract; the payload's review_token is no longer actionable).
  it("IT-CONSOLE-406-001: a live approval_request event with no status metadata yields the marker only — no side card, no dispatch", async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ));
    vi.stubGlobal("fetch", fetchSpy as unknown as typeof fetch);

    mockStreamA2A.mockImplementationOnce(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
            name: "rar-sse-only",
            review_token: `v1:${"aa".repeat(32)}`,
            confidence: 0.9,
            confidenceLevel: "High",
            reason: "SSE-only",
            requiredBy: new Date(Date.now() + 3600_000).toISOString(),
          }) }] },
        },
        metadata: { type: "approval_request" },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
      expect(screen.getByText("rar-sse-only")).toBeInTheDocument();
    });
    // Settle before the negative assertions: a deferred read (a debounced
    // effect after the marker renders) must not slip past a transient
    // check.
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    // No action surface of any kind; no approval read was even attempted.
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
    const rarRead = fetchSpy.mock.calls.some((c) => {
      if (c[0] !== "/mcp") return false;
      const body = JSON.parse(String((c[1] as RequestInit).body)) as { params?: { name?: string } };
      return body.params?.name === "kubernaut_get_approval_request" || body.params?.name === "kubernaut_approve";
    });
    expect(rarRead).toBe(false);
  });

  // #406 adversarial fixture (AC1): a MALFORMED approval_request artifact
  // followed by a VALID one in the SAME turn — the malformed payload must
  // surface its error without poisoning the turn: the subsequent valid
  // artifact still renders its marker (the malformed branch's early return
  // must not latch the turn into a no-more-artifacts state), and the turn
  // carries exactly ONE marker for the valid RAR. AU-2/AU-3: the operator
  // visibly learns the first payload was bad (SI-10) while the durable
  // transcript fact for the valid request still lands.
  it("IT-CONSOLE-406-081: a malformed-then-valid approval_request sequence surfaces the error AND still renders the valid marker", async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ));
    vi.stubGlobal("fetch", fetchSpy as unknown as typeof fetch);

    const approvalEvent = (text: string) => ({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: {
        state: "working",
        message: { role: "agent", parts: [{ kind: "text", text }] },
      },
      metadata: { type: "approval_request" },
    });
    mockStreamA2A.mockImplementationOnce(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      // First artifact: JSON-valid but wrong shape (no name).
      opts.onEvent?.(approvalEvent(JSON.stringify({ notAnApprovalRequest: true })));
      // Second artifact: valid — the marker's ref is the payload's name.
      opts.onEvent?.(approvalEvent(JSON.stringify({ name: "rar-after-malformed" })));
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // The malformed payload's error is visible (never silently swallowed).
    await waitFor(() => {
      expect(screen.getByText(/malformed approval request/i)).toBeInTheDocument();
    });
    // The VALID payload's marker still rendered — exactly one, keyed to the
    // valid RAR's name.
    await waitFor(() => {
      expect(screen.getAllByTestId("approval-ref-marker")).toHaveLength(1);
      expect(screen.getByText("rar-after-malformed")).toBeInTheDocument();
    });
    // Settle before the negatives: an SSE-only turn never schedules an
    // approval read, and the settle proves no timer-scheduled side card
    // lands after the check.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
  });

  // AU-2/SI-4: InvestigationContext banner wiring — proves RR ID flows from
  // investigation_summary artifact through useChat to the rendered banner
  it("IT-CONSOLE-CTX-001: AU-2 — investigation_summary artifact populates context banner with RR ID", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-summary-it",
          parts: [{
            kind: "data",
            data: {
              session_id: "sess-it-001",
              rr_id: "rr-9e1b7bf4140b-ed9f1796",
              signal_name: "KubePodCrashLooping",
              summary: "ConfigMap invalid directive",
              rca: {
                severity: "critical",
                confidence: 0.95,
                target: "demo-webui/app-config",
                causal_chain: ["Bad config"],
                tool_calls_count: 5,
                llm_turns: 3,
              },
              options: [],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      const ctxBanner = screen.getByTestId("investigation-context");
      expect(ctxBanner).toHaveTextContent("rr-9e1b7bf4140b-ed9f1796");
      expect(ctxBanner).toHaveTextContent("KubePodCrashLooping");
      expect(ctxBanner).toHaveTextContent("demo-webui");
    });
  });

  // AU-3, SI-4: Fleet cluster_id propagation into context banner (#35,
  // upstream #1409/#1653) — proves end-to-end wiring from SSE artifact
  // payload through useChat to the rendered InvestigationContext banner.
  it("IT-CONSOLE-CTX-002: investigation_summary artifact carrying cluster_id populates context banner with Cluster field", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-summary-cluster-it",
          parts: [{
            kind: "data",
            data: {
              session_id: "sess-it-002",
              rr_id: "rr-cluster-it-002",
              signal_name: "KubePodCrashLooping",
              cluster_id: "cluster-fleet-east",
              summary: "ConfigMap invalid directive",
              rca: {
                severity: "critical",
                confidence: 0.95,
                target: "demo-webui/app-config",
                causal_chain: ["Bad config"],
                tool_calls_count: 5,
                llm_turns: 3,
              },
              options: [],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      const ctxBanner = screen.getByTestId("investigation-context");
      expect(ctxBanner).toHaveTextContent("Cluster");
      expect(ctxBanner).toHaveTextContent("cluster-fleet-east");
    });
  });

  it("IT-CONSOLE-CTX-003: status-update carrying cluster_id before any artifact arrives is picked up by context banner", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Starting" }] } },
        metadata: { type: "rr_update", rr_id: "rr-cluster-it-003", cluster_id: "cluster-fleet-west" },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      const ctxBanner = screen.getByTestId("investigation-context");
      expect(ctxBanner).toHaveTextContent("Cluster");
      expect(ctxBanner).toHaveTextContent("cluster-fleet-west");
    });
  });

  // CLS Prevention: Banner always rendered (zero layout shift)
  it("IT-CONSOLE-BANNER-ALWAYS-001: investigation context banner is always rendered even before investigation starts", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);

    const banner = screen.getByTestId("investigation-context");
    expect(banner).toBeInTheDocument();
    expect(banner.className).toContain("kn-context-bar");
    expect(screen.queryByTestId("phase-indicator")).not.toBeInTheDocument();
  });

  // IR-4: execution_progress artifact wiring — renders execution steps from structured artifact
  it("IT-CONSOLE-EXEC-001: renders ExecutionProgress from execution_progress artifact event", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "progress-001",
          parts: [{
            kind: "data",
            data: {
              type: "execution_progress",
              schema_version: "1.0",
              rr_name: "rr-abc123",
              current_phase: "Executing",
              started_at: "2026-06-11T10:00:00Z",
            },
            mediaType: "application/json",
          }],
          metadata: { type: "execution_progress" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "execute remediation" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getAllByText("Executing").length).toBeGreaterThan(0);
    });
  });

  it("IT-CONSOLE-UX-001: '+New' button shows confirmation modal before clearing history", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Hello" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    const newBtn = screen.getByLabelText("New conversation");
    await act(async () => {
      fireEvent.click(newBtn);
    });

    // Modal should appear
    expect(screen.getByText("Start new conversation?")).toBeInTheDocument();
    expect(screen.getByText("Current history will be cleared. This cannot be undone.")).toBeInTheDocument();

    // Cancel should dismiss modal
    const cancelBtn = screen.getByRole("button", { name: /cancel/i });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });

    expect(screen.getByText("Hello")).toBeInTheDocument();
  });

  it("IT-CONSOLE-UX-002: chat stream connection lost does NOT show retry in header (status stream owns banner)", async () => {
    mockStreamA2A.mockImplementation(async (_req, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      onError?: (err: Error) => void;
      onConnectionLost?: () => void;
      onReconnecting?: (attempt: number) => void;
      signal?: AbortSignal;
    }) => {
      opts.onConnectionLost?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    expect(screen.queryByLabelText(/connection lost/i)).not.toBeInTheDocument();
  });

  /**
   * FedRAMP AC-12/SC-7 and OWASP ASVS V3.3: signing out must terminate the
   * browser-side conversation boundary, not just navigate to OAuth2 Proxy.
   * #294 (ADR-011): the conversation lives on the page-memory session seam;
   * the retired tab-global keys must be untouched by the whole flow.
   */
  it("IT-CONSOLE-AUTH-001 [FedRAMP AC-12, SC-7; OWASP ASVS V3.3]: sign out clears the transcript and shows the Welcome state", async () => {
    const seeded: Record<string, string> = {
      "kubernaut-console-messages": JSON.stringify([
        { id: "old-message", role: "user", text: "private incident details", timestamp: 1 },
      ]),
      "kubernaut-pending-context": JSON.stringify(["old investigation"]),
      "kubernaut-console-context": "old-context",
      "kubernaut-console-phase": "complete",
      "kubernaut-console-workflow-resolved": JSON.stringify(["rr-old"]),
    };
    for (const [key, value] of Object.entries(seeded)) sessionStorage.setItem(key, value);

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-live",
        artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Private live reply" }] },
        append: true,
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    expect(screen.queryByText("private incident details")).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Private live message" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expect(screen.getByText("Private live message")).toBeInTheDocument();
      expect(screen.getByText("Private live reply")).toBeInTheDocument();
    });

    const signOut = screen.getByRole("link", { name: /sign out/i });
    signOut.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => {
      fireEvent.click(signOut);
    });

    await waitFor(() => {
      expect(screen.queryByText("Private live message")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Kubernaut Agent" })).toBeInTheDocument();
    });

    // The retired tab-global keys kept their residual values: no reader or
    // writer remains (#294), so sign-out's clear neither depends on nor
    // touches them.
    for (const [key, value] of Object.entries(seeded)) {
      expect(sessionStorage.getItem(key)).toBe(value);
    }
  });

  it("IT-CONSOLE-UX-003: MessageBar is rendered", () => {
    mockStreamA2A.mockImplementation(async () => {});

    render(<ChatSurfaceFixture />);
    const inputForm = document.querySelector(".kn-input-form");
    expect(inputForm).toBeInTheDocument();
    const textInput = screen.getByRole("textbox", { name: /type your message/i });
    expect(textInput).toBeInTheDocument();
  });

  // AC-6: Approve button triggers MCP call with correct payload (no A2A follow-up)
  it("IT-CONSOLE-MCP-001: approve button calls POST /mcp with kubernaut_approve tool", async () => {
    const reviewToken = `v1:${"01".repeat(32)}`;
    const fetchMock = setupStatusDrivenApproval({ rrId: "rr-test-001", rarName: "rar-rr-test-001", reviewToken });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // #406: the side card renders from the verified read
    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    });

    // Click Approve
    const approveBtn = screen.getByRole("button", { name: /approve/i });
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    // AC-6: Verify MCP was called (not A2A text message)
    let mcpCall: unknown[] | undefined;
    await waitFor(() => {
      mcpCall = fetchMock.mock.calls.find(c => {
        if (c[0] !== "/mcp") return false;
        const b = JSON.parse((c[1] as RequestInit).body as string);
        return b.method === "tools/call" && b.params?.name === "kubernaut_approve";
      });
      expect(mcpCall).toBeDefined();
    });
    const body = JSON.parse((mcpCall![1] as RequestInit).body as string);
    expect(body.params.name).toBe("kubernaut_approve");
    expect(body.params.arguments.rar_name).toBe("rar-rr-test-001");
    expect(body.params.arguments.decision).toBe("Approved");
    // Reason field default is decision-neutral (ApprovalCard.tsx) — it feeds
    // whichever button gets clicked, so it must never presuppose "Approved".
    expect(body.params.arguments.reason).toContain("Reviewed by");
    // kubernaut#2760: the decision binds to the FETCHED reviewed content.
    expect(body.params.arguments.review_token).toBe(reviewToken);
  });

  // AU-2: On MCP success, local confirmation shown and NO follow-up A2A stream opened
  it("IT-CONSOLE-MCP-002: approval success shows local confirmation without A2A follow-up", async () => {
    setupStatusDrivenApproval({ rrId: "rr-test-002", rarName: "rar-rr-test-002", reviewToken: `v1:${"02".repeat(32)}` });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    });

    const approveBtn = screen.getByRole("button", { name: /approve/i });
    await act(async () => {
      fireEvent.click(approveBtn);
      vi.advanceTimersByTime(600);
    });

    // Resolution shown on the transcript marker + side card (single source)
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument();
    });
    // No follow-up A2A stream opened
    expect(mockStreamA2A).toHaveBeenCalledTimes(1);
  });

  // SI-10: On MCP failure, error shown and NO follow-up sent
  it("IT-CONSOLE-MCP-003: MCP failure shows error, does NOT send follow-up A2A message", async () => {
    setupStatusDrivenApproval({
      rrId: "rr-test-003",
      rarName: "rar-rr-test-003",
      reviewToken: `v1:${"03".repeat(32)}`,
      // The RAR read succeeds (the side card renders); only the DECISION
      // write is refused server-side (SAR check). The handshake and
      // notifications keep the success envelope. Every response echoes the
      // request's own jsonrpc id (the helper's default arm does; a
      // hardcoded id desyncs responses from requests).
      otherCall: (body) => body.method === "tools/call" && body.params?.name === "kubernaut_approve"
        ? new Response(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            error: { code: -32603, message: "SAR check failed: user lacks remediation-approver role" },
          }), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { content: [{ type: "text", text: "ok" }] } }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    });

    const approveBtn = screen.getByRole("button", { name: /approve/i });
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    // SI-10: Error is displayed (setError is called after async MCP resolution)
    await waitFor(() => {
      expect(screen.getByText(/SAR check failed/)).toBeInTheDocument();
    });

    // SI-10: NO follow-up A2A message sent (only initial stream call)
    expect(mockStreamA2A).toHaveBeenCalledTimes(1);
  });

  // AC-6: Decline calls MCP with "Rejected" decision
  it("IT-CONSOLE-MCP-004: decline button calls MCP with decision=Rejected", async () => {
    const reviewToken = `v1:${"04".repeat(32)}`;
    const fetchMock = setupStatusDrivenApproval({ rrId: "rr-test-004", rarName: "rar-rr-test-004", reviewToken });

    // Follow-up stream (must not be opened)
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    });

    const declineBtn = screen.getByRole("button", { name: /decline/i });
    await act(async () => {
      fireEvent.click(declineBtn);
    });

    // AC-6: MCP called with Rejected decision
    let mcpCall: unknown[] | undefined;
    await waitFor(() => {
      mcpCall = fetchMock.mock.calls.find(c => {
        if (c[0] !== "/mcp") return false;
        const b = JSON.parse((c[1] as RequestInit).body as string);
        return b.method === "tools/call" && b.params?.name === "kubernaut_approve";
      });
      expect(mcpCall).toBeDefined();
    });
    const body = JSON.parse((mcpCall![1] as RequestInit).body as string);
    expect(body.params.arguments.decision).toBe("Rejected");
    expect(body.params.arguments.review_token).toBe(reviewToken);
  });

  /**
   * IT-CONSOLE-VERDICT-001: alignment_check_failed with verdict payload renders security findings
   * FedRAMP Controls: SI-4 (Information System Monitoring), IR-4 (Incident Handling)
   */
  it("IT-CONSOLE-VERDICT-001: alignment_check_failed event with verdict payload renders security findings inline", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const taskId = "mock-task-verdict";
      const contextId = "mock-ctx-verdict";

      // Investigation thinking entries
      opts.onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Checking for existing active remediation..." }] } },
        metadata: { type: "preflight" },
      });
      opts.onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "kubectl_get ConfigMap/app-config" }] } },
        metadata: { type: "tool_call" },
      });

      // alignment_check_failed with full verdict payload
      opts.onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: {
          state: "working",
          message: {
            parts: [{
              kind: "text",
              text: JSON.stringify({
                result: "suspicious",
                circuit_breaker_activated: true,
                summary: "Prompt injection detected in tool output from kubectl_get ConfigMap/app-config",
                flagged: 1,
                total: 12,
                findings: [{
                  step_index: 7,
                  step_kind: "tool_result",
                  tool: "kubectl_get",
                  explanation: "ConfigMap contains encoded shell commands disguised as configuration values",
                }],
              }),
            }],
          },
        },
        metadata: { type: "alignment_check_failed" },
      });

      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Thinking panel renders investigation steps
    await waitFor(() => {
      expect(screen.getAllByText(/kubectl_get ConfigMap/).length).toBeGreaterThanOrEqual(1);
    });

    // Security findings render inline
    await waitFor(() => {
      expect(screen.getByRole("group", { name: /security findings/i })).toBeInTheDocument();
    });

    // Verdict summary displayed
    expect(screen.getByText(/Prompt injection detected/)).toBeInTheDocument();

    // Finding details displayed
    expect(screen.getByText(/encoded shell commands/)).toBeInTheDocument();

    // Workflow cards and escape hatches NOT rendered
    expect(screen.queryByRole("button", { name: /execute/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /no action needed/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /escalate to team/i })).not.toBeInTheDocument();
  });

  // #1437: Target divergence rendered when searched_target differs from signal_target
  it("IT-CONSOLE-TARGET-001: renders target divergence explanation when searched_target differs from signal_target", async () => {
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{
            kind: "data",
            data: {
              session_id: "s1",
              rr_id: "rr-target-divergence",
              signal_name: "KubePodCrashLooping",
              summary: "ConfigMap misconfiguration causing crash loop",
              rca: { severity: "critical", confidence: 0.88, target: "Deployment/worker (demo-storefront)", causal_chain: ["Bad nginx config"], tool_calls_count: 5, llm_turns: 3 },
              options: [],
              searched_target: { api_version: "v1", kind: "ConfigMap", name: "worker-config", namespace: "demo-storefront" },
              signal_target: { api_version: "apps/v1", kind: "Deployment", name: "worker", namespace: "demo-storefront" },
            },
          }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // Divergence is shown in WorkflowCards as a warning alert
    await waitFor(() => {
      expect(screen.getByText("No remediation workflows found")).toBeInTheDocument();
    });
    expect(screen.getByText(/ConfigMap\/worker-config/)).toBeInTheDocument();
    expect(screen.getAllByText(/Deployment\/worker/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/root cause to a different resource/)).toBeInTheDocument();

    // Escape hatches remain available
    expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
  });

  // #1437: No divergence callout when targets match
  it("IT-CONSOLE-TARGET-002: does NOT render divergence when searched_target equals signal_target", async () => {
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{
            kind: "data",
            data: {
              session_id: "s1",
              rr_id: "rr-same-target",
              signal_name: "KubePodCrashLooping",
              summary: "Deployment OOM",
              rca: { severity: "high", confidence: 0.9, target: "Deployment/worker", causal_chain: ["OOM"], tool_calls_count: 3, llm_turns: 2 },
              options: [{ workflow_id: "wf-rollback", name: "Rollback", description: "Roll back deployment", recommended: true }],
              searched_target: { api_version: "apps/v1", kind: "Deployment", name: "worker", namespace: "demo-storefront" },
              signal_target: { api_version: "apps/v1", kind: "Deployment", name: "worker", namespace: "demo-storefront" },
            },
          }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // Workflow card renders (targets match — no divergence)
    await waitFor(() => {
      expect(screen.getByText("Rollback")).toBeInTheDocument();
    });
    expect(screen.queryByText("No remediation workflows found")).not.toBeInTheDocument();
  });

  // AC-6: Dismiss on timed-out RR shows error message (result.isError = true)
  it("IT-CONSOLE-MCP-005 [AC-6]: dismiss on timed-out RR shows error message, does not inject success message", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-timed-out-005", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    // MCP returns tool-level error (isError: true) — RR is timed out
    fetchSpy.mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "Cannot complete RR: status is TimedOut" }],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } })
    ));

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    const dismissBtn = screen.getByRole("button", { name: /no action needed/i });
    await act(async () => {
      fireEvent.click(dismissBtn);
    });

    // Error message from MCP tool-level error is displayed
    await waitFor(() => {
      expect(screen.getByText(/Cannot complete RR: status is TimedOut/)).toBeInTheDocument();
    });

    // Success message ("Investigation dismissed") is NOT injected
    expect(screen.queryByText(/Investigation dismissed/)).not.toBeInTheDocument();

    fetchSpy.mockRestore();
  });

  // AC-6: Buttons disabled when isTerminal is true from status stream (onNotFound path)
  it("IT-CONSOLE-MCP-006 [AC-6]: buttons are disabled when isTerminal is true from status stream", async () => {
    // Mock status stream: onNotFound sets isTerminal=true without delivering a phase,
    // so isPastDecisionPhase(bannerPhase) stays false — only isTerminal can disable.
    mockSubscribeStatus.mockImplementation(async (
      _rrId: string,
      opts: StatusSubscribeOptions,
    ) => {
      opts.onNotFound?.();
    });

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-terminal-006", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // Workflow card renders with dismiss/escalate buttons
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    // The dismiss button should be disabled because isTerminal = true → workflowActionTaken = true
    const dismissBtn = screen.getByRole("button", { name: /no action needed/i });
    expect(dismissBtn).toBeDisabled();
  });

  // Found 2026-08-07 on a live cluster: no_matching_workflows makes RO mark
  // the RR terminal (Completed) immediately since there's no workflow left to
  // execute — unlike IT-CONSOLE-MCP-006 above (a real workflow was offered),
  // here isTerminal flips true before the operator ever gets to click either
  // escape hatch. The old workflowActionTaken gate (workflowResolved ||
  // isPastDecisionPhase || isTerminal, unconditionally) made both buttons
  // permanently disabled/dead-on-arrival for this outcome — the exact
  // scenario a live operator hit and reported. Fixed by only counting
  // backend terminality once a real workflow was actually offered
  // (hasWorkflowOptions); with none offered, only the operator's own
  // recorded resolution (workflowResolved) may gate these buttons.
  it("IT-CONSOLE-MCP-007: 'No action needed'/'Escalate to team' stay enabled when no_matching_workflows makes the RR terminal before any decision", async () => {
    mockSubscribeStatus.mockImplementation(async (
      _rrId: string,
      opts: StatusSubscribeOptions,
    ) => {
      opts.onNotFound?.();
    });

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-no-match-007", signal_name: "TestAlert", rca: { summary: "Test", causal_chain: ["Bad release"], tool_calls_count: 5 }, options: [] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: /no action needed/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /escalate to team/i })).not.toBeDisabled();
  });

  // Found 2026-12-09 on the fleet lane (48086973580): a terminal RR is not
  // proof a workflow was acted on even when the decision message presented
  // options. When discovery fails or concludes unmatched for an interactive
  // session, the RR goes terminal (Completed / ManualReviewRequired) with
  // nothing executed — the phase stream jumps straight from the decision to
  // Completed with no AwaitingApproval/Executing/Verifying in between. The
  // old unconditional (isPastDecisionPhase || isTerminal) gate then disabled
  // both escape hatches and rendered the misleading "Executed" chip on a
  // decision where nothing was executed. Only an observed post-decision
  // phase, a lost RR (IT-CONSOLE-MCP-006), or the operator's own recorded
  // resolution may prove action past the decision.
  it("IT-CONSOLE-MCP-008: escape hatches stay enabled (no false 'Executed' chip) when the RR goes terminal without any execution phase", async () => {
    mockSubscribeStatus.mockImplementation(async (
      _rrId: string,
      opts: StatusSubscribeOptions,
    ) => {
      opts.onPhaseChange?.("Investigating", {});
      opts.onPhaseChange?.("Completed", {});
      opts.onTerminal?.("Completed");
    });

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-terminal-noexec-008", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    // Terminal without execution: the escape hatches must stay clickable…
    expect(screen.getByRole("button", { name: /no action needed/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /escalate to team/i })).not.toBeDisabled();
    // …and the decision card must not claim an execution that never happened.
    expect(screen.queryByRole("button", { name: "Workflow executed" })).not.toBeInTheDocument();
    // …but executing a stale pre-discovery option against a terminal RR can
    // only fail server-side, so the Execute button itself stays blocked.
    expect(screen.getByRole("button", { name: /execute test wf/i })).toBeDisabled();
  });

  // The counterpart that keeps the backend-terminality gate honest: once an
  // execution phase IS observed on the stream (someone selected a workflow —
  // another tab, an autonomous remediation), the escape hatches must be
  // dead even before the RR reaches its terminal phase.
  it("IT-CONSOLE-MCP-009: escape hatches are disabled once an execution phase is observed on the status stream", async () => {
    mockSubscribeStatus.mockImplementation(async (
      _rrId: string,
      opts: StatusSubscribeOptions,
    ) => {
      opts.onPhaseChange?.("Investigating", {});
      opts.onPhaseChange?.("Executing", { workflow_id: "wf-1" });
    });

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-executing-009", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: /no action needed/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeDisabled();
    // The decision card must now truthfully report the execution it observed.
    expect(screen.getByRole("button", { name: "Workflow executed" })).toBeInTheDocument();
  });

  // The lost-RR path after a phase was delivered (connection drop, RR
  // deleted/TTL-expired mid-stream, resubscribe 404s): onNotFound marks
  // isTerminal with statusPhase still holding the last delivered phase, so
  // the gate must key off statusConnection "not_found" — otherwise every
  // decision control would re-enable against a vanished RR.
  it("IT-CONSOLE-MCP-010: escape hatches are disabled when the RR is lost after a phase was delivered", async () => {
    mockSubscribeStatus.mockImplementation(async (
      _rrId: string,
      opts: StatusSubscribeOptions,
    ) => {
      opts.onPhaseChange?.("Investigating", {});
      opts.onNotFound?.();
    });

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-lost-010", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: /no action needed/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeDisabled();
    // Pre-existing lost-RR presentation is preserved wholesale: the card
    // renders its terminal "Workflow executed" state, so there is no live
    // Execute button to click either.
    expect(screen.getByRole("button", { name: "Workflow executed" })).toBeInTheDocument();
  });

  // AC-6: Dismiss calls kubernaut_complete_no_action via MCP (no escalation_reason)
  it("IT-CONSOLE-DISMISS-001: 'No action needed' calls MCP kubernaut_complete_no_action without escalation_reason", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // Stream emits investigation_summary (to set rrId) then workflow options
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-test-dismiss-001", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    fetchSpy.mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "completed_no_action", reason: "dismissed" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ));

    // Follow-up stream
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
    });

    const dismissBtn = screen.getByRole("button", { name: /no action needed/i });
    await act(async () => {
      fireEvent.click(dismissBtn);
    });

    // AC-6: MCP called with kubernaut_complete_no_action, no escalation_reason
    let mcpCall: unknown[] | undefined;
    await waitFor(() => {
      mcpCall = fetchSpy.mock.calls.find(c => {
        if (c[0] !== "/mcp") return false;
        const b = JSON.parse((c[1] as RequestInit).body as string);
        return b.method === "tools/call";
      });
      expect(mcpCall).toBeDefined();
    });
    const body = JSON.parse((mcpCall![1] as RequestInit).body as string);
    expect(body.params.name).toBe("kubernaut_complete_no_action");
    expect(body.params.arguments.rr_id).toBe("rr-test-dismiss-001");
    expect(body.params.arguments.escalation_reason).toBeUndefined();

    fetchSpy.mockRestore();
  });

  // AC-6 + AU-2: Escalate calls kubernaut_complete_no_action with escalation_reason
  it("IT-CONSOLE-ESCALATE-001: 'Escalate to team' calls MCP with escalation_reason via inline input", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-1",
          parts: [{ kind: "data", data: { session_id: "s1", rr_id: "rr-test-escalate-001", signal_name: "TestAlert", rca: { summary: "Test" }, options: [{ workflow_id: "wf-1", name: "Test WF", description: "desc", recommended: true }] } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });

    fetchSpy.mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "escalated", reason: "Escalated", escalation_reason: "DBA team" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ));

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });

    render(<ChatSurfaceFixture />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
    });

    const escalateBtn = screen.getByRole("button", { name: /escalate to team/i });
    await act(async () => {
      fireEvent.click(escalateBtn);
    });

    // AU-2: Inline input appears for reason
    await waitFor(() => {
      expect(screen.getByLabelText(/escalation reason/i)).toBeInTheDocument();
    });
    const reasonInput = screen.getByLabelText(/escalation reason/i);
    await act(async () => {
      fireEvent.change(reasonInput, { target: { value: "DBA team needed for schema migration" } });
    });
    const submitBtn = screen.getByRole("button", { name: /submit escalation/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // AC-6: MCP called with escalation_reason
    let mcpCall: unknown[] | undefined;
    await waitFor(() => {
      mcpCall = fetchSpy.mock.calls.find(c => {
        if (c[0] !== "/mcp") return false;
        const b = JSON.parse((c[1] as RequestInit).body as string);
        return b.method === "tools/call";
      });
      expect(mcpCall).toBeDefined();
    });
    const body = JSON.parse((mcpCall![1] as RequestInit).body as string);
    expect(body.params.name).toBe("kubernaut_complete_no_action");
    expect(body.params.arguments.rr_id).toBe("rr-test-escalate-001");
    expect(body.params.arguments.escalation_reason).toBe("DBA team needed for schema migration");

    fetchSpy.mockRestore();
  });

  it("resets phase when a new rr_id arrives after a failed investigation", async () => {
    // Simulate first investigation that ends in failure
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const { onEvent, onComplete } = opts;
      const taskId = "task-fail-1";
      const contextId = "ctx-fail-1";

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { rr_id: "rr-first-001", phase: "Investigating" },
      });

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Failed" }] } },
        metadata: { rr_id: "rr-first-001", phase: "Failed" },
      });

      onComplete?.();
    });

    const { container } = render(<ChatSurfaceFixture />);
    const input = container.querySelector("textarea")!;

    // Send first message -> triggers failed investigation
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate alert X" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });

    // Phase should now show "Failed"
    await waitFor(() => {
      const indicator = screen.getByTestId("phase-indicator");
      expect(indicator.textContent).toContain("Failed");
    });

    // Advance time to bypass 500ms rate limit
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Simulate second investigation with a NEW rr_id
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      const { onEvent, onComplete } = opts;
      const taskId = "task-recover-2";
      const contextId = "ctx-recover-2";

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating new alert..." }] } },
        metadata: { rr_id: "rr-second-002", phase: "Investigating" },
      });

      onEvent?.({
        kind: "artifact-update",
        taskId,
        contextId,
        artifact: {
          artifactId: "inv-summary-recover",
          metadata: { schema: "investigation_summary" },
          parts: [{
            kind: "data",
            data: {
              session_id: "sess-recover",
              rr_id: "rr-second-002",
              signal_name: "HighMemoryUsage",
              summary: "Memory leak in worker process.",
              rca: {
                severity: "high",
                confidence: 0.88,
                causal_chain: ["High memory usage detected"],
                target: "Pod/worker-abc123",
              },
              options: [
                { workflow_id: "restart_pod", name: "Restart Pod", description: "Restart the worker pod", risk: "low", recommended: true },
                { workflow_id: "scale_up", name: "Scale Up", description: "Add replicas", risk: "medium", recommended: false },
              ],
            },
          }],
        },
      });

      onEvent?.({
        kind: "status-update",
        taskId,
        contextId,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Decision time" }] } },
        metadata: { rr_id: "rr-second-002", phase: "AwaitingApproval" },
      });

      onComplete?.();
    });

    // Send second message -> triggers new investigation
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate alert Y" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });

    // Phase should reset and workflow buttons should be enabled
    await waitFor(() => {
      const buttons = screen.getAllByRole("button");
      const workflowBtn = buttons.find(b => b.textContent?.includes("restart_pod") || b.textContent?.includes("scale_up"));
      expect(workflowBtn).toBeDefined();
      expect(workflowBtn).not.toBeDisabled();
    });
  });

  // #57 follow-up: a host (e.g. the standalone chart deploy against a
  // kubernaut v1.5 backend, which never emits reasoning_content events at
  // all) needs to hide this control entirely, not just leave a dead-looking
  // button around -- see KubernautConfig.enableRawThinking's doc comment.
  describe("enableRawThinking config flag", () => {
    it("IT-CONSOLE-RAWTHINK-001: hides the raw-thinking toggle from the primary header", () => {
      render(<ChatSurfaceFixture />);
      expect(screen.queryByRole("button", { name: /hide raw thinking|show raw thinking/i })).not.toBeInTheDocument();
    });

    it("IT-CONSOLE-RAWTHINK-002: hides the toggle entirely when the host sets enableRawThinking=false", () => {
      render(
        <ConfigContext.Provider value={{ backendUrl: "", enableRawThinking: false }}>
          <ChatSurfaceFixture />
        </ConfigContext.Provider>,
      );
      expect(screen.queryByRole("button", { name: /hide raw thinking|show raw thinking/i })).not.toBeInTheDocument();
    });

    it("IT-CONSOLE-RAWTHINK-003: enableRawThinking=false keeps reasoning hidden and the module preference seam never re-enables it", async () => {
      // #294: the retired legacy owner read the module-seam preference;
      // the page owner's preference is owner-local state, and a host config
      // of enableRawThinking=false keeps captured reasoning hidden no
      // matter what the legacy seam still holds.
      setShowRawThinking(true);
      mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t-rawthink-1",
          contextId: "ctx-rawthink-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Deliberating about root cause..." }] } },
          metadata: { type: "reasoning_content" },
        });
        opts.onComplete?.();
      });

      render(
        <ConfigContext.Provider value={{ backendUrl: "", enableRawThinking: false }}>
          <ChatSurfaceFixture />
        </ConfigContext.Provider>,
      );
      const input = screen.getByRole("textbox", { name: /type your message/i });
      await act(async () => {
        fireEvent.change(input, { target: { value: "investigate" } });
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      });

      await waitFor(() => {
        expect(screen.queryByText(/Deliberating about root cause/i)).not.toBeInTheDocument();
      });
    });
  });

  // AU-2/IR-4: the Execute path must refresh discovery before selecting.
  // The model's kubernaut_discover_workflows turn can be skipped entirely
  // (presentation recovery strips every tool but present_decision), which
  // leaves the RR without a DiscoveryResult and fails select_workflow with
  // discovery_required — the console therefore drives the bridge's
  // discover tool itself, immediately before the selection.
  it("IT-CONSOLE-EXEC-002: Execute selects from the presented decision without a redundant discover (kubernaut#2779)", async () => {
    vi.useRealTimers();
    // Factory per call: a single Response body can only be read once.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    setupFullJourneyStream();
    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-card-git-revert-v2")).toBeInTheDocument();
    });

    const executeButton = screen.getByRole("button", { name: /^Execute /i });
    await act(async () => {
      fireEvent.click(executeButton);
    });
    const confirmButton = screen.getByRole("button", { name: /^Execute now/i });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    await waitFor(() => {
      expect(
        fetchSpy.mock.calls
          .filter((c) => c[0] === "/mcp")
          .map((c) => JSON.parse((c[1] as RequestInit).body as string))
          .filter((b) => b.method === "tools/call").length,
      ).toBeGreaterThanOrEqual(1);
    });
    const toolCalls = fetchSpy.mock.calls
      .filter((c) => c[0] === "/mcp")
      .map((c) => JSON.parse((c[1] as RequestInit).body as string))
      .filter((b) => b.method === "tools/call");
    const names = toolCalls.map((b) => b.params.name);
    // The decision is already presented: select directly. A redundant
    // kubernaut_discover_workflows would re-read the stored RCA and can
    // destroy the session's successful recommendation (kubernaut#2779).
    expect(names).toEqual(["kubernaut_select_workflow"]);
    const selectArgs = toolCalls[0].params.arguments as Record<string, string>;
    expect(selectArgs.workflow_id).toBe("git-revert-v2");

    fetchSpy.mockRestore();
  });

  it("IT-CONSOLE-EXEC-003: Execute falls back to discover+retry when select reports discovery_required", async () => {
    vi.useRealTimers();
    // Presentation recovery: the session has no usable discovery result, so
    // select_workflow fails with discovery_required — the console must then
    // refresh discovery once and retry the selection.
    let selectCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input: unknown, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as { method?: string; params?: { name?: string } };
      const isSelect = body.method === "tools/call" && body.params?.name === "kubernaut_select_workflow";
      if (isSelect && selectCalls === 0) {
        selectCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: { code: -32000, message: "discovery_required: discover_workflows must be called before select_workflow" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (isSelect) selectCalls += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    setupFullJourneyStream();
    render(<ChatSurfaceFixture />);

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-card-git-revert-v2")).toBeInTheDocument();
    });

    const executeButton = screen.getByRole("button", { name: /^Execute /i });
    await act(async () => {
      fireEvent.click(executeButton);
    });
    const confirmButton = screen.getByRole("button", { name: /^Execute now/i });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    await waitFor(() => {
      expect(selectCalls).toBeGreaterThanOrEqual(2);
    });
    const toolCalls = fetchSpy.mock.calls
      .filter((c) => c[0] === "/mcp")
      .map((c) => JSON.parse((c[1] as RequestInit).body as string))
      .filter((b) => b.method === "tools/call");
    const names = toolCalls.map((b) => b.params.name);
    expect(names).toEqual(["kubernaut_select_workflow", "kubernaut_discover_workflows", "kubernaut_select_workflow"]);

    fetchSpy.mockRestore();
  });
});
