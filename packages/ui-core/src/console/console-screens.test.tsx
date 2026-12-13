import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConsoleRouteNotFound, NotLiveReadyScreen } from "./console-screens";
import { screenHeadings, screenReadinessReasons } from "./screen-content";
import { screenIds } from "./registry";
import type { ConsoleRoute } from "./routes";

function route(screenId: ConsoleRoute["screenId"], params: Record<string, string> = {}, query: Record<string, string> = {}): ConsoleRoute {
  return { screenId, params, query };
}

describe("UT-CONSOLE-169-020: not-live-ready screens are honest about readiness", () => {
  // #163: the approvals screens render live via the name-based RAR contract,
  // so they carry headings but no pending-contract readiness reason.
  const liveScreenIds = new Set(["approvals.inbox", "approvals.review"]);

  it("covers every screen purpose with a heading and a readiness reason", () => {
    for (const screenId of screenIds) {
      expect(screenHeadings[screenId], screenId).toBeDefined();
      if (liveScreenIds.has(screenId)) {
        expect(screenReadinessReasons[screenId], screenId).toBeUndefined();
      } else {
        expect(screenReadinessReasons[screenId], screenId).toBeDefined();
      }
    }
  });

  it("renders a not-live-ready screen's heading, unavailable state and pending contract", () => {
    render(<NotLiveReadyScreen route={route("governance.audit")} />);
    expect(screen.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();
    // The citation names the served correlation-scoped lifecycle read (kubernaut#2749),
    // not the retired #2565 generic-audit ask.
    expect(screen.getByText(/kubernaut#2749/)).toBeVisible();
    expect(screen.getByText(/api\/v1\/console\/audit\/lifecycle/)).toBeVisible();
    expect(screen.queryByText(/kubernaut#2565/)).not.toBeInTheDocument();
    expect(screen.getByText("Audit trail: Unavailable")).toBeVisible();
  });

  it("marks the screen as not-live and never claims live readiness", () => {
    const { container } = render(<NotLiveReadyScreen route={route("workflows.catalog")} />);
    expect(container.querySelector("[data-not-live='true']")).not.toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent(/never presented as live data/i);
  });

  it("echoes only the requested reference from the URL", () => {
    render(<NotLiveReadyScreen route={route("clusters.detail", { clusterId: "spoke-a" })} />);
    expect(screen.getByText(/clusterId: spoke-a/)).toBeVisible();
  });

  it("echoes exact query filters without widening them", () => {
    render(<NotLiveReadyScreen route={route("workflows.executions", {}, { workflow: "wf-demo-01" })} />);
    expect(screen.getByText(/workflow: wf-demo-01/)).toBeVisible();
  });

  it("cites the served upstream contracts for the screens #321 refreshed", () => {
    const expectations: Array<[ConsoleRoute["screenId"], RegExp]> = [
      ["clusters.list", /api\/v1\/console\/clusters/],
      ["clusters.detail", /api\/v1\/console\/clusters\/\{clusterID\}/],
      // #322 landed the execution-keyed wiring: the readiness copy cites the
      // served contract (kubernaut#2766), not the resolved ruling.
      ["outcomes.verification", /\{executionID\}\/verification, kubernaut#2766/],
      ["audit.event", /kubernaut#2749/],
    ];
    for (const [screenId, cite] of expectations) {
      const { unmount } = render(<NotLiveReadyScreen route={route(screenId)} />);
      expect(screen.getByText(cite), screenId).toBeVisible();
      expect(screen.queryByText(/not yet qualified/), screenId).not.toBeInTheDocument();
      unmount();
    }
  });

  it("titles the scope-policy fallback distinctly from policy context (heading duplication fix)", () => {
    const { unmount } = render(<NotLiveReadyScreen route={route("policies.scope")} />);
    expect(screen.getByRole("heading", { name: "Policy scope", level: 1 })).toBeVisible();
    unmount();
    render(<NotLiveReadyScreen route={route("policies.context")} />);
    expect(screen.getByRole("heading", { name: "Policy context", level: 1 })).toBeVisible();
  });

  it("keeps the path reference when a query key collides with it", () => {
    render(
      <NotLiveReadyScreen
        route={route("clusters.detail", { clusterId: "spoke-a" }, { clusterId: "spoke-b" })}
      />,
    );
    expect(screen.getByText(/clusterId: spoke-a/)).toBeVisible();
    expect(screen.getByText(/filter clusterId: spoke-b/)).toBeVisible();
  });
});

describe("UT-CONSOLE-169-021: unknown production routes fail closed", () => {
  it("announces an unknown route without offering a nearest match", () => {
    render(<ConsoleRouteNotFound />);
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
    expect(screen.getByRole("heading", { name: /Console route not found/i, level: 1 })).toBeVisible();
  });
});
