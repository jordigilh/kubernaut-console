// #113 Workflows catalog page — production route presentation.
//
// Renders the synthetic fixture catalog on the production routes
// `workflows.catalog` and `workflows.detail` under the scoped amendment in
// docs/design/console/workflow-stage-5-fixtures.md: a clearly labeled
// synthetic presentation, never a qualified live read. Records render only
// together with the authored fixture provenance and the persistent
// not-live-ready notice; detail resolution is exact (ID + supplied non-empty
// version) and fails closed with no name/latest/first-record fallback. No
// Select/Run/parameter-edit or other operational control exists here.

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { findWorkflow, workflowFixtures, type FixtureWorkflow } from "./workflow-fixtures";
import { actionTypeSummaries, catalogRows, filterCatalogRows, type WorkflowCatalogRow } from "./workflows-catalog";
// Production load path is the package exports entry
// (@kubernaut/ui-core/styles/workflows-page.css, imported by the standalone
// entry): vite lib mode extracts this component-local import into
// dist/index.css without a JS-side import, which no consumer loads. Kept for
// the vitest source-alias mode only.
import "./workflows-page.css";

export interface WorkflowsPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation for ordinary unmodified link clicks; undefined keeps native anchor behavior. */
  onNavigate?: (path: string) => void;
}

const SYNTHETIC_NOTICE =
  "Synthetic catalog preview — not live data. The authorized read-only catalog read is not yet qualified; no workflow can be selected, run or edited here.";

function detailHref(row: Pick<WorkflowCatalogRow, "id" | "version">): string {
  return formatConsoleRoute("workflows.detail", { workflowId: row.id }, { version: row.version });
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

function CatalogLink({ row, onNavigate }: { row: WorkflowCatalogRow; onNavigate?: (path: string) => void }) {
  return (
    <a
      href={detailHref(row)}
      onClick={linkClickHandler(onNavigate)}
    >
      Open workflow {row.id} version {row.version}
    </a>
  );
}

function FieldType({ label, value }: { label: string; value?: string }) {
  return <p>{label}: {value || "Not recorded"}</p>;
}

function CatalogTable({ rows, onNavigate }: { rows: readonly WorkflowCatalogRow[]; onNavigate?: (path: string) => void }) {
  return (
    <div className="kn-workflows-table-scroll">
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Description</th>
            <th>Applicability</th>
            <th>Category</th>
            <th>Status</th>
            <th>Action types</th>
            <th>Last updated</th>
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
              <td>{row.category || "Not recorded"}</td>
              <td>{row.status || "Not recorded"}</td>
              <td>{row.actionTypeCount}</td>
              <td>{row.lastUpdated || "Not recorded"}</td>
              <td><CatalogLink row={row} onNavigate={onNavigate} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ActionTypesTable({ workflows }: { workflows: readonly FixtureWorkflow[] }) {
  const summaries = actionTypeSummaries(workflows);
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

function CatalogView({ onNavigate }: { onNavigate?: (path: string) => void }) {
  const [tab, setTab] = useState<TabId>("catalog");
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState("");
  const [text, setText] = useState("");
  // WAI-ARIA tabs pattern: arrow keys move focus to the adjacent tab and
  // selection follows, so focus and aria-selected never diverge.
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  // In-scope records use the fixture's own uniqueness/scope rules; the page
  // never invents a broader set.
  const scoped = workflowFixtures.workflows.filter(
    (item) => findWorkflow(workflowFixtures, workflowFixtures.sourceScope, item) === item,
  );
  const rows = catalogRows(scoped);
  const filtered = filterCatalogRows(rows, { category, status, text });
  const categories = [...new Set(rows.map((row) => row.category).filter(Boolean))] as string[];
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
    <section className="kn-console-screen kn-workflows-page" aria-labelledby={headingId} data-fixture="true">
      <h1 id={headingId}>Workflows</h1>
      <p role="note" className="kn-console-not-live-note">{SYNTHETIC_NOTICE}</p>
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
      <ReadStatePanel
        label="Workflow catalog read"
        state={{
          // The read of the loaded synthetic set is ready (with provenance);
          // only a loaded set with no records at all is a valid empty read.
          // A filter that matches nothing is presented inside the ready view,
          // never as an unavailable read.
          status: rows.length === 0 ? "empty" : "ready",
          provenance: { source: workflowFixtures.source, observedAt: workflowFixtures.observedAt },
        }}
      >
        <p>Loaded workflow versions: {rows.length}</p>
        {tab === "catalog" ? (
          <div id="kn-workflows-panel-catalog" role="tabpanel" aria-labelledby="kn-workflows-tab-catalog" tabIndex={0}>
            <form className="kn-workflows-filters" onSubmit={(event) => event.preventDefault()}>
              <label>
                Category
                <select value={category} onChange={(event) => setCategory(event.target.value)}>
                  <option value="">All categories</option>
                  {categories.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>
                Status
                <select value={status} onChange={(event) => setStatus(event.target.value)}>
                  <option value="">All statuses</option>
                  {statuses.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>
                Filter by ID or name
                <input type="search" value={text} onChange={(event) => setText(event.target.value)} />
              </label>
            </form>
            {filtered.length > 0 ? (
              <CatalogTable rows={filtered} onNavigate={onNavigate} />
            ) : (
              <p>No workflow versions match the current filters.</p>
            )}
          </div>
        ) : (
          <div id="kn-workflows-panel-action-types" role="tabpanel" aria-labelledby="kn-workflows-tab-action-types" tabIndex={0}>
            <p>Distinct supplied action types: {actionTypeSummaries(scoped).length}</p>
            <ActionTypesTable workflows={scoped} />
          </div>
        )}
      </ReadStatePanel>
    </section>
  );
}

function DetailView({ route, onNavigate }: { route: ConsoleRoute; onNavigate?: (path: string) => void }) {
  const workflowId = route.params.workflowId ?? "";
  // The version must be supplied in the query and non-empty; an absent, empty
  // or whitespace-only version never resolves to latest/first record.
  const version = (route.query.version ?? "").trim();
  const headingId = useId();
  const workflow = version
    ? findWorkflow(workflowFixtures, workflowFixtures.sourceScope, { id: workflowId, version })
    : undefined;
  return (
    <section className="kn-console-screen kn-workflows-page" aria-labelledby={headingId} data-fixture="true">
      <a className="kn-workflows-back" href={formatConsoleRoute("workflows.catalog")} onClick={linkClickHandler(onNavigate)}>
        Back to catalog
      </a>
      <h1 id={headingId}>Workflow detail</h1>
      <p role="note" className="kn-console-not-live-note">{SYNTHETIC_NOTICE}</p>
      <ReadStatePanel
        label="Workflow definition read"
        state={workflow ? {
          status: "ready",
          provenance: { source: workflowFixtures.source, observedAt: workflowFixtures.observedAt },
        } : {
          status: "missing",
          message: `No workflow version is recorded for workflowId: ${workflowId}${version ? ` with version ${version}` : " (no version supplied)"}.`,
        }}
      >
        {workflow && (
          <section>
            <h2>Definition</h2>
            <FieldType label="Workflow ID" value={workflow.id} />
            <FieldType label="Workflow version" value={workflow.version} />
            <FieldType label="Name" value={workflow.name} />
            <FieldType label="Description" value={workflow.description} />
            <FieldType label="Applicability" value={workflow.applicability} />
            <FieldType label="Action" value={workflow.action} />
            <FieldType label="Engine" value={workflow.engine} />
            <FieldType label="Placement" value={workflow.placement} />
            <FieldType label="Schema" value={workflow.schema} />
            <FieldType label="Preconditions" value={workflow.preconditions} />
            <FieldType label="Category" value={workflow.category} />
            <FieldType label="Status" value={workflow.status} />
            <FieldType label="Last updated" value={workflow.lastUpdated} />
            {workflow.actionTypes && workflow.actionTypes.length > 0 ? (
              <>
                <h2>Action types</h2>
                <ul>
                  {workflow.actionTypes.map((actionType) => (
                    <li key={actionType.name}>{actionType.name}{actionType.description ? ` — ${actionType.description}` : ""}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p>Action types: Not recorded</p>
            )}
          </section>
        )}
      </ReadStatePanel>
    </section>
  );
}

/** Fixture-backed Workflows catalog page for the production routes (#113). */
export function WorkflowsPage({ route, onNavigate }: WorkflowsPageProps) {
  return route.screenId === "workflows.detail"
    ? <DetailView route={route} onNavigate={onNavigate} />
    : <CatalogView onNavigate={onNavigate} />;
}
