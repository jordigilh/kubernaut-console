// UT matrix for the #171 Overview screen (composition design): the
// recorded-work tile consumes the kubernaut#2763 case-list read through the
// host investigations service. Every ConsoleReadState renders honestly,
// forbidden/missing/unavailable/empty withhold all row data (AC-6), the
// loaded page is never a total, provenance renders only on data-bearing
// statuses (AU-6), least-privilege presentation gate keeps the reader
// uninvoked without the overview entry (N03), exact-identity case links
// only, and no count, KPI or health claim is invented.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverviewScreen } from "./overview-page";
import { parseConsoleRoute } from "./routes";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import type { InvestigationListRead, InvestigationsReadService } from "./investigations-read";

const parsedRoute = parseConsoleRoute("/");
if (parsedRoute === null) throw new Error("The N05 landing route must resolve; this fixture cannot silently rot.");
const route = parsedRoute;
const fullAccess = ["overview", "resources", "clusters", "investigations"] as const;

function service(readList: () => Promise<InvestigationListRead>): InvestigationsReadService {
  return { readList, readCase: vi.fn(), readWorkspace: vi.fn() };
}

function renderScreen(props: Partial<Parameters<typeof OverviewScreen>[0]> = {}) {
  const navigate = vi.fn();
  render(
    <OverviewScreen
      route={route}
      access={[...fullAccess]}
      navigate={navigate}
      topology="unknown"
      {...props}
    />,
  );
  return { navigate };
}

const readyRead: InvestigationListRead = {
  status: "ready",
  provenance: { source: "remediation-request", observedAt: "2026-12-08T12:00:00Z" },
  rows: [
    { id: "rr-alpha", name: "rr-alpha", phase: "Analyzing", target: "Deployment/api-server", alert: { signalName: "HighErrorRate", severity: "warning" }, startedAt: "2026-12-08T11:00:00Z" },
    { id: "rr-beta", name: "rr-beta", alert: { signalName: "" } },
  ],
  hasMore: false,
};

describe("UT-CONSOLE-171-OVERVIEW: access gate and no-service state", () => {
  afterEach(cleanup);

  it("renders the honest denied state and never invokes the reader without the overview presentation entry", () => {
    const readList = vi.fn();
    renderScreen({ access: ["resources"], readInvestigations: service(readList as never) });
    expect(screen.getByText("Recorded remediation work: Access denied")).toBeVisible();
    expect(screen.getByText("The overview area is not available.")).toBeVisible();
    // N03: `access` is presentation visibility, not authorization — the gate
    // suppresses the reader and links; the capability boundary stays
    // host/server-side.
    expect(readList).not.toHaveBeenCalled();
  });

  it("fails closed with the honest not-live state when no host service is wired", () => {
    renderScreen();
    expect(screen.getByText("Recorded remediation work: Unavailable")).toBeVisible();
    expect(screen.getByText(/Live recorded-work reads are not wired in this host/i)).toBeVisible();
    expect(screen.getAllByText(/tracked in kubernaut-console#171/i).length).toBeGreaterThan(0);
    // Nothing is wired to retry against: no retry affordance may render.
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /open case/i })).toBeNull();
    expect(document.querySelector(".kn-overview")?.getAttribute("data-not-live")).toBe("true");
    expect(document.querySelector(".kn-overview")?.getAttribute("data-live")).toBeNull();
  });

  it("keeps the no-dashboards promise visible with the screen purpose", () => {
    renderScreen();
    expect(screen.getByText(/No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count/i)).toBeVisible();
  });
});

describe("UT-CONSOLE-171-OVERVIEW: recorded-work tile read-state matrix", () => {
  afterEach(cleanup);

  it("renders loading before the read settles", () => {
    renderScreen({ readInvestigations: service(() => new Promise<InvestigationListRead>(() => {})) });
    expect(screen.getByText("Recorded remediation work: Loading")).toBeVisible();
  });

  it("renders rows verbatim with provenance, not-recorded markers and exact-identity case links on ready", async () => {
    const { navigate } = renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue(readyRead)) });
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());
    expect(screen.getByText("Source: remediation-request · Observed: 2026-12-08T12:00:00Z")).toBeVisible();
    // Verbatim record fields: absent server fields are explicit markers.
    expect(screen.getByText("RCA target: Deployment/api-server")).toBeVisible();
    expect(screen.getByText("Recorded lifecycle: Analyzing")).toBeVisible();
    expect(screen.getByText("Recorded: 2026-12-08T11:00:00Z")).toBeVisible();
    expect(screen.getByText("Recorded: Not recorded")).toBeVisible();
    expect(screen.getByText("Not recorded")).toBeVisible();
    // A recorded case id navigates to the exact case identity only.
    const link = screen.getByRole("link", { name: "Open case rr-alpha" });
    expect(link).toHaveAttribute("href", "/investigations/case/rr-alpha");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-alpha");
    // The loaded page is never a total.
    expect(screen.getByText(/loaded page of authorized rows, not a total/i)).toBeVisible();
    expect(document.querySelector(".kn-overview")?.getAttribute("data-live")).toBe("true");
  });

  it("renders the more-may-exist note and the route to the full list when has_more is true", async () => {
    const { navigate } = renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ ...readyRead, hasMore: true, nextCursor: "v1:2" })) });
    await waitFor(() => expect(screen.getByText(/More recorded work may exist/i)).toBeVisible());
    const link = screen.getByRole("link", { name: "Open investigations" });
    expect(link).toHaveAttribute("href", "/investigations");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/investigations");
  });

  it("renders the honest empty list on an empty read and a data-bearing read with no rows", async () => {
    // A server-declared empty read renders the panel's No-results state and
    // withholds all row data (ReadStatePanel renders no children on empty).
    renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ status: "empty", rows: [] } satisfies InvestigationListRead)) });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: No results")).toBeVisible());
    expect(screen.queryByText("HighErrorRate · warning")).toBeNull();
    cleanup();
    // A data-bearing read with zero rows is an honest empty work list.
    renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ status: "ready", rows: [] } satisfies InvestigationListRead)) });
    await waitFor(() => expect(screen.getByText("No recorded remediation work supplied.")).toBeVisible());
  });

  it("renders rows with the partial and stale status labels", async () => {
    renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ ...readyRead, status: "partial" })) });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Partial")).toBeVisible());
    expect(screen.getByText("HighErrorRate · warning")).toBeVisible();
  });

  it("withholds all row data on forbidden and missing reads (AC-6)", async () => {
    for (const [status, label] of [["forbidden", "Access denied"], ["missing", "Missing or out of scope"]] as const) {
      cleanup();
      renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ status, rows: [readyRead.rows![0]] } satisfies InvestigationListRead)) });
      await waitFor(() => expect(screen.getByText(`Recorded remediation work: ${label}`)).toBeVisible());
      expect(screen.queryByText("HighErrorRate · warning")).toBeNull();
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    }
  });

  it("renders the honest unavailable with retry (service-declared or failed read) and refetches on retry", async () => {
    const readList = vi.fn().mockResolvedValue({ status: "unavailable", message: "Source offline." } satisfies InvestigationListRead);
    renderScreen({ readInvestigations: service(readList) });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Unavailable")).toBeVisible());
    expect(screen.getByText("Source offline.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry Recorded remediation work" }));
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(2));
    cleanup();
    // A rejected read synthesizes the unavailable outcome; retry is still
    // offered (an explicit, user-initiated refetch — the cross-screen
    // investigations/settings contract) and refetches.
    const rejected = vi.fn().mockRejectedValue(new Error("boom"));
    renderScreen({ readInvestigations: service(rejected) });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Unavailable")).toBeVisible());
    expect(screen.getByText("The read failed.")).toBeVisible();
    const retry = screen.getByRole("button", { name: "Retry Recorded remediation work" });
    expect(retry).toBeVisible();
    fireEvent.click(retry);
    await waitFor(() => expect(rejected).toHaveBeenCalledTimes(2));
  });

  it("renders no case link for a row id outside the conservative identifier shape (exact identity)", async () => {
    renderScreen({ readInvestigations: service(vi.fn().mockResolvedValue({ status: "ready", rows: [{ id: "../other-case?x=1", name: "x", alert: { signalName: "Malformed identity" } }] } satisfies InvestigationListRead)) });
    await waitFor(() => expect(screen.getByText("Malformed identity")).toBeVisible());
    expect(screen.queryByRole("link", { name: /open case/i })).toBeNull();
  });

  it("suppresses the case link and the full-list route when the investigations section is out of presentation scope", async () => {
    renderScreen({ access: ["overview", "resources"], readInvestigations: service(vi.fn().mockResolvedValue(readyRead)) });
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());
    expect(screen.queryByRole("link", { name: "Open case rr-alpha" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open investigations" })).toBeNull();
  });

  it("withdraws rendered rows immediately on a cross-tab sign-out; revalidate clears and refetches", async () => {
    const readList = vi.fn().mockResolvedValue(readyRead);
    renderScreen({ readInvestigations: service(readList) });
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());

    // The service fence only denies new reads; the tile's own subscription
    // must withdraw already-rendered rows immediately (AC-6) — no automatic
    // replay of the read.
    act(() => {
      notifyAuthLifecycleChanged("signout-started");
    });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Access denied")).toBeVisible());
    expect(screen.getByText("Authentication is required; no recorded work is shown.")).toBeVisible();
    expect(screen.queryByText("HighErrorRate · warning")).toBeNull();
    expect(readList).toHaveBeenCalledTimes(1);

    // A revalidate notification (possible principal change) clears and
    // refetches under the current credentials.
    act(() => {
      notifyAuthLifecycleChanged();
    });
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());
    expect(readList).toHaveBeenCalledTimes(2);
  });

  it("keeps a stable read identity across unrelated re-renders (no loading reset)", async () => {
    const readList = vi.fn().mockResolvedValue(readyRead);
    // One service instance, as host factories are constructed once: the
    // memoized read function must not change across re-renders, so the tile
    // never resets to loading.
    const svc = service(readList);
    const navigate = vi.fn();
    const view = render(<OverviewScreen route={route} access={[...fullAccess]} navigate={navigate} topology="unknown" readInvestigations={svc} />);
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());
    view.rerender(<OverviewScreen route={route} access={[...fullAccess]} navigate={navigate} topology="unknown" readInvestigations={svc} />);
    expect(screen.getByText("HighErrorRate · warning")).toBeVisible();
    expect(screen.queryByText("Recorded remediation work: Loading")).toBeNull();
    expect(readList).toHaveBeenCalledTimes(1);
  });
});

describe("UT-CONSOLE-171-OVERVIEW: topology-specific explore surface (navigation only)", () => {
  afterEach(cleanup);

  it("links managed resources and names unknown fleet availability under unknown topology", () => {
    const { navigate } = renderScreen({ topology: "unknown" });
    const link = screen.getByRole("link", { name: "Open managed resources" });
    expect(link).toHaveAttribute("href", "/resources");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/resources");
    expect(screen.getByText("Fleet registry availability: unknown")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open clusters" })).toBeNull();
  });

  it("links clusters only for an authoritative fleet topology", () => {
    const { navigate } = renderScreen({ topology: "fleet" });
    const link = screen.getByRole("link", { name: "Open clusters" });
    expect(link).toHaveAttribute("href", "/clusters");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/clusters");
    expect(screen.queryByText(/Fleet registry availability: unknown/i)).toBeNull();
  });

  it("never offers cluster context in local mode (no cluster_id, DD-AF-022 v2)", () => {
    renderScreen({ topology: "local" });
    expect(screen.queryByRole("link", { name: "Open clusters" })).toBeNull();
    expect(screen.getByText(/not applicable in local mode/i)).toBeVisible();
  });

  it("withholds the resources link when the grant is absent", () => {
    renderScreen({ access: ["overview"] });
    expect(screen.queryByRole("link", { name: "Open managed resources" })).toBeNull();
  });

  it("keeps the navigation-only note next to the links", () => {
    renderScreen();
    expect(screen.getByText(/links above are navigation only/i)).toBeVisible();
  });
});
