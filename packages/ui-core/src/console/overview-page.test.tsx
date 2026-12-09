// UT matrix for the #171 Overview screen: every ConsoleReadState renders
// honestly, forbidden/missing/unavailable/empty withhold all attention data
// (AC-6), the pending-upstream-contract state names kubernaut#857 without a
// retry, least privilege keeps the reader uninvoked without the grant
// (CC6.1/CC6.3, ASVS V4.1), attention records render verbatim with
// not-recorded markers, case links navigate to the exact recorded identity
// only, and no count, KPI or health claim is invented (AU-6 read honesty).

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverviewScreen } from "./overview-page";
import { parseConsoleRoute } from "./routes";
import type { OverviewReadOutcome } from "./overview-read";

const route = parseConsoleRoute("/overview")!;
const fullAccess = ["overview", "resources", "clusters", "investigations"] as const;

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

describe("UT-CONSOLE-171-OVERVIEW: access gate and pending-contract state", () => {
  afterEach(cleanup);

  it("renders the honest denied state and never invokes the reader without the overview presentation entry", () => {
    const readOverview = vi.fn();
    renderScreen({ access: ["resources"], readOverview });
    expect(screen.getByText("Recorded attention: Access denied")).toBeVisible();
    expect(screen.getByText("The overview area is not available.")).toBeVisible();
    // N03: `access` is presentation visibility, not authorization — the gate
    // suppresses the reader and links; the capability boundary stays
    // host/server-side.
    expect(readOverview).not.toHaveBeenCalled();
  });

  it("fails closed with the pending-upstream-contract reason when no read is wired", () => {
    renderScreen();
    expect(screen.getByText("Recorded attention: Unavailable")).toBeVisible();
    expect(screen.getByText(/No qualified overview read contract exists yet/i)).toBeVisible();
    expect(screen.getByText(/read projection tracked in kubernaut#2813/i)).toBeVisible();
    expect(screen.getAllByText(/kubernaut#857/).length).toBeGreaterThan(0);
    expect(screen.getByText(/No dashboard aggregate, KPI or fleet-health claim is authorized/i)).toBeVisible();
    // Nothing is wired to retry against: no retry affordance may render.
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    // No attention data and no aggregate claims.
    expect(screen.queryByText(/open case/i)).toBeNull();
    expect(document.querySelector(".kn-overview")?.getAttribute("data-not-live")).toBe("true");
    expect(document.querySelector(".kn-overview")?.getAttribute("data-live")).toBeNull();
  });

  it("keeps the no-dashboards promise visible with the screen purpose", () => {
    renderScreen();
    expect(screen.getByText(/No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count/i)).toBeVisible();
  });
});

describe("UT-CONSOLE-171-OVERVIEW: read-state matrix with a host-injected read", () => {
  afterEach(cleanup);

  it("renders loading before the read settles", () => {
    const readOverview = () => new Promise<OverviewReadOutcome>(() => {});
    renderScreen({ readOverview });
    expect(screen.getByText("Recorded attention: Loading")).toBeVisible();
  });

  it("renders attention records verbatim with provenance and exact-identity case links on ready", async () => {
    const readOverview = vi.fn().mockResolvedValue({
      status: "ready",
      provenance: { source: "overview-read", observedAt: "2026-12-08T12:00:00Z" },
      attention: [
        { id: "att-1", summary: "Signal: API server latency", recordedAt: "2026-12-08T11:00:00Z", caseId: "rr-alpha" },
        { id: "att-2", summary: "Signal: node pressure" },
      ],
    } satisfies OverviewReadOutcome);
    const { navigate } = renderScreen({ readOverview });
    await waitFor(() => expect(screen.getByText("Signal: API server latency")).toBeVisible());
    expect(screen.getByText("Source: overview-read · Observed: 2026-12-08T12:00:00Z")).toBeVisible();
    // Verbatim record fields: an absent recordedAt is an explicit marker.
    expect(screen.getByText("Recorded: 2026-12-08T11:00:00Z")).toBeVisible();
    expect(screen.getByText("Recorded: Not recorded")).toBeVisible();
    // A recorded caseId navigates to the exact case identity only.
    const link = screen.getByRole("link", { name: "Open case rr-alpha" });
    expect(link).toHaveAttribute("href", "/investigations/case/rr-alpha");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-alpha");
    // A record without a caseId invents no link and no relationship.
    expect(screen.queryByRole("link", { name: "Open case att-2" })).toBeNull();
    // The pending-contract note must not render while a live read shows data
    // (AU-6: the screen never claims no projection exists while presenting
    // one); only the navigation-only sentence stays.
    expect(screen.queryByText(/pending an upstream read contract/i)).toBeNull();
    expect(screen.queryByText(/no qualified overview read is wired/i)).toBeNull();
    expect(screen.getByText(/links above are navigation only/i)).toBeVisible();
    expect(document.querySelector(".kn-overview")?.getAttribute("data-live")).toBe("true");
  });

  it("renders no case link for a caseId outside the conservative identifier shape (exact identity)", async () => {
    const readOverview = vi.fn().mockResolvedValue({
      status: "ready",
      attention: [{ id: "att-1", summary: "Malformed identity", caseId: "../other-case?x=1" }],
    } satisfies OverviewReadOutcome);
    renderScreen({ readOverview });
    await waitFor(() => expect(screen.getByText("Malformed identity")).toBeVisible());
    expect(screen.queryByRole("link", { name: /open case/i })).toBeNull();
  });

  it("suppresses the case link when the investigations section is out of presentation scope", async () => {
    const readOverview = vi.fn().mockResolvedValue({
      status: "ready",
      attention: [{ id: "att-1", summary: "Scoped attention", caseId: "rr-alpha" }],
    } satisfies OverviewReadOutcome);
    renderScreen({ access: ["overview", "resources"], readOverview });
    await waitFor(() => expect(screen.getByText("Scoped attention")).toBeVisible());
    expect(screen.queryByRole("link", { name: "Open case rr-alpha" })).toBeNull();
  });

  it("renders the honest empty attention list on an empty read", async () => {
    const readOverview = vi.fn().mockResolvedValue({ status: "empty", attention: [] } satisfies OverviewReadOutcome);
    renderScreen({ readOverview });
    await waitFor(() => expect(screen.getByText("Recorded attention: No results")).toBeVisible());
    expect(screen.queryByText(/open case/i)).toBeNull();
  });

  it("renders attention with the partial and stale status labels", async () => {
    const read: OverviewReadOutcome = {
      status: "partial",
      provenance: { source: "overview-read", observedAt: "2026-12-08T12:00:00Z" },
      attention: [{ id: "att-1", summary: "Degraded source attention" }],
    };
    renderScreen({ readOverview: vi.fn().mockResolvedValue(read) });
    await waitFor(() => expect(screen.getByText("Recorded attention: Partial")).toBeVisible());
    expect(screen.getByText("Degraded source attention")).toBeVisible();
  });

  it("withholds all attention data on forbidden, missing and unavailable reads (AC-6)", async () => {
    for (const [status, label] of [["forbidden", "Access denied"], ["missing", "Missing or out of scope"]] as const) {
      cleanup();
      const readOverview = vi.fn().mockResolvedValue({ status, attention: [{ id: "att-1", summary: "Must not render" }] } satisfies OverviewReadOutcome);
      renderScreen({ readOverview });
      await waitFor(() => expect(screen.getByText(`Recorded attention: ${label}`)).toBeVisible());
      expect(screen.queryByText("Must not render")).toBeNull();
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    }
    cleanup();
    const readOverview = vi.fn().mockResolvedValue({ status: "unavailable", message: "Source offline." } satisfies OverviewReadOutcome);
    renderScreen({ readOverview });
    await waitFor(() => expect(screen.getByText("Recorded attention: Unavailable")).toBeVisible());
    expect(screen.getByText("Source offline.")).toBeVisible();
    // A service-declared unavailable is the one retryable state.
    fireEvent.click(screen.getByRole("button", { name: "Retry Recorded attention" }));
    await waitFor(() => expect(readOverview).toHaveBeenCalledTimes(2));
  });

  it("fails closed on a rejected read", async () => {
    renderScreen({ readOverview: vi.fn().mockRejectedValue(new Error("boom")) });
    await waitFor(() => expect(screen.getByText("Recorded attention: Unavailable")).toBeVisible());
    expect(screen.getByText("The read failed.")).toBeVisible();
  });

  it("renders a server-declared data-bearing status with no attention records as an honest empty list", async () => {
    renderScreen({ readOverview: vi.fn().mockResolvedValue({ status: "ready", attention: [] } satisfies OverviewReadOutcome) });
    await waitFor(() => expect(screen.getByText("No recorded attention supplied.")).toBeVisible());
  });

  it("renders an explicit not-supplied marker when a data-bearing outcome omits the attention array", async () => {
    // An omitted array is not an authoritative empty list: the panel must
    // never render blank (nor claim "no attention") for a ready read that
    // supplied no attention projection.
    renderScreen({ readOverview: vi.fn().mockResolvedValue({ status: "ready" } satisfies OverviewReadOutcome) });
    await waitFor(() => expect(screen.getByText("Attention not supplied by this read.")).toBeVisible());
    expect(screen.queryByText("No recorded attention supplied.")).toBeNull();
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

  it("keeps the not-live notes naming the upstream trackers next to the links", () => {
    renderScreen();
    expect(screen.getByText(/no qualified overview read exists yet/i)).toBeVisible();
    expect(screen.getByText(/read projection is tracked in kubernaut#2813/i)).toBeVisible();
    // The coordination phrases appear in both the read-state message and the
    // explore note; both must name #857 as coordination, not as a tracker.
    expect(screen.getAllByText(/fleet Overview scope is coordinated with kubernaut#857/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/fleet-dashboard requirements, not a console read projection/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/no qualified overview read is wired in this host/i)).toBeVisible();
    expect(screen.getByText(/links above are navigation only/i)).toBeVisible();
  });
});
