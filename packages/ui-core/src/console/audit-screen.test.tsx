import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditEventScreen, AuditTrailScreen, type AuditEventRead, type AuditListRead } from "./audit-screen";
import { parseConsoleRoute } from "./routes";
import { findGovernanceLifecycle, governanceFixtures } from "./governance-fixtures";
import { groupAuditEventsByPhase } from "./audit-phases";

const scope = "fixture-scope-a";
const lifecycle = findGovernanceLifecycle(governanceFixtures, scope, "corr-remediation-042");
const approvalEvent = lifecycle?.events.find((event) => event.id === "event-lc-approval");

const listRoute = parseConsoleRoute("/audit", "?case=case-lifecycle-1");
const eventRoute = parseConsoleRoute("/audit/events/event-lc-approval", "?case=case-lifecycle-1");
if (!listRoute || !eventRoute || !lifecycle || !approvalEvent) throw new Error("audit screen test fixtures failed to resolve");

const readyListRead: AuditListRead = {
  status: "ready",
  provenance: { source: "Injected qualified read (test)", observedAt: "2026-02-01T10:00:00Z" },
  lifecycle,
  completeness: "Complete loaded lifecycle",
  retention: "Not supplied",
  paging: "Single loaded page",
};

const readyEventRead: AuditEventRead = {
  status: "ready",
  provenance: { source: "Injected qualified read (test)", observedAt: "2026-02-01T10:00:00Z" },
  event: approvalEvent,
};

afterEach(() => cleanup());

describe("UT-CONSOLE-334-002: a malformed event id keeps the trail honest (crash safety / #334)", () => {
  it("an event with a dot-segment id renders its fields but omits the Open event link", () => {
    // formatConsoleRoute throws on "." / ".." event ids; the screen renders
    // the event's fields (React-escaped) and omits the affordance exactly
    // when the /audit/events/:eventId address is not honestly composable
    // (the #331 VerificationPage precedent, applied to the served id).
    const poisoned: AuditListRead = {
      ...readyListRead,
      lifecycle: {
        ...lifecycle,
        events: lifecycle.events.map((event) => (event.id === "event-lc-approval" ? { ...event, id: ".." } : event)),
      },
    };
    render(<AuditTrailScreen route={listRoute} read={poisoned} auditAccess />);
    expect(screen.getAllByText("Event ID: ..").length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Open event .." })).toBeNull();
    // Events with honestly addressable ids keep their links.
    expect(screen.getAllByRole("link", { name: /Open event event-lc-/ }).length).toBeGreaterThan(0);
  });
});

describe("UT-CONSOLE-114-AUD1: audit screens fail closed without a qualified read", () => {
  it("renders the honest not-live-ready state with no injected read", () => {
    render(<AuditTrailScreen route={listRoute} />);
    expect(screen.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    expect(screen.getByText(/kubernaut#2749/)).toBeVisible();
    expect(screen.queryByText(/kubernaut#2565/)).not.toBeInTheDocument();
    expect(screen.queryByText(/fixture-operator-b|corr-remediation-042/)).not.toBeInTheDocument();
  });

  it("does not grant content when a wired capability source lacks audit (AC-6)", () => {
    render(<AuditTrailScreen route={listRoute} read={readyListRead} />);
    expect(screen.getByText(/Access denied/)).toBeVisible();
    expect(screen.queryByText(/corr-remediation-042|fixture-operator-b/)).not.toBeInTheDocument();
  });

  it("withholds records and provenance for withheld read states", () => {
    for (const status of ["loading", "empty", "unavailable", "forbidden", "missing"] as const) {
      const { unmount } = render(<AuditTrailScreen route={listRoute} read={{ status, lifecycle }} auditAccess />);
      expect(screen.queryByText(/corr-remediation-042|fixture-operator-b|Injected qualified read/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("preserves supplied content for partial and stale reads", () => {
    for (const status of ["partial", "stale"] as const) {
      const { unmount } = render(<AuditTrailScreen route={listRoute} read={{ ...readyListRead, status }} auditAccess />);
      expect(screen.getAllByText("Correlation ID: corr-remediation-042").length).toBeGreaterThan(0);
      unmount();
    }
  });
});

describe("UT-CONSOLE-114-AUD2: lifecycle reconstruction by correlation ID (BR-AUDIT-005, SOC2 CC7.2)", () => {
  it("renders the complete phase-grouped lifecycle for the correlation ID", () => {
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    expect(screen.getAllByText("Correlation ID: corr-remediation-042").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Case ID: case-lifecycle-1").length).toBeGreaterThan(0);
    const phases = screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent);
    expect(phases).toEqual([
      "Signal Processing", "Triage", "RR Creation", "Investigation",
      "Workflow Discovery", "Approval", "Execution", "Effectiveness", "Other",
    ]);
  });

  it("orders events newest-first within a phase group (screen-contracts.md)", () => {
    const investigation = groupAuditEventsByPhase(lifecycle.events).find((group) => group.phase === "Investigation");
    expect(investigation?.events.map((event) => event.id)).toEqual(["event-lc-findings", "event-lc-analysis"]);
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    const group = screen.getByRole("region", { name: "Investigation events" });
    const ids = Array.from(group.querySelectorAll("li p:first-child")).map((node) => node.textContent);
    expect(ids).toEqual(["Event ID: event-lc-findings", "Event ID: event-lc-analysis"]);
  });

  it("displays completeness, retention and paging provenance honestly, never fabricated", () => {
    render(<AuditTrailScreen route={listRoute} read={{ status: "ready", lifecycle }} auditAccess />);
    expect(screen.getByText("Completeness: Unknown")).toBeVisible();
    expect(screen.getByText("Retention: Unknown")).toBeVisible();
    expect(screen.getByText("Paging: Unknown")).toBeVisible();
  });

  it("echoes the requested case filter without widening scope", () => {
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    expect(screen.getByText("Case filter: case-lifecycle-1")).toBeVisible();
  });

  it("states honestly when a readable read resolves no lifecycle", () => {
    render(<AuditTrailScreen route={listRoute} read={{ status: "ready" }} auditAccess />);
    expect(screen.getByText(/No lifecycle resolved for the requested correlation ID/)).toBeVisible();
    expect(screen.queryByText(/corr-remediation-042|fixture-operator-b/)).not.toBeInTheDocument();
  });

  it("echoes the requested correlation ID when no lifecycle resolves", () => {
    render(<AuditTrailScreen route={listRoute} read={{ status: "ready", correlationId: "corr-unknown-7" }} auditAccess />);
    expect(screen.getByText("No lifecycle resolved for correlation ID: corr-unknown-7.")).toBeVisible();
  });

  it("filters loaded lifecycle events visibly, never silently (screen-contracts.md)", () => {
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    expect(screen.getByRole("heading", { name: "Signal Processing" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "approved" } });
    expect(screen.queryByRole("heading", { name: "Signal Processing" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Approval" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Search loaded events"), { target: { value: "fixture-operator-b" } });
    expect(screen.getByText("Actor: fixture-operator-b")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Search loaded events"), { target: { value: "not-present" } });
    expect(screen.getByText("No matching loaded events.")).toBeVisible();
  });
});

describe("UT-CONSOLE-114-AUD3: typed event detail with sanitized attribution (AU-3)", () => {
  it("keeps actor, initiator and reviewer separate, showing the acting human", () => {
    render(<AuditEventScreen route={eventRoute} read={readyEventRead} auditAccess />);
    expect(screen.getByText("Actor kind: human")).toBeVisible();
    expect(screen.getByText("Actor: fixture-operator-b")).toBeVisible();
    expect(screen.getByText("Initiator: fixture-initiator-a")).toBeVisible();
    expect(screen.getByText("Reviewer: fixture-operator-b")).toBeVisible();
    expect(screen.getByText("Reason: Recorded approval rationale")).toBeVisible();
    expect(screen.getByText("Phase: Approval")).toBeVisible();
    expect(screen.getByText("Correlation ID: corr-remediation-042")).toBeVisible();
  });

  it("Grounded round-7 (F7): a preserved empty-string follow-up payload column renders 'empty on the record', never Unknown", () => {
    // The adapter PRESERVES "" as a record anomaly; followupValue must name
    // it explicitly — Field's value || "Unknown" would mask the anomaly.
    render(
      <AuditEventScreen
        route={eventRoute}
        read={{
          status: "ready",
          event: {
            ...approvalEvent,
            type: "apifrontend.followup.answer_delivered",
            category: "followup",
            question: "",
            answer: "",
            contextAsOf: "2026-02-01T09:55:00Z",
            mcpSessionId: "sess-fu-1",
            refusalReason: "",
            boundPrincipal: "operator-b",
            requestedRrId: "rr-42",
            followupExchangeId: "ex-42",
          },
        }}
        auditAccess
      />,
    );
    expect(screen.getByText("Follow-up question: empty on the record")).toBeVisible();
    expect(screen.getByText("Follow-up answer: empty on the record")).toBeVisible();
    expect(screen.getByText("Refusal reason: empty on the record")).toBeVisible();
    // Non-empty columns render verbatim.
    expect(screen.getByText("Context as of: 2026-02-01T09:55:00Z")).toBeVisible();
    expect(screen.getByText("Follow-up session: sess-fu-1")).toBeVisible();
    // OCR escalation (sibling sweep): the eighth payload column renders
    // beside its seven siblings — the exact query↔outcome link.
    expect(screen.getByText("Follow-up exchange ID: ex-42")).toBeVisible();
    // #421 sweep pin: the bound-principal / requested-RR columns are part
    // of the #397 payload contract (AU-3 sanitized-but-complete
    // attribution, SOC2 CC7.2) — deleting either Field must flip this RED.
    // The followupValue || "Unknown" regression is caught by the
    // empty-string arms above (these fixture values are non-empty, so a
    // fallback would still render them verbatim).
    expect(screen.getByText("Bound principal: operator-b")).toBeVisible();
    expect(screen.getByText("Requested RR ID: rr-42")).toBeVisible();
  });

  it("UT-CONSOLE-496-003: a whitespace-only refusal_reason on the event detail names the empty anomaly, agreeing with the refusal alert on the same value", () => {
    // CONTRACT: the Refusal reason row keys on isTrimEmptyReason — the
    // same single rule as the refusal alert (whose arm is pinned in
    // followup-transcript.test on the same value shape) — so the two
    // prose arms on one audit surface cannot disagree; every other
    // payload field keeps the ""-only rule (the whitespace question
    // below stays verbatim, pinned by its own cells). FedRAMP SI-10 / AU-2.
    render(
      <AuditEventScreen
        route={eventRoute}
        read={{
          status: "ready",
          event: {
            ...approvalEvent,
            type: "apifrontend.followup.out_of_scope_refused",
            category: "followup",
            question: " ",
            refusalReason: " ",
          },
        }}
        auditAccess
      />,
    );
    expect(screen.getByText("Refusal reason: empty on the record")).toBeVisible();
    // The other fields are NOT trim-aware: a whitespace-only question
    // is server-owned text, never named as the empty anomaly (a
    // trim-aware followupValue regression would flip this RED) — and
    // the row itself must EXIST with the raw whitespace (a drop-row or
    // "Unknown" regression would flip the raw-text pin).
    expect(screen.queryByText("Follow-up question: empty on the record")).toBeNull();
    expect(screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "Follow-up question:  ")).toBeVisible();
    // Whitespace-PADDED content stays verbatim and untrimmed — the row
    // never trims real content into the anomaly arm.
    cleanup();
    render(
      <AuditEventScreen
        route={eventRoute}
        read={{
          status: "ready",
          event: {
            ...approvalEvent,
            type: "apifrontend.followup.out_of_scope_refused",
            category: "followup",
            refusalReason: " x ",
          },
        }}
        auditAccess
      />,
    );
    expect(screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "Refusal reason:  x ")).toBeVisible();
    // No inline comment prose may render as DOM text on this screen —
    // // lines inside a JSX fragment's children compile as visible
    // text; any comment string appearing here is the misplaced-block
    // regression class.
    expect(document.body.textContent).not.toMatch(/is the one payload field|keeps the ""-only rule/);
  });

  it("renders the optional qualified-read context honestly when supplied, Unknown when absent", () => {
    render(
      <AuditEventScreen
        route={eventRoute}
        read={{
          status: "ready",
          event: {
            ...approvalEvent,
            type: "approval.decided.event",
            severity: "high",
            clusterId: "fixture-cluster-a",
            namespace: "payments",
            legalHold: true,
            retentionDays: 365,
          },
        }}
        auditAccess
      />,
    );
    expect(screen.getByText("Severity: high")).toBeVisible();
    expect(screen.getByText("Cluster: fixture-cluster-a")).toBeVisible();
    expect(screen.getByText("Namespace: payments")).toBeVisible();
    expect(screen.getByText("Legal hold: Yes")).toBeVisible();
    expect(screen.getByText("Retention days: 365")).toBeVisible();
    render(<AuditEventScreen route={eventRoute} read={readyEventRead} auditAccess />);
    expect(screen.getByText("Severity: Unknown")).toBeVisible();
    expect(screen.getByText("Legal hold: Unknown")).toBeVisible();
  });

  it("returns to the same scoped list, preserving the case filter", () => {
    render(<AuditEventScreen route={eventRoute} read={readyEventRead} auditAccess />);
    expect(screen.getByRole("link", { name: "Back to audit trail" })).toHaveAttribute("href", "/audit?case=case-lifecycle-1");
  });

  it("links event detail from the list with the scoped query preserved", () => {
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    expect(screen.getByRole("link", { name: "Open event event-lc-approval" })).toHaveAttribute(
      "href",
      "/audit/events/event-lc-approval?case=case-lifecycle-1",
    );
  });

  it("echoes the requested reference when a readable read has no matching event", () => {
    render(<AuditEventScreen route={eventRoute} read={{ status: "ready" }} auditAccess />);
    expect(screen.getByText(/Requested reference — eventId: event-lc-approval/)).toBeVisible();
    expect(screen.getByText(/filter case: case-lifecycle-1/)).toBeVisible();
  });
});

describe("UT-CONSOLE-114-AUD4: strictly read-only audit surface (AU-9)", () => {
  it("offers no mutation, export or retry affordances and issues no requests", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    render(<AuditTrailScreen route={listRoute} read={readyListRead} auditAccess />);
    render(<AuditEventScreen route={eventRoute} read={readyEventRead} auditAccess />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/export|delete|clear|edit|download/i)).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});
