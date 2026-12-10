/**
 * #238 — chat-surface unit + component tests.
 *
 * Level: UT proves logic (validator, binding rule, predicates); the
 * component cases here prove the boundary/bridge wiring and the D9
 * phase-surface DOM. The business behaviors tied to control objectives:
 * - never a cross-case binding (AC-6, ASVS V4.1 access control)
 * - the conversation never presents through an unverified chat (D9)
 * - fail-closed on any missing identity/binding/scope input
 */
import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, act } from "@testing-library/react";
import {
  ChatSurface,
  ChatOwnerBoundary,
  ChatOwnerSurfaceBridge,
  ChatSurfaceContext,
  bindingQualifiesRoute,
  matchesLiveConversation,
  slotSuppressesPresenter,
  workspacePresentsConversation,
  type ChatConversationIdentity,
  type ChatSurfaceValue,
  type QualifiedConversationBinding,
} from "./chat-surface";

// The bridge reads the owner context through ChatContainer's exported
// snapshot hook; driving it through a partial mock pins the identity
// contract without mounting a whole owner.
const { ownerIdentity } = vi.hoisted(() => ({
  ownerIdentity: { current: undefined as undefined | { rrId: string | undefined; empty: boolean; rrIds: string[] } },
}));
vi.mock("./ChatContainer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatContainer")>();
  return {
    ...actual,
    useChatConversationSnapshot: () => ownerIdentity.current,
  };
});

const binding = (rrId: string, overrides: Partial<QualifiedConversationBinding["scope"]> = {}): QualifiedConversationBinding => ({
  rrId,
  scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1", ...overrides },
});

const readySurface = (conversation?: ChatConversationIdentity, Presenter?: () => null): ChatSurfaceValue => ({
  phase: "ready",
  Presenter: Presenter ?? (() => null),
  Surface: ChatSurface,
  conversation,
});

describe("chat-surface binding validation (UT-CONSOLE-238-B01 access control: never a cross-case binding)", () => {
  it("UT-CONSOLE-238-B01a: qualifies only the exact requested rrId", () => {
    expect(bindingQualifiesRoute(binding("rr-1"), "rr-1")).toBe(true);
    expect(bindingQualifiesRoute(binding("rr-1"), "rr-2")).toBe(false);
    expect(bindingQualifiesRoute(undefined, "rr-1")).toBe(false);
  });

  it("UT-CONSOLE-238-B01b: any unpopulated scope field fails closed", () => {
    expect(bindingQualifiesRoute(binding("rr-1", { source: "" }), "rr-1")).toBe(false);
    expect(bindingQualifiesRoute(binding("rr-1", { principal: "  " }), "rr-1")).toBe(false);
    expect(bindingQualifiesRoute(binding("rr-1", { session: "" }), "rr-1")).toBe(false);
    expect(bindingQualifiesRoute(binding("rr-1", { driver: undefined as unknown as string }), "rr-1")).toBe(false);
  });

  it("UT-CONSOLE-238-B01c: a binding without a scope object fails closed instead of throwing during render (CodeRabbit minor)", () => {
    const malformed = { rrId: "rr-1" } as unknown as QualifiedConversationBinding;
    expect(bindingQualifiesRoute(malformed, "rr-1")).toBe(false);
    const nullScope = { rrId: "rr-1", scope: null } as unknown as QualifiedConversationBinding;
    expect(bindingQualifiesRoute(nullScope, "rr-1")).toBe(false);
  });
});

describe("chat-surface matchesLiveConversation (UT-CONSOLE-238-B02 cross-case presentation)", () => {
  it("a missing conversation identity never qualifies (fail-closed on non-ready edges)", () => {
    expect(matchesLiveConversation("rr-1", undefined)).toBe(false);
  });

  it("a fresh conversation (or a first send whose rrId has not resolved) qualifies — nothing case-scoped can leak (CodeRabbit minor)", () => {
    expect(matchesLiveConversation("rr-1", { rrId: undefined, empty: true, rrIds: [] })).toBe(true);
    // First-send window: non-empty, live rrId not yet observed.
    expect(matchesLiveConversation("rr-1", { rrId: undefined, empty: false, rrIds: [] })).toBe(true);
  });

  it("a single-case transcript qualifies only its own case (AC-6 / ASVS V4: never case A's transcript under case B's chrome)", () => {
    expect(matchesLiveConversation("rr-1", { rrId: "rr-1", empty: false, rrIds: ["rr-1"] })).toBe(true);
    expect(matchesLiveConversation("rr-1", { rrId: "rr-2", empty: false, rrIds: ["rr-2"] })).toBe(false);
  });

  it("a MIXED-case transcript (investigated A then B without a reset) never presents under either case (CodeRabbit major: validate the lineage, not the latest rrId)", () => {
    expect(matchesLiveConversation("rr-1", { rrId: "rr-1", empty: false, rrIds: ["rr-1", "rr-2"] })).toBe(false);
    expect(matchesLiveConversation("rr-2", { rrId: "rr-2", empty: false, rrIds: ["rr-1", "rr-2"] })).toBe(false);
  });
});

describe("chat-surface predicates (UT-CONSOLE-238-B03 zero-or-one presenters, D9 verified-chat gate)", () => {
  it("workspacePresentsConversation requires verified read, ready surface, presenter, valid binding and a matching live conversation", () => {
    const surface = readySurface({ rrId: "rr-1", empty: false, rrIds: ["rr-1"] });
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: true, surface, binding: binding("rr-1") })).toBe(true);
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: false, surface, binding: binding("rr-1") })).toBe(false);
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: true, surface: { ...surface, phase: "auth-error", Presenter: undefined }, binding: binding("rr-1") })).toBe(false);
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: true, surface: readySurface({ rrId: "rr-2", empty: false, rrIds: ["rr-2"] }), binding: binding("rr-1") })).toBe(false);
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: true, surface: readySurface({ rrId: "rr-1", empty: false, rrIds: ["rr-1"] }), binding: binding("rr-2") })).toBe(false);
    expect(workspacePresentsConversation({ rrId: "rr-1", verified: true, surface: null, binding: binding("rr-1") })).toBe(false);
  });

  it("slotSuppressesPresenter is the read-free superset: identical without the verified input, so anomalies fail toward zero presenters", () => {
    const surface = readySurface({ rrId: "rr-1", empty: false, rrIds: ["rr-1"] });
    expect(slotSuppressesPresenter({ rrId: "rr-1", surface, binding: binding("rr-1") })).toBe(true);
    expect(slotSuppressesPresenter({ rrId: undefined, surface, binding: binding("rr-1") })).toBe(false);
    expect(slotSuppressesPresenter({ rrId: "rr-1", surface: null, binding: binding("rr-1") })).toBe(false);
    expect(slotSuppressesPresenter({ rrId: "rr-1", surface, binding: undefined })).toBe(false);
  });

  it("an unverified read cannot resurrect a suppressed slot presenter: the workspace decides mounting alone", () => {
    // The slot suppresses on the binding it can see; the workspace's
    // verified=false predicate outcome is false — the only possible
    // divergence is zero presenters, never two.
    const surface = readySurface({ rrId: "rr-1", empty: false, rrIds: ["rr-1"] });
    const suppressed = slotSuppressesPresenter({ rrId: "rr-1", surface, binding: binding("rr-1") });
    const presents = workspacePresentsConversation({ rrId: "rr-1", verified: false, surface, binding: binding("rr-1") });
    expect(suppressed).toBe(true);
    expect(presents).toBe(false);
  });
});

describe("ChatSurface D9 phase surfaces (UT-CONSOLE-238-S01: verbatim phase DOM)", () => {
  it("renders the loading surface", () => {
    render(<ChatSurface phase="loading" />);
    expect(screen.getByRole("status", { name: "Loading authentication" })).toBeInTheDocument();
  });

  it("renders the auth-error surface with the error text and retry", () => {
    const onRetry = vi.fn();
    render(<ChatSurface phase="auth-error" error="Unable to verify authentication. Retry." onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Authentication Error");
    expect(screen.getByText("Unable to verify authentication. Retry.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("renders the access-denied surface", () => {
    render(<ChatSurface phase="access-denied" />);
    expect(screen.getByText("Access Denied")).toBeInTheDocument();
  });

  it("renders the access-error surface", () => {
    render(<ChatSurface phase="access-error" />);
    expect(screen.getByText("Unable to Verify Access")).toBeInTheDocument();
  });

  it("renders the fail-closed inconsistency degrade for a ready surface without its presenter (NIT-6: never an eternal Authenticating…)", () => {
    render(<ChatSurface phase="ready" />);
    expect(screen.getByText("Conversation Surface Error")).toBeInTheDocument();
    expect(screen.getByText(/inconsistent. Reload to retry./)).toBeInTheDocument();
    expect(screen.queryByText("Authenticating...")).not.toBeInTheDocument();
  });
});

describe("ChatOwnerBoundary error isolation (UT-CONSOLE-238-E01 ErrB3, loop-3 MAJOR-1)", () => {
  function Crash(): never {
    throw new Error("owner provider exploded");
  }

  it("a provider-layer crash renders the degraded surface and re-renders the console children instead of white-screening", () => {
    render(
      <ChatOwnerBoundary fallbackChildren={<p>console-child</p>}>
        <Crash />
      </ChatOwnerBoundary>,
    );
    expect(screen.getByText("The conversation surface failed. Reload to retry.")).toBeInTheDocument();
    // The children re-mount in the degraded fallback and keep rendering.
    expect(screen.getByText("console-child")).toBeInTheDocument();
  });

  it("the degraded fallback provides a surface with no presenter, so a consumer sees the error surface only", () => {
    let observed: ChatSurfaceValue | null = null;
    const Consumer = () => {
      // eslint-disable-next-line react-hooks/rules-of-hooks -- context read via useContext below
      const Consumer2 = () => {
        observed = (React.useContext(ChatSurfaceContext) as ChatSurfaceValue | null);
        return null;
      };
      return <Consumer2 />;
    };
    render(
      <ChatOwnerBoundary fallbackChildren={<Consumer />}>
        <Crash />
      </ChatOwnerBoundary>,
    );
    expect(observed).not.toBeNull();
    expect(observed!.phase).toBe("auth-error");
    expect(observed!.Presenter).toBeUndefined();
  });

  it("a resetKey change re-attempts the subtree (loop-4 MINOR-2: no stale snapshot past a session fence)", () => {
    const Attempt = ({ label }: { label: string }) => <p>{label}</p>;
    const { rerender } = render(
      <ChatOwnerBoundary resetKey="gen-1" fallbackChildren={<Attempt label="fallback" />}>
        <Crash />
      </ChatOwnerBoundary>,
    );
    expect(screen.getByText("The conversation surface failed. Reload to retry.")).toBeInTheDocument();
    rerender(
      <ChatOwnerBoundary resetKey="gen-2" fallbackChildren={<Attempt label="fallback" />}>
        <Attempt label="recovered" />
      </ChatOwnerBoundary>,
    );
    expect(screen.getByText("recovered")).toBeInTheDocument();
    expect(screen.queryByText("The conversation surface failed. Reload to retry.")).not.toBeInTheDocument();
  });
});

describe("ChatOwnerSurfaceBridge (UT-CONSOLE-238-I01 identity stability, loop-3 MINOR-1)", () => {
  it("exposes the conversation identity through the surface context and keeps the value stable across unrelated re-renders", async () => {
    const observedValues: Array<unknown> = [];
    const identity: ChatConversationIdentity = { rrId: "rr-1", empty: false, rrIds: ["rr-1"] };
    ownerIdentity.current = identity;
    let nextRerender: (() => void) | undefined;
    const base: ChatSurfaceValue = readySurface(identity);
    const Consumer = () => {
      observedValues.push(React.useContext(ChatSurfaceContext));
      return null;
    };
    const Harness = () => {
      const [tick, setTick] = React.useState(0);
      void tick;
      nextRerender = () => setTick((n: number) => n + 1);
      return (
        <ChatOwnerSurfaceBridge base={base}>
          <Consumer />
        </ChatOwnerSurfaceBridge>
      );
    };
    render(<Harness />);
    const before = observedValues.at(-1) as ChatSurfaceValue | null;
    expect(before?.conversation).toEqual(identity);
    // Unrelated harness re-renders must NOT produce new context values:
    // the memoized identity-stability discipline (draft keystrokes).
    await act(async () => {
      nextRerender?.();
      nextRerender?.();
    });
    const after = observedValues.at(-1) as ChatSurfaceValue | null;
    expect(after).toBe(before);
    // Two state updates coalesced in one act still exercise the path;
    // the assertion that matters is the context value identity.
    expect(observedValues.filter((v) => v === before).length).toBeGreaterThanOrEqual(2);
  });

  it("renders without a live owner context: no identity, fail-closed upstream", () => {
    ownerIdentity.current = undefined;
    let observed: ChatSurfaceValue | null = null;
    const Consumer = () => {
      observed = React.useContext(ChatSurfaceContext);
      return null;
    };
    const base = readySurface();
    render(
      <ChatOwnerSurfaceBridge base={base}>
        <Consumer />
      </ChatOwnerSurfaceBridge>,
    );
    expect(observed?.phase).toBe("ready");
    expect(observed?.conversation).toEqual({ rrId: undefined, empty: false, rrIds: [] });
  });
});
