import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
  approvalRefMarkerFromSessionEventPayload,
  isApprovalRefCandidate,
  isApprovalRefMarker,
  liveRarApprovalRef,
  verifyApprovalRefAgainstApprovalsList,
} from "./approval-ref";
import type { ApprovalListItem } from "./approval-review";

// Control objectives: ASVS V4.1/V5.1 — the
// approval_ref candidate is UNTRUSTED INPUT (forward-only legacy sessions
// keep the model-authored rr_id hint forever) and every
// candidate must be verified against the authoritative approvals read
// before it backs any link; FedRAMP AU-2/AU-3 — verification asserts
// EXISTENCE only, never decision attribution (owner-accepted adjacency
// residual).

// Anchored to THIS file's location, never the runner's cwd: the census
// must not depend on where vitest was launched from.
const srcRoot = resolve(import.meta.dirname, "..");

// Walks ALL production source under the package's src (every .ts/.tsx
// outside tests/stories), so a new stray literal in any file fails the
// census — not only files remembered when the cell was written. Paths
// are reported relative to srcRoot: a same-named file in another
// subdirectory cannot slip past the assertion. Scope: literal quote
// spellings of the marker's source value, this package's src only.
function productionSources(dir: string): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const st = lstatSync(full);
    // Symlinks are never traversed: statSync-following semantics would
    // let a directory link loop the walk; production source is real files.
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      // Scaffolding, dependency, and dot directories are never
      // production source (case-insensitive).
      const lower = entry.toLowerCase();
      if (lower.startsWith(".") || lower === "node_modules"
        || ["test", "tests", "__tests__", "__mocks__", "mocks", "fixtures"].includes(lower)) continue;
      out.push(...productionSources(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec|stories)\./.test(entry)) {
      out.push({ name: relative(srcRoot, full), source: readFileSync(full, "utf8") });
    }
  }
  return out;
}

function listItem(parentRequestId: string | null, id: string): ApprovalListItem {
  return {
    id,
    namespace: null,
    parentRequestId,
    target: { kind: null, name: null, namespace: null },
    source: { clusterId: null, environment: null },
    submitter: null,
    createdAt: null,
    deadline: null,
    status: "pending",
    workflowConfidence: null,
    rcaConfidence: null,
    confidenceLevel: null,
  };
}

describe("isApprovalRefCandidate", () => {
  it("UT-CONSOLE-406-010: a nonempty string is a candidate, compared AS RECEIVED (never trimmed or normalized — server-owned opaque identity)", () => {
    expect(isApprovalRefCandidate("rr-123")).toBe("rr-123");
    // Whitespace is PART of the opaque id, not noise to trim.
    expect(isApprovalRefCandidate(" rr-123 ")).toBe(" rr-123 ");
  });

  it("UT-CONSOLE-406-011: absent/empty/non-string values mean NO candidate (the spec's optional marker), never a fabricated one", () => {
    expect(isApprovalRefCandidate(undefined)).toBeNull();
    expect(isApprovalRefCandidate(null)).toBeNull();
    expect(isApprovalRefCandidate("")).toBeNull();
    expect(isApprovalRefCandidate(123)).toBeNull();
    expect(isApprovalRefCandidate({ ref: "rr-1" })).toBeNull();
  });
});

describe("verifyApprovalRefAgainstApprovalsList", () => {
  it("UT-CONSOLE-406-012: a parentRequestId match against the authoritative list read verifies EXISTENCE and yields the RAR name", () => {
    const items = [listItem("rr-other", "rar-a"), listItem("rr-1", "rar-b")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toEqual({ rarName: "rar-b" });
  });

  it("UT-CONSOLE-406-013: no match verifies nothing — the candidate never backs a link", () => {
    const items = [listItem("rr-other", "rar-a")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toBeNull();
    expect(verifyApprovalRefAgainstApprovalsList("", items)).toBeNull();
  });

  it("UT-CONSOLE-406-014: multiple matches still verify (existence is the claim); the pick is read-order navigation only, never attribution", () => {
    // The owner-accepted adjacency residual: a
    // matching approval establishes the approval EXISTS — NOT that it
    // belongs to this decision. No cross-source join disambiguates here.
    const items = [listItem("rr-1", "rar-first"), listItem("rr-1", "rar-second")];
    // The list read's ordering is non-contractual: assert EXISTENCE and
    // membership, never which item the navigation pick landed on.
    const result = verifyApprovalRefAgainstApprovalsList("rr-1", items);
    expect(result).not.toBeNull();
    expect(["rar-first", "rar-second"]).toContain(result!.rarName);
  });

  it("UT-CONSOLE-406-015: a null parentRequestId on a list row is 'not supplied', never a match", () => {
    const items = [listItem(null, "rar-null-parent")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toBeNull();
  });
});

describe("approvalRefMarkerFromSessionEventPayload", () => {
  it("UT-CONSOLE-406-016: the pinned-spec shape projects a session-approval-ref marker from payload.approval_ref", () => {
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: "rr-abc" }))
      .toEqual({ ref: "rr-abc", source: "session-approval-ref" });
  });

  it("UT-CONSOLE-406-017: absent/malformed approval_ref means no candidate (fail-closed, never fabricated)", () => {
    expect(approvalRefMarkerFromSessionEventPayload({})).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: "" })).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: 42 })).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload(undefined)).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload(null)).toBeNull();
  });
});

describe("liveRarApprovalRef (single construction site, #470)", () => {
  it("UT-CONSOLE-470-001: the factory stamps a well-formed live-rar marker — valid shape, ref passed through unnormalized (opaque identity, AS-RECEIVED contract)", () => {
    const marker = liveRarApprovalRef("rar-1");
    expect(marker).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(isApprovalRefMarker(marker)).toBe(true);
    // AS-RECEIVED: whitespace and unusual spellings are PART of the
    // opaque id, never trimmed or rejected by the factory.
    const spaced = liveRarApprovalRef(" rar-1 ");
    expect(spaced).toEqual({ ref: " rar-1 ", source: "live-rar" });
    expect(isApprovalRefMarker(spaced)).toBe(true);
    // The factory is mechanical — it never validates its input. The
    // empty-ref consequence, PINNED: "" yields a marker that FAILS this
    // module's own validator — an inert marker chat-history-store drops
    // on restore (a pre-existing, named residual of the marker model).
    const empty = liveRarApprovalRef("");
    expect(empty).toEqual({ ref: "", source: "live-rar" });
    expect(isApprovalRefMarker(empty)).toBe(false);
  });

  it("UT-CONSOLE-470-002: the live-rar source literal has ONE production construction site — approval-ref.ts; no other production file constructs it, in any quote spelling", () => {
    // Control objectives: SOC2 CC6.1 — the marker's source-stamping is
    // the trust surface that drives which authoritative read verifies a
    // candidate; a stray inline literal could stamp an unverified source.
    // Pre-refactor receipt: useChat.ts:1918/:1963 and
    // ChatContainer.tsx:785/:802 constructed the literal inline. The
    // census walks ALL production source (not a remembered file list)
    // and matches single- and double-quoted spellings.
    // Census scope: ANY quoted occurrence of the literal in production
    // source — a constant indirection (`const s = "live-rar"`) is the most
    // likely way a second construction site erodes the guard silently, so
    // the census flags the quoted literal itself, allow-listing only the
    // marker model's home file. Detection limit (named, by design): a
    // DELIBERATELY obfuscated construction (split strings, char codes) is
    // outside any textual census — that is a review/lint concern, not a
    // testable invariant.
    const literal = /["'`]\s*live-rar\s*["'`]/;
    const hits = productionSources(srcRoot)
      .filter(({ source }) => literal.test(source))
      // Sorted + separators normalized: the assertion is
      // traversal-order-independent and engine-independent.
      .map(({ name }) => name.replace(/\\/g, "/"))
      .sort();
    expect(hits).toEqual(["lib/approval-ref.ts"]);
  });
});

describe("isApprovalRefMarker (persisted/restored shape)", () => {
  it("UT-CONSOLE-406-018: validates the marker a tampered snapshot may carry — only a well-formed {ref, source} survives restore", () => {
    expect(isApprovalRefMarker({ ref: "rar-1", source: "live-rar" })).toBe(true);
    expect(isApprovalRefMarker({ ref: "rr-1", source: "session-approval-ref" })).toBe(true);
    expect(isApprovalRefMarker({ ref: "", source: "live-rar" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "unknown" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1" })).toBe(false);
    expect(isApprovalRefMarker("rar-1")).toBe(false);
    expect(isApprovalRefMarker(null)).toBe(false);
  });
});
