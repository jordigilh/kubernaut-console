// #113 Workflows catalog page — production route presentation.
//
// Renders the workflow catalog on the production routes `workflows.catalog`
// and `workflows.detail` by reading the kubernaut#2751 REST contract
// (GET /api/v1/console/workflows[/{id}?version=]) through a read adapter.
// Every read fails closed: absent/unknown references are missing (never
// latest/first-record), denied reads are forbidden, contract mismatches and
// source failures are unavailable, and records render only together with the
// read's authoritative provenance. No Select/Run/parameter-edit or other
// operational control exists here.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, validRouteParameter, type ConsoleRoute } from "./routes";
import { actionTypeSummaries, catalogRows, filterCatalogRows, type WorkflowCatalogRow } from "./workflows-catalog";
import { NotLiveReadyScreen } from "./console-screens";
import { type WorkflowsReadAdapter, type WorkflowDetailResult, type WorkflowListResult, type WorkflowReadProvenance, type WorkflowRecord } from "./workflows-read";
import "./workflows-page.css";

export interface WorkflowsPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation for ordinary unmodified link clicks; undefined keeps native anchor behavior. */
  onNavigate?: (path: string) => void;
  /** Host-owned read adapter for the workflow catalog; absent ⇒ the honest not-live-ready state (#252). */
  read?: WorkflowsReadAdapter;
}

function detailHref(row: Pick<WorkflowCatalogRow, "id">): string {
  return formatConsoleRoute("workflows.detail", { workflowId: row.id });
}

/** Catalog filters carried through detail navigation so Back restores them. */
interface CatalogFilterState { status: string; text: string }

function detailHrefWithFilters(row: Pick<WorkflowCatalogRow, "id">, filters: CatalogFilterState): string {
  return formatConsoleRoute("workflows.detail", { workflowId: row.id }, {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.text ? { text: filters.text } : {}),
  });
}

function catalogHref(filters: CatalogFilterState): string {
  return formatConsoleRoute("workflows.catalog", {}, {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.text ? { text: filters.text } : {}),
  });
}

/** Ordinary unmodified-click SPA navigation, mirroring the shell's link handling. */
function linkClickHandler(onNavigate?: (path: string) => void) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
      if (onNavigate) {
        event.preventDefault();
        onNavigate(event.currentTarget.getAttribute("href")!);
      }
    }
  };
}

function FieldType({ label, value }: { label: string; value?: string }) {
  return <p>{label}: {value || "Not recorded"}</p>;
}

type ListState =
  | { status: "loading" }
  | { status: "ready" | "partial" | "empty"; provenance?: WorkflowReadProvenance; records: readonly WorkflowRecord[] }
  | { status: "forbidden" | "missing" | "unavailable"; message?: string; records: readonly [] };

type DetailState =
  | { status: "loading" }
  | { status: "ready"; provenance?: WorkflowReadProvenance; record: WorkflowRecord }
  | { status: "forbidden" | "missing" | "unavailable"; message?: string };

/** Narrow the wire result into the page state with explicit variant mapping. */
function listStateOf(result: WorkflowListResult): ListState {
  switch (result.status) {
    case "ready":
    case "partial":
    case "empty":
      return { status: result.status, provenance: result.provenance, records: result.records };
    default:
      return { status: result.status, message: result.message, records: [] };
  }
}

function detailStateOf(result: WorkflowDetailResult): DetailState {
  if (result.status === "ready") {
    return { status: "ready", provenance: result.provenance, record: result.record };
  }
  return { status: result.status, message: result.message };
}

function useWorkflowsList(read: WorkflowsReadAdapter): ListState {
  const [state, setState] = useState<ListState>({ status: "loading" });
  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    read.list().then((result) => {
      if (active) setState(listStateOf(result));
    });
    return () => { active = false; };
  }, [read]);
  return state;
}

function useWorkflowDetail(read: WorkflowsReadAdapter, workflowId: string): DetailState {
  const [state, setState] = useState<DetailState>({ status: "loading" });
  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    read.get(workflowId).then((result) => {
      if (active) setState(detailStateOf(result));
    });
    return () => { active = false; };
  }, [read, workflowId]);
  return state;
}

function CatalogTable({ rows, onNavigate, detailHref }: { rows: readonly WorkflowCatalogRow[]; onNavigate?: (path: string) => void; detailHref: (row: Pick<WorkflowCatalogRow, "id">) => string }) {
  return (
    <div className="kn-workflows-table-scroll">
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Description</th>
            <th>Applicability</th>
            <th>Status</th>
            <th>Action type</th>
            <th>Created</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.id}/${row.version}`}>
              <th scope="row">
                <strong>{row.name}</strong>
                <small>{row.id} · version {row.version}</small>
              </th>
              <td>{row.description || "Not recorded"}</td>
              <td>{row.applicability || "Not recorded"}</td>
              <td>{row.status || "Not recorded"}</td>
              <td>{row.actionType ? row.actionType.name : "Not recorded"}</td>
              <td>{row.createdAt || "Not recorded"}</td>
              {/* The #337 gate: a workflow whose id cannot compose a route
               * segment (dot segments and the empty string — the values
               * formatConsoleRoute throws on) keeps its fields but renders
               * no affordance. The adapter already fails such rows closed
               * whole-read; this guards the host-composed read prop seam
               * the adapter cannot see (audit-screen's #334 precedent). */}
              <td>{validRouteParameter(row.id)
                ? <a href={detailHref(row)} onClick={linkClickHandler(onNavigate)}>Open workflow {row.id} version {row.version}</a>
                : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ActionTypesTable({ workflows }: { workflows: readonly WorkflowRecord[] }) {
  const summaries = actionTypeSummaries(workflows);
  if (summaries.length === 0) {
    return <p>No action types are recorded in the loaded catalog page.</p>;
  }
  return (
    <div className="kn-workflows-table-scroll">
      <table>
        <thead>
          <tr>
            <th>Action type</th>
            <th>Description</th>
            <th>Supplying workflows</th>
          </tr>
        </thead>
        <tbody>
          {summaries.map((summary) => (
            <tr key={summary.name}>
              <th scope="row">{summary.name}</th>
              <td>{summary.description || "Not recorded"}</td>
              <td className="kn-workflows-action-type-workflows">
                {summary.workflows.map((workflow) => (
                  <span key={`${workflow.id}/${workflow.version}`}>{workflow.id} · version {workflow.version}</span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type TabId = "catalog" | "action-types";
const TABS: readonly { id: TabId; label: string }[] = [
  { id: "catalog", label: "Workflows catalog" },
  { id: "action-types", label: "Action types" },
];

function CatalogView({ read, route, onNavigate }: { read: WorkflowsReadAdapter; route: ConsoleRoute; onNavigate?: (path: string) => void }) {
  // Filters are part of the address: they initialize from the route query and
  // ride along on detail links so Back returns to the same filtered catalog.
  const [tab, setTab] = useState<TabId>("catalog");
  const [status, setStatus] = useState(route.query.status ?? "");
  const [text, setText] = useState(route.query.text ?? "");
  const result = useWorkflowsList(read);
  // WAI-ARIA tabs pattern: arrow keys move focus to the adjacent tab and
  // selection follows, so focus and aria-selected never diverge.
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  // Narrow before accessing variant-specific fields: only data states carry
  // records/provenance, only error states carry a message.
  const dataResult = result.status === "ready" || result.status === "partial" || result.status === "empty" ? result : undefined;
  const message = result.status === "forbidden" || result.status === "missing" || result.status === "unavailable" ? result.message : undefined;
  const rows = dataResult ? catalogRows(dataResult.records) : [];
  const filtered = filterCatalogRows(rows, { status, text });
  const statuses = [...new Set(rows.map((row) => row.status).filter(Boolean))] as string[];
  const headingId = useId();

  function onTabKeyDown(event: KeyboardEvent) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = TABS.findIndex((entry) => entry.id === tab);
    const next = event.key === "ArrowRight" ? (index + 1) % TABS.length : (index - 1 + TABS.length) % TABS.length;
    setTab(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  }

  return (
    <section className="kn-console-screen kn-workflows-page" aria-labelledby={headingId}>
      <h1 id={headingId}>Workflows</h1>
      <div role="tablist" aria-label="Workflow catalog views" onKeyDown={onTabKeyDown}>
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            ref={(node) => { tabRefs.current[entry.id] = node; }}
            id={`kn-workflows-tab-${entry.id}`}
            aria-selected={tab === entry.id}
            aria-controls={`kn-workflows-panel-${entry.id}`}
            tabIndex={tab === entry.id ? 0 : -1}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {/* A successful empty read still carries its authoritative provenance;
          the shared panel hides it for the empty state, so render it here. */}
      {result.status === "empty" && result.provenance && (
        <p>Source: {result.provenance.source || "Unknown"} · Observed: {result.provenance.observedAt || "Unknown"}{result.provenance.completeness ? ` · Completeness: ${result.provenance.completeness}` : ""}</p>
      )}
      <ReadStatePanel
        label="Workflow catalog read"
        state={{ status: result.status, provenance: dataResult?.provenance, message }}
      >
        <p>Loaded workflow versions: {rows.length}</p>
        {dataResult?.provenance?.completeness && dataResult.provenance.completeness !== "complete" && (
          <p>Loaded page completeness: {dataResult.provenance.completeness}</p>
        )}        {tab === "catalog" ? (
          <div id="kn-workflows-panel-catalog" role="tabpanel" aria-labelledby="kn-workflows-tab-catalog" tabIndex={0}>
            <form className="kn-workflows-filters" onSubmit={(event) => event.preventDefault()}>
              <label>
                Status
                <select value={status} onChange={(event) => setStatus(event.target.value)}>
                  <option value="">All statuses</option>
                  {statuses.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>
                Filter by ID, name or action type
                <input type="search" value={text} onChange={(event) => setText(event.target.value)} />
              </label>
            </form>
            {filtered.length > 0 ? (
              <CatalogTable rows={filtered} onNavigate={onNavigate} detailHref={(row) => detailHrefWithFilters(row, { status, text })} />
            ) : (
              <p>No workflow versions match the current filters.</p>
            )}
          </div>
        ) : (
          <div id="kn-workflows-panel-action-types" role="tabpanel" aria-labelledby="kn-workflows-tab-action-types" tabIndex={0}>
            <p>Distinct action types in the loaded catalog page: {dataResult ? actionTypeSummaries(dataResult.records).length : 0}</p>
            {dataResult && <ActionTypesTable workflows={dataResult.records} />}
          </div>
        )}
      </ReadStatePanel>
    </section>
  );
}

function DetailView({ read, route, onNavigate }: { read: WorkflowsReadAdapter; route: ConsoleRoute; onNavigate?: (path: string) => void }) {
  // The id is the exact content-hash reference; the version is read from the
  // record, never resolved by name/latest/first-record. The caller keys this
  // component by workflowId so a changed reference remounts with fresh state.
  const workflowId = route.params.workflowId ?? "";
  const result = useWorkflowDetail(read, workflowId);
  // Catalog filters carried on the detail link are restored on Back.
  const backHref = catalogHref({ status: route.query.status ?? "", text: route.query.text ?? "" });
  const headingId = useId();
  // Narrow before accessing variant-specific fields.
  const ready = result.status === "ready" ? result : undefined;
  const workflow = ready?.record;
  const message = result.status === "forbidden" || result.status === "missing" || result.status === "unavailable" ? result.message : undefined;
  return (
    <section className="kn-console-screen kn-workflows-page" aria-labelledby={headingId}>
      <a className="kn-workflows-back" href={backHref} onClick={linkClickHandler(onNavigate)}>
        Back to catalog
      </a>
      <h1 id={headingId}>Workflow detail</h1>
      <ReadStatePanel
        label="Workflow definition read"
        state={{ status: result.status, provenance: ready?.provenance, message }}
      >
        {workflow && (
          <section>
            <h2>Definition</h2>
            <FieldType label="Workflow ID" value={workflow.id} />
            <FieldType label="Workflow version" value={workflow.version} />
            <FieldType label="Name" value={workflow.name} />
            <FieldType label="Description" value={workflow.description} />
            <FieldType label="Applicability" value={workflow.applicability} />
            <FieldType label="When not to use" value={workflow.whenNotToUse} />
            <FieldType label="Preconditions" value={workflow.preconditions} />
            <FieldType label="Status" value={workflow.status} />
            <FieldType label="Created" value={workflow.createdAt} />
            <FieldType label="Registered" value={workflow.registeredAt} />
            {workflow.actionType ? (
              <>
                <h2>Action type</h2>
                <p>{workflow.actionType.name}{workflow.actionType.description ? ` — ${workflow.actionType.description}` : ""}</p>
              </>
            ) : (
              <p>Action type: Not recorded</p>
            )}
          </section>
        )}
      </ReadStatePanel>
    </section>
  );
}

/**
 * Workflows catalog page for the production routes, reading the #2751 contract.
 *
 * #252: the read is host-owned — with no injected adapter the page renders the
 * honest not-live-ready state and issues no read of its own, so the #249
 * session fence gates this screen like every other host-owned reader (an
 * unverified session withdraws the adapter; the page never falls back to a
 * page-level HTTP default). AC-12/AC-6 presentation adjunct: fail closed.
 */
export function WorkflowsPage({ route, onNavigate, read }: WorkflowsPageProps) {
  // Keying the detail view by workflowId remounts it (resetting read state)
  // when the reference changes; the catalog view keeps its filter state.
  if (!read) return <NotLiveReadyScreen route={route} />;
  return route.screenId === "workflows.detail"
    ? <DetailView key={route.params.workflowId} read={read} route={route} onNavigate={onNavigate} />
    : <CatalogView read={read} route={route} onNavigate={onNavigate} />;
}
