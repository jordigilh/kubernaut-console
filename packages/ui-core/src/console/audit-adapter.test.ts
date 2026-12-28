import { describe, expect, it, vi } from "vitest";
import { createAuditLifecycleAdapter, FOLLOWUP_PAYLOAD_COLUMNS, type AuditLifecyclePageRead } from "./audit-adapter";

const apiEvent = {
  id: "evt-1",
  version: "1.0",
  time: "2026-02-01T09:10:00Z",
  phase: "Approval",
  category: "approval",
  type: "approval.decided.event",
  action: "approval.decided",
  outcome: "approved",
  actor: { kind: "human", name: "operator-b" },
  acting_user: "operator-b",
  initiator: "initiator-a",
  reviewer: "operator-b",
  reason: "Recorded rationale",
  policy_ref: "approval-fixture",
  resource: "checkout",
  severity: "high",
  cluster_id: "cluster-a",
  namespace: "payments",
  legal_hold: true,
  retention_days: 365,
};

const apiPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  correlation_id: "corr-1",
  case_id: "case-1",
  completeness: "complete",
  truncated: false,
  retention: { min_retention_days: 90, has_legal_hold: true },
  paging: { total: 2, limit: 50, offset: 0, has_more: false, next_cursor: "" },
  events: [apiEvent],
  ...overrides,
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function adapterWith(fetchImpl: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>, getToken?: () => string) {
  return createAuditLifecycleAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, getToken });
}

describe("UT-CONSOLE-397-023: follow-up payload columns — pass-through and whole-page fail-closed on wrong types", () => {
  it("maps the follow-up family's typed payload columns onto the record (validate-and-throw convention)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{
        ...apiEvent,
        id: "evt-fu-1",
        type: "apifrontend.followup.answer_delivered",
        question: "what changed?",
        answer: "the deployment scaled to 3",
        context_as_of: "2026-02-01T09:55:00Z",
        mcp_session_id: "sess-fu-1",
        refusal_reason: "",
        bound_principal: "operator-b",
        requested_rr_id: "rr-42",
      }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("ready");
    expect(read.lifecycle?.events[0]).toMatchObject({
      question: "what changed?",
      answer: "the deployment scaled to 3",
      contextAsOf: "2026-02-01T09:55:00Z",
      mcpSessionId: "sess-fu-1",
      // OCR round-3 (medium 20): an empty string is PRESERVED on
      // followup-typed rows — a record anomaly, never silently absent.
      // OCR round-4 (boundary): the null/undefined arm stays ABSENT —
      // only "" is the preserved anomaly; a null column is an honestly
      // unset column.
      refusalReason: "",
      boundPrincipal: "operator-b",
      requestedRrId: "rr-42",
    });
  });

  it("OCR escalation: EVERY payload column in the frozen list is gated — a non-followup row carrying any one of them fails the page closed (single-list probe)", async () => {
    // The gate reads the SAME COLUMNS list as the mapping; this probe
    // pins that no column can ride outside the fail-closed family.
    for (const [wireKey] of FOLLOWUP_PAYLOAD_COLUMNS) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
        events: [{ ...apiEvent, id: `evt-gate-${wireKey}`, type: "approval.decided.event", [wireKey]: "x" }],
      })));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read.status, wireKey).toBe("unavailable");
    }
  });

  it("#438 / r5040284803: followup_exchange_id passes through as followupExchangeId — the documented \"\" no-link encoding maps to ABSENT on any row", async () => {
    // The exchange-level query↔outcome link (#2899 amendment): nonempty on
    // exchange rows; "" is the DOCUMENTED no-link encoding (pre-upgrade
    // rows, lifecycle events, pre-acceptance refusals — never corruption).
    // CodeRabbit r6490775600: on a NON-followup row "" is schema-conformant
    // (shared-schema optional field) — the page stays READY and the record
    // gains no phantom exchange-id field; ordinary audit evidence never
    // depends on how the provider encodes an absent link. On a followup row
    // "" likewise maps to absent — the projection's no-link path.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [
        { ...apiEvent, id: "evt-fu-x", type: "apifrontend.followup.query_received", question: "what changed?", followup_exchange_id: "ex-42" },
        { ...apiEvent, id: "evt-fu-legacy", type: "apifrontend.followup.query_received", question: "old one", followup_exchange_id: "" },
        { ...apiEvent, id: "evt-approval-blank", type: "approval.decided.event", followup_exchange_id: "" },
      ],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("ready");
    expect(read.lifecycle?.events[0]).toMatchObject({ followupExchangeId: "ex-42" });
    expect(read.lifecycle?.events[1].followupExchangeId).toBeUndefined();
    expect(read.lifecycle?.events[2].followupExchangeId).toBeUndefined();
  });

  it("#438 / r5040284803: a wrong-typed followup_exchange_id fails the whole page closed; a non-followup row carrying it fails too (family gate)", async () => {
    // The exchange id joins the #397 validate-and-throw family: a
    // wrong-typed value never silently drops (a false "no link" would
    // fabricate a FIFO misattribution), and the column on a
    // non-followup-typed row is the discriminator-dropped shape.
    const wrongTyped = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-fu-bad-x", type: "apifrontend.followup.answer_delivered", followup_exchange_id: 42 }],
    })));
    expect((await adapterWith(wrongTyped).read("corr-1")).status).toBe("unavailable");

    const nonFollowup = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-fu-nofamily-x", type: "approval.decided.event", followup_exchange_id: "ex-42" }],
    })));
    expect((await adapterWith(nonFollowup).read("corr-1")).status).toBe("unavailable");
  });

  it("Grounded round-10: a BLANKED payload column on a NON-followup row fails the page closed (the redaction-layer arm of the gate)", async () => {
    // The gate deliberately treats "" as present payload — a redaction
    // layer that blanks a column on a row whose type discriminator was
    // dropped must not silently pass the row through.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-blanked-notype", type: "approval.decided.event", question: "" }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
  });

  it("Grounded round-10: a NEAR-MISS followup type prefix carrying payload columns fails closed (incidental no longer — pinned)", async () => {
    // "apifrontend.followup" (no trailing dot) and "apifrontend.followupX"
    // are NOT family members — payload-carrying rows under them are the
    // discriminator-dropped shape, not a followup row.
    // Grounded round-11 (O5): the empty-suffix boundary joins the pinned
    // near-misses — "apifrontend.followup." (trailing dot) is malformed,
    // not a family member.
    for (const nearMiss of ["apifrontend.followup", "apifrontend.followupX", "apifrontend.followup."]) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
        events: [{ ...apiEvent, id: `evt-nearmiss-${nearMiss}`, type: nearMiss, question: "what changed?" }],
      })));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read.status).toBe("unavailable");
    }
  });

  it("a null follow-up payload column maps to absent — only the empty string is the preserved anomaly", async () => {
    // OCR round-4 (boundary): followupString's null/undefined arm returns
    // undefined (absent) while "" is preserved — both arms of the same
    // gate, pinned separately so neither can drift into the other.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{
        ...apiEvent,
        id: "evt-fu-null",
        type: "apifrontend.followup.answer_delivered",
        question: "what changed?",
        answer: "scaled to 3",
        context_as_of: null,
      }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("ready");
    expect(read.lifecycle?.events[0].contextAsOf).toBeUndefined();
  });

  it("a wrong-typed answer fails the whole page closed as malformed, never a silent drop (AC-6 fail-closed)", async () => {
    // Round-2 finding 5: silently dropping a wrong-typed answer would
    // fabricate a false "answer not recorded" degradation downstream.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-fu-bad", type: "apifrontend.followup.answer_delivered", answer: { nested: "object" } }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
  });

  it("a payload-carrying row WITHOUT a followup type fails the page closed (discriminator dropped by a redaction layer)", async () => {
    // Round-1 store finding 8: a redaction layer dropping the type
    // discriminator would silently vanish the transcript's exchanges;
    // the payload-without-type shape is malformed instead.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-fu-notype", question: "what changed?", answer: "scaled to 3" }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
  });

  it("a non-followup row carrying a followup payload column via an unrelated future type is a contract coupling, still fail-closed", async () => {
    // Deliberate contract coupling (recorded in the plan): the payload
    // columns are followup-family-only — a future non-followup type
    // legitimately carrying e.g. requested_rr_id must fail the page here
    // and be re-classified in the adapter when that type exists.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: "evt-future", type: "apifrontend.config.reloaded", requested_rr_id: "rr-42" }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
  });
});

describe("UT-CONSOLE-114-LIVE1: adapter maps the frozen kubernaut#2749 contract", () => {
  it("maps a success page onto the sanitized record seam with actor and acting user distinct", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage()));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(fetchImpl.mock.calls[0][0]).toBe("/api/v1/console/audit/lifecycle?correlation_id=corr-1&limit=50");
    expect(read.status).toBe("ready");
    expect(read.hasMore).toBe(false);
    const event = read.lifecycle?.events[0];
    expect(event).toMatchObject({
      id: "evt-1",
      caseId: "case-1",
      correlationId: "corr-1",
      version: "1.0",
      time: "2026-02-01T09:10:00Z",
      phase: "Approval",
      category: "approval",
      type: "approval.decided.event",
      action: "approval.decided",
      outcome: "approved",
      actor: { kind: "human", name: "operator-b" },
      actingUser: "operator-b",
      initiator: "initiator-a",
      reviewer: "operator-b",
      reason: "Recorded rationale",
      policy: "approval-fixture",
      resource: "checkout",
      severity: "high",
      clusterId: "cluster-a",
      namespace: "payments",
      legalHold: true,
      retentionDays: 365,
    });
    expect(read.completeness).toBe("complete");
    expect(read.retention).toBe("Minimum 90 days, legal hold");
    expect(read.paging).toBe("2 events on record");
  });

  it("keeps a delegated service actor distinct from the human it acts for (AU-3)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, actor: { kind: "service", name: "fixture-orchestrator-service" }, acting_user: "operator-a" }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.lifecycle?.events[0].actor).toEqual({ kind: "service", name: "fixture-orchestrator-service" });
    expect(read.lifecycle?.events[0].actingUser).toBe("operator-a");
  });

  it("carries cursor and bounded limit, and attaches a Bearer token only when supplied", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage()));
    await adapterWith(fetchImpl, () => "tok-1").read("corr-1", { cursor: "cur-2", limit: 500 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/v1/console/audit/lifecycle?correlation_id=corr-1&limit=50&cursor=cur-2");
    expect(init.headers).toMatchObject({ Authorization: "Bearer tok-1" });
    const fetchImpl2 = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage()));
    await adapterWith(fetchImpl2, () => "").read("corr-1", { limit: 200 });
    const [, init2] = fetchImpl2.mock.calls[0];
    expect((init2.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it.each([
    ["empty", "empty"],
    ["partial", "partial"],
    ["stale", "stale"],
    ["unavailable", "unavailable"],
  ])("maps contract state %s to read status %s", async (contractState, expected) => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({ state: contractState })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe(expected);
  });

  it("maps paging continuation signals (partial ⟺ has_more, truncated)", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(apiPage({ state: "partial", paging: { total: 220, limit: 200, offset: 0, has_more: true, next_cursor: "cur-9" }, truncated: true })));
    const read = await adapterWith(fetchImpl).read("corr-1", { limit: 200 });
    expect(read.hasMore).toBe(true);
    expect(read.nextCursor).toBe("cur-9");
    expect(read.completeness).toBe("complete (truncated)");
    expect(read.paging).toBe("220 events on record, more pages available");
  });
});

describe("UT-CONSOLE-334-003: adapter fails closed on an event id a route cannot address (#334 identity gate)", () => {
  it("fails a served event whose id is a dot segment closed as unavailable, mirroring the executions row gate", async () => {
    // A ".." event id can never compose its own /audit/events/:eventId
    // address (formatConsoleRoute throws on it); the adapter treats it as a
    // malformed event — the same fail-closed row validation executions-read
    // carries — instead of letting a screen link crash on it later.
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [{ ...apiEvent, id: ".." }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
  });

  it("one malformed dot-segment id withholds the whole page including its valid siblings (explicit whole-page contract; never a silent subset)", async () => {
    // Arm (b) of the explicit contract (audit-adapter.ts validAuditEventReference
    // doc): one unaddressable event id fails the WHOLE page closed as
    // unavailable — the same whole-read row validation every sibling adapter
    // applies (executions wireRow, investigations/resources/clusters/
    // workflows/policy-context/policy-scope wire mappings). A valid sibling
    // (evt-1) is intentionally withheld with the page, never served as a
    // silent subset (AC-6 fail-closed).
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [apiEvent, { ...apiEvent, id: ".." }],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a malformed event.");
    expect(read.lifecycle).toBeUndefined();
  });
});

describe("UT-CONSOLE-114-LIVE2: adapter fails closed on every ambiguity (AU-9/AC-6 honest states)", () => {
  it("maps 403 to forbidden (SAR denial on the narrow grant)", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ state: "forbidden" }, 403));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read).toMatchObject({ status: "forbidden" });
    expect(read.lifecycle).toBeUndefined();
  });

  it("maps 401 to forbidden with an authentication message", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ title: "Unauthorized" }, 401));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("forbidden");
    expect(read.message).toMatch(/Authentication is required/);
  });

  it("maps the contract's state-only 404 envelope to missing, and a non-contract 404 to unavailable", async () => {
    const contract404 = vi.fn(async () => jsonResponse({ state: "not_found", request_id: "req-1", message: "no audit lifecycle found for the correlation id" }, 404));
    const missing = await adapterWith(contract404).read("corr-1");
    expect(missing.status).toBe("missing");
    expect(missing.lifecycle).toBeUndefined();
    const endpoint404 = vi.fn(async () => new Response("<html>not found</html>", { status: 404, headers: { "content-type": "text/html" } }));
    const read = await adapterWith(endpoint404).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toMatch(/not available in this deployment/);
  });

  it("maps a 400 problem envelope, 503, network failure and malformed bodies to unavailable", async () => {
    const bad = vi.fn(async () => jsonResponse({ detail: "correlation_id must not be empty" }, 400));
    expect((await adapterWith(bad).read("corr-1")).message).toMatch(/correlation_id must not be empty/);
    const down = vi.fn(async () => jsonResponse({ state: "unavailable" }, 503));
    expect((await adapterWith(down).read("corr-1")).message).toMatch(/HTTP 503/);
    const unreachable = vi.fn(async () => { throw new TypeError("network"); });
    expect((await adapterWith(unreachable).read("corr-1")).message).toMatch(/could not be reached/);
    const unknownState = vi.fn(async () => jsonResponse(apiPage({ state: "surprise" })));
    expect((await adapterWith(unknownState).read("corr-1")).message).toMatch(/unknown state/);
    const malformedEvent = vi.fn(async () => jsonResponse(apiPage({ events: [{ id: "", time: "x", action: "y", outcome: "z" }] })));
    expect((await adapterWith(malformedEvent).read("corr-1")).message).toMatch(/malformed/);
    const nonJson = vi.fn(async () => new Response("nope", { status: 200, headers: { "content-type": "text/plain" } }));
    expect((await adapterWith(nonJson).read("corr-1")).message).toMatch(/non-JSON/);
  });

  it("treats a service actor without acting_user as a service actor", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({ events: [{ ...apiEvent, actor: { kind: "service", name: "svc" }, acting_user: undefined }] })));
    const read: AuditLifecyclePageRead = await adapterWith(fetchImpl).read("corr-1");
    expect(read.lifecycle?.events[0].actor).toEqual({ kind: "service", name: "svc" });
  });

  it("keeps in-band state-only outcomes honest on a 200 (AC-6 label preserved)", async () => {
    const forbidden = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "forbidden", message: "SAR denial" }));
    const forbiddenRead = await adapterWith(forbidden).read("corr-1");
    expect(forbiddenRead).toMatchObject({ status: "forbidden", message: "SAR denial" });
    expect(forbiddenRead.lifecycle).toBeUndefined();
    const missing = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "not_found" }));
    expect((await adapterWith(missing).read("corr-1")).status).toBe("missing");
    const down = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "unavailable" }));
    expect((await adapterWith(down).read("corr-1")).status).toBe("unavailable");
  });

  it("renders a legal hold without numeric retention days", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({ retention: { has_legal_hold: true } })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.retention).toBe("Legal hold");
  });

  it("fails closed when the token provider rejects instead of escaping read()", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage()));
    const read = await adapterWith(fetchImpl, () => { throw new Error("auth provider down"); }).read("corr-1");
    expect(read).toMatchObject({ status: "forbidden", message: /Authentication is required/ });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("IT-CONSOLE-313-BUDGET: the audit read is bounded", () => {
  it("resolves a stalled non-ok body as the honest timeout, not an open-ended wait", async () => {
    // Since the generated-client migration the client consumes non-ok
    // bodies before the adapter sees the status; without a bound, a stalled
    // 403 body would hang the read forever (the old adapter never read
    // those bodies at all). The default budget makes the wait finite and
    // the outcome the honest timeout.
    const hanging = { status: 403, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchImpl = vi.fn(() => Promise.resolve(hanging)) as unknown as typeof fetch;
    const adapter = createAuditLifecycleAdapter({ fetchImpl, timeoutMs: 5 });
    const read = await adapter.read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read timed out.");
  });
});

// #199: residual mapping arms. Each case is an honesty behavior of the
// sanitized audit seam (SOC2 AU-3/AU-6, ASVS V7.4 evidence): malformed
// contract data never renders a partial record, unknown states keep their
// label, and retention/paging prose reflects exactly what was supplied.
describe("UT-CONSOLE-199-AUDIT: adapter residual mapping arms", () => {
  it("rejects malformed events as unavailable rather than rendering a partial record", async () => {
    const cases: Array<[Partial<typeof apiEvent> | Record<string, unknown>, RegExp]> = [
      [{ actor: { kind: "human" } }, /malformed event/],
      [{ actor: { kind: "robot", name: "robo" } }, /malformed actor/],
      [{ actor: { kind: "human", name: "" } }, /malformed actor/],
      [{ id: undefined } as Record<string, unknown>, /malformed event/],
    ];
    for (const [override] of cases) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        jsonResponse(apiPage({ events: [{ ...apiEvent, ...override }] })));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read).toMatchObject({ status: "unavailable", message: /malformed/ });
    }
  });

  it("fills Unknown for absent version/category and drops wrongly typed retention fields", async () => {
    const sparseEvent = {
      id: "evt-s", time: "2026-02-01T09:10:00Z", action: "approval.decided", outcome: "approved",
      actor: { kind: "service", name: "svc" },
      legal_hold: "yes", retention_days: "one year",
    };
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ events: [sparseEvent] })));
    const read = await adapterWith(fetchImpl).read("corr-1");

    expect(read.status).toBe("ready");
    const event = read.lifecycle?.events[0];
    expect(event?.version).toBe("Unknown");
    expect(event?.category).toBe("Unknown");
    expect(event?.phase).toBeUndefined();
    expect(event?.legalHold).toBeUndefined();
    expect(event?.retentionDays).toBeUndefined();
  });

  it("keeps every state-only outcome honest, with the body message preferred over the default", async () => {
    const stateOnly: Array<[string, string, string | undefined, string]> = [
      ["unavailable", "unavailable", "Optional maintenance window message.", "Optional maintenance window message."],
      ["forbidden", "forbidden", "Custom SAR denial note.", "Custom SAR denial note."],
      ["missing", "missing", undefined, "No lifecycle resolves for this correlation ID in scope."],
      ["forbidden", "forbidden", undefined, "The wired capability source does not include audit read access."],
      ["garbage_state", "unavailable", undefined, "The audit lifecycle read returned an unknown state."],
    ];
    for (const [state, expected, message, expectedMessage] of stateOnly) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        jsonResponse({ state, ...(message !== undefined ? { message } : {}) }));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read).toMatchObject({ status: expected, message: expectedMessage });
      expect(read.lifecycle).toBeUndefined();
    }
  });

  it("treats a success page without a reviewable lifecycle as unavailable", async () => {
    for (const override of [{ events: "not-an-array" }, { correlation_id: "" }, { case_id: "" }] as Array<Record<string, unknown>>) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage(override)));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read).toMatchObject({ status: "unavailable", message: /malformed page/ });
    }
  });

  it("prose-arms: retention days without hold, boundless paging and a singular record count read exactly as supplied", async () => {
    const daysOnly = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ retention: { min_retention_days: 30, has_legal_hold: false } })));
    const daysRead = await adapterWith(daysOnly).read("corr-1");
    expect(daysRead.retention).toBe("Minimum 30 days");

    const singular = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ paging: { total: 1, has_more: true, next_cursor: "cursor-2" } })));
    const singleRead = await adapterWith(singular).read("corr-1");
    expect(singleRead.paging).toBe("1 event on record, more pages available");
    expect(singleRead.hasMore).toBe(true);
    expect(singleRead.nextCursor).toBe("cursor-2");
    expect(singleRead.total).toBe(1);

    const noPaging = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ paging: { has_more: false }, retention: {}, completeness: "" })));
    const plainRead = await adapterWith(noPaging).read("corr-1");
    expect(plainRead.paging).toBe("Unknown");
    expect(plainRead.retention).toBe("Unknown");
    expect(plainRead.completeness).toBe("Unknown");
    expect(plainRead.total).toBeUndefined();
  });

  it("a 400 rejection falls back from the problem detail to the title and then to the plain message", async () => {
    const titled = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ title: "correlation_id is malformed", status: 400 }, 400));
    const titledRead = await adapterWith(titled).read("corr-1");
    expect(titledRead).toMatchObject({ status: "unavailable", message: "The audit lifecycle read rejected the request: correlation_id is malformed" });

    const bare = new Response("Bad Request", { status: 400 });
    const bareRead = await adapterWith(vi.fn(async () => bare)).read("corr-1");
    expect(bareRead).toMatchObject({
      status: "unavailable",
      message: "The audit lifecycle read rejected the request.",
    });
  });
});
describe("IT-CONSOLE-313-BUDGET-2: the total budget spans token and success body", () => {
  it("bounds a stalling token provider: the read resolves as the honest timeout, never a hang", async () => {
    // CodeRabbit re-review finding: the timeoutMs option promises a TOTAL
    // budget; the deadline must span token acquisition, not start after it.
    const stallingToken = () => new Promise<string>(() => { /* never */ });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const adapter = createAuditLifecycleAdapter({ getToken: stallingToken, fetchImpl, timeoutMs: 5 });
    const read = await adapter.read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bounds a stalled 200 body: the read resolves as the honest timeout, never a hang", async () => {
    // CodeRabbit re-review finding: the deadline must stay active through
    // the success-body read — a 200 whose headers arrive but whose body
    // stalls resolves as the timeout (the other adapters' whole-call
    // invariant), not an open-ended wait.
    const hanging = { status: 200, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchImpl = vi.fn(() => Promise.resolve(hanging)) as unknown as typeof fetch;
    const adapter = createAuditLifecycleAdapter({ fetchImpl, timeoutMs: 5 });
    const read = await adapter.read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read timed out.");
  });

  it("keeps the non-JSON honest state for a body that arrives unparsable within the budget", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("nope", { status: 200, headers: { "content-type": "text/plain" } }))) as unknown as typeof fetch;
    const adapter = createAuditLifecycleAdapter({ fetchImpl, timeoutMs: 200 });
    const read = await adapter.read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned a non-JSON response.");
  });
});

describe("IT-CONSOLE-313-BUDGET-3: the deadline sentinel cannot collide with a token value", () => {
  it("treats a getToken() that resolves to the literal string 'timeout' as a Bearer token, not deadline completion", async () => {
    // CodeRabbit re-review finding: the race sentinel must be unique. A
    // provider returning the string "timeout" is an ordinary (odd but legal)
    // token; the read proceeds and issues the request with it as the Bearer
    // value instead of fabricating a timeout outcome.
    const page = apiPage();
    const fetchImpl = vi.fn(async () => jsonResponse(page)) as unknown as typeof fetch;
    const adapter = createAuditLifecycleAdapter({ getToken: () => "timeout", fetchImpl });
    const read = await adapter.read("corr-1");
    expect(read.status).toBe("ready");
    const [url, init] = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/console/audit/lifecycle?correlation_id=corr-1&limit=50");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer timeout");
  });
});


// #429 fold B: the audit-adapter's non-trim-gated `string` helper folds onto
// the #402 canonical nonEmptyString (packages/ui-core/src/lib/non-empty-string.ts)
// — TRIM-gated, passing values untrimmed. A whitespace-only string is now as
// empty as "" (the family decision non-empty-string.ts names). Every flip is
// toward fail-closed or honest degradation. Control objectives: FedRAMP
// AU-2/AU-3 (audit evidence is validated, never fabricated from whitespace),
// SI-10 (input validation at the adapter gate), ASVS V5.1/V4.
describe("UT-CONSOLE-429-AUD-101: the nonEmptyString fold — whitespace-only fields fail closed or degrade honestly", () => {
  it("fails the whole page closed on whitespace-only event identity and required fields (malformed event)", async () => {
    // Pre-fold these were RECORDED verbatim: validRouteParameter(" ") is true
    // (routes.ts rejects only ""/./..), so a whitespace id even rendered.
    for (const override of [
      { id: " " },
      { time: " " },
      { action: " " },
      { outcome: " " },
      { actor: { kind: "human", name: " " } },
    ] as Array<Record<string, unknown>>) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        jsonResponse(apiPage({ events: [{ ...apiEvent, ...override }] })));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read).toMatchObject({ status: "unavailable", message: /malformed/ });
    }
  });

  it("fails the page closed on whitespace-only correlation_id and case_id (pre-fold they were truthy and rendered)", async () => {
    for (const override of [{ correlation_id: " " }, { case_id: " " }]) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage(override)));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read).toMatchObject({ status: "unavailable", message: /malformed page/ });
    }
  });

  it("degrades whitespace-only version/category/completeness to Unknown and drops a whitespace actingUser", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({
        completeness: " ",
        events: [{ ...apiEvent, version: " ", category: " ", acting_user: " " }],
      })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("ready");
    const event = read.lifecycle?.events[0];
    expect(event?.version).toBe("Unknown");
    expect(event?.category).toBe("Unknown");
    expect(event?.actingUser).toBeUndefined();
    expect(read.completeness).toBe("Unknown");
  });

  it("withholds a whitespace-only nextCursor (conservative has-more without a token) and never surfaces it", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ paging: { total: 2, limit: 50, offset: 0, has_more: true, next_cursor: " " } })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.hasMore).toBe(true);
    expect(read.nextCursor).toBeUndefined();
  });

  it("falls back from a whitespace-only body message to the pinned state-only default", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "missing", message: " " }));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read).toMatchObject({ status: "missing", message: "No lifecycle resolves for this correlation ID in scope." });
  });

  it("falls back from whitespace-only problem detail/title on a 400 to the plain rejection message", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ title: " ", detail: " " }, 400));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read).toMatchObject({ status: "unavailable", message: "The audit lifecycle read rejected the request." });
  });

  it("parity: a whitespace-only state stays the honest unknown state, and a whitespace-only 404 state stays undeployed", async () => {
    const unknown = await adapterWith(vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: " " }))).read("corr-1");
    expect(unknown).toMatchObject({ status: "unavailable", message: "The audit lifecycle read returned an unknown state." });
    const notFound = await adapterWith(vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: " " }, 404))).read("corr-1");
    expect(notFound).toMatchObject({ status: "unavailable", message: "The audit lifecycle read is not available in this deployment." });
  });
});

// #429 fold C: the plain-literal STATE_MAP folds onto the null-prototype map
// (the #428-fixed __proto__ prototype-chain defect, session-transcript-read.ts
// reference). A body with state "__proto__" resolved to Object.prototype — a
// truthy non-status that sailed past the undefined check. Vocabulary is NOT
// folded: the audit family's eight wire keys (including `missing`) stay.
// Control objectives: ASVS V5.1 (anti-prototype-pollution), AU-2/AU-3.
describe("UT-CONSOLE-429-AUD-102: the null-prototype STATE_MAP fold", () => {
  it("fails closed on state __proto__ (pre-fold it sailed past the undefined check as Object.prototype)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(apiPage({ state: "__proto__" })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read).toMatchObject({ status: "unavailable", message: "The audit lifecycle read returned an unknown state." });
    expect(read.lifecycle).toBeUndefined();
  });

  it("parity: every vocabulary key still maps, including the audit family's `missing` wire label", async () => {
    const expected = {
      success: "ready", empty: "empty", partial: "partial", stale: "stale",
      unavailable: "unavailable", forbidden: "forbidden", not_found: "missing", missing: "missing",
    } as const;
    for (const [state, status] of Object.entries(expected)) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        jsonResponse(state === "success" || state === "empty" || state === "partial" || state === "stale"
          ? apiPage({ state, events: state === "empty" ? [] : [apiEvent] })
          : { state }));
      const read = await adapterWith(fetchImpl).read("corr-1");
      expect(read.status).toBe(status);
    }
  });
});

// #424: deadline-race losing-promise hygiene. Control objectives: FedRAMP
// AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
// asynchronous work, ASVS V4/V5.1 fail-closed error handling. When the
// deadline wins a race, the losing work promise keeps running; if it later
// REJECTS, the rejection must be absorbed by a noop catch — never surface
// as an unhandled promise rejection after the read settled (#424 defect 1).
// HONEST CELL STATUS (#424 plan §3 probe receipt): Promise.race itself
// attaches handlers to every participant, so these cells PIN the
// no-unhandled-rejection invariant rather than discriminating the noop
// catch — the catch is canonical-form belt-and-braces; they stay green
// with the catch removed, the invariant they pin does not.
describe("UT-CONSOLE-424-001: late-loser race hygiene (deadline wins, the loser rejects later)", () => {
  it("positive control: the unhandledRejection spy wiring is exercised — a deliberate unhandled rejection IS captured", async () => {
    // Without this arm the not.toHaveBeenCalled() assertions below are
    // unfalsifiable (a spy that never fires proves nothing about the
    // wiring). The deliberate rejection is absorbed by the process
    // listener before vitest's own handler sees it (probed).
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      Promise.reject(new Error("deliberate positive control"));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting token provider after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectToken: (reason?: unknown) => void = () => {};
      const getToken = () => new Promise<string>((_, reject) => { rejectToken = reject; });
      const fetchImpl = vi.fn();
      const adapter = createAuditLifecycleAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, getToken, timeoutMs: 5 });
      const read = await adapter.read("corr-1");
      expect(read.status).toBe("unavailable");
      expect(read.message).toBe("The audit lifecycle read timed out.");
      expect(fetchImpl).not.toHaveBeenCalled();
      // The loser settles LATE (the read already returned): its rejection must be absorbed.
      rejectToken(new Error("idp finally failed"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting transport after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectTransport: (reason?: unknown) => void = () => {};
      const fetchImpl = vi.fn(() => new Promise((_resolve, reject) => { rejectTransport = reject; })) as unknown as typeof fetch;
      const adapter = createAuditLifecycleAdapter({ fetchImpl, timeoutMs: 5 });
      const read = await adapter.read("corr-1");
      expect(read.status).toBe("unavailable");
      expect(read.message).toBe("The audit lifecycle read timed out.");
      // The transport stage RAN (CodeRabbit round: without this, a stall
      // past the deadline before the fetch keeps rejectTransport a no-op
      // and the cell passes vacuously).
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      rejectTransport(new Error("network finally gone"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting success body after a deadline win stays the honest timeout (the race resolves the deadline symbol), never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchImpl = vi.fn(() => Promise.resolve(response)) as unknown as typeof fetch;
      const adapter = createAuditLifecycleAdapter({ fetchImpl, timeoutMs: 5 });
      const read = await adapter.read("corr-1");
      expect(read.status).toBe("unavailable");
      // The deadline symbol won the body race; the honest timeout arm fires
      // (the former `=== "timeout"` string check never could as a deadline
      // check — #424 defect 2). The body stage RAN before the late
      // rejection (CodeRabbit round: the call assertion kills the vacuous
      // pass; the fetch-to-json path is pure microtasks, so no timer can
      // interleave — deterministic, never flaky).
      expect(read.message).toBe("The audit lifecycle read timed out.");
      expect(json).toHaveBeenCalledTimes(1);
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a 200 body that IS the string \"timeout\" reports the unknown state, never a timeout (the string check was live as a body-value check — CodeRabbit round)", async () => {
    // Pre-fix receipt: `body === "timeout"` matched this body and reported
    // "The audit lifecycle read timed out." Post-fix the symbol comparison
    // lets the body flow to mapPage — same unavailable status, honest
    // message (plan §5 receipted delta).
    const fetchImpl = vi.fn(async () => jsonResponse("timeout"));
    const read = await createAuditLifecycleAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch }).read("corr-1");
    expect(read.status).toBe("unavailable");
    expect(read.message).toBe("The audit lifecycle read returned an unknown state.");
  });
});

// The empty-string boundary arms (ruling: docs/tests/415/IMPLEMENTATION_
// PLAN.md §1), pinned together — "" is a preserved record anomaly;
// null/undefined stay honestly absent.
// Control objectives: FedRAMP AU-2/AU-3, SI-10; OWASP ASVS V5.1.
describe("UT-CONSOLE-415-001: followupString's empty-string boundary — \"\" preserved, null/undefined absent (the shared mapping arm; per-column arms ride one call site)", () => {
  it("maps a followup row with question \"\", answer null, context_as_of \"\" onto preserved-\"\"/absent-null fields", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(apiPage({
      events: [
        {
          ...apiEvent,
          id: "evt-fu-blank",
          type: "apifrontend.followup.answer_delivered",
          question: "",
          answer: null,
          context_as_of: "",
          mcp_session_id: "sess-fu-1",
        },
        // The undefined arm (gate round: the comment claimed null/undefined
        // and only null was probed): a row that omits seven of the eight
        // content columns maps them to undefined — an honestly unset
        // column, the same absent shape as null.
        {
          ...apiEvent,
          id: "evt-fu-omitted",
          type: "apifrontend.followup.answer_delivered",
          question: "",
        },
      ],
    })));
    const read = await adapterWith(fetchImpl).read("corr-1");
    expect(read.status).toBe("ready");
    expect(read.lifecycle?.events[0]).toMatchObject({
      question: "",
      contextAsOf: "",
      mcpSessionId: "sess-fu-1",
    });
    // The absent arms: null AND key-omitted are honestly unset columns,
    // never "" — on the content columns only the exact empty string is
    // the preserved anomaly (the exchange-id "" no-link encoding is a
    // DIFFERENT, already-ruled convention, pinned by its own cells in
    // this suite — not by this describe).
    expect(read.lifecycle?.events[0].answer).toBeUndefined();
    expect(read.lifecycle?.events[1]).toMatchObject({ id: "evt-fu-omitted", question: "" });
    // Every column the omitted row drops is asserted absent — the row
    // cannot pass on a partial mapping defect.
    expect(read.lifecycle?.events[1].answer).toBeUndefined();
    expect(read.lifecycle?.events[1].contextAsOf).toBeUndefined();
    expect(read.lifecycle?.events[1].mcpSessionId).toBeUndefined();
    expect(read.lifecycle?.events[1].refusalReason).toBeUndefined();
    expect(read.lifecycle?.events[1].boundPrincipal).toBeUndefined();
    expect(read.lifecycle?.events[1].requestedRrId).toBeUndefined();
    expect(read.lifecycle?.events[1].followupExchangeId).toBeUndefined();
  });
});
