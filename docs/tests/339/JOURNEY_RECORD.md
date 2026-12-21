# #339 Journey Record — two-context/two-RR AF/KA lifecycle qualification (per #174 §5)

> Scaffold for the qualification journey's evidence record. The journey
> itself executes under #174's coordination on the #184 lane (helios08
> local mode); this file is filled per run and posted to #174. Source,
> synthetic, and deployed evidence are kept DISTINCT below; personas are
> referenced by role pseudonyms, never by real identity. Plan of record:
> `docs/tests/339/IMPLEMENTATION_PLAN.md` (v2, ratified 2026-12-20).

## Revisions

| Field | Value |
|---|---|
| Harness revision | <commit SHA of the run's kubernaut-console checkout> |
| Plan of record | docs/tests/339/IMPLEMENTATION_PLAN.md @ <SHA> |
| Kubernaut ref (PINNED per §5.5) | <pinned kubernaut SHA + resolve-pins override used> |
| Kubernaut-operator ref | <SHA or pin> |
| Scenarios ref | kubernaut-demo-scenarios @ <SHA> |
| Lane recipe | helios08 bring-up (validated recipe; environment-owner coordinated) |

## Environment

| Field | Value |
|---|---|
| Lane | helios08 local mode (#184) |
| Console deployment | <release/flip state; LIVE_E2E_310_WORKSPACE_FLIP for the workspace leg> |
| Identity provider | <Keycloak/Dex realm; personas provisioned> |
| Fixtures | console-e2e-339-a (crashloop), console-e2e-339-b (statefulset-pvc-failure), suffixed `<LIVE_E2E_NS_SUFFIX>` |
| Mock-LLM selectors | console_e2e_339_a / console_e2e_339_b (#316 discipline; self-test green) |
| Capacity bound | LIVE_E2E_339_MAX_SESSIONS = <value or unset> |

## Inputs

| Field | Value |
|---|---|
| Principal C1 (authorized) | <role pseudonym, e.g. "approver persona (sre grant)"> |
| Principal C2 (deny, M-10) | <role pseudonym, e.g. "read-only persona (reader grant)"> |
| Pane A message | crashloop investigate message on fixture A |
| Pane B message | statefulset-pvc-failure investigate message on fixture B (server-verified case relationship via the workspace leg, J-3) |

## Results

| Step/Cell | Outcome | Evidence sources (kept distinct) |
|---|---|---|
| J-1 identity | <result> | proxy userinfo read (deployed); audit attribution |
| J-2 RR-A created | <result> | RR CR read (deployed); InvestigationSession CR |
| J-3 RR-B created (flip-gated) | <result> | RR CR read; case-list read |
| J-4 presenter alternation | <result> | seat/popover transcript isolation; backend RR reads |
| J-5 bounded action on A | <result> | RR CR read; invoke-counter (G5) |
| J-6 status observation | <result> | RR CR reads; #2749 audit-lifecycle correlation read |
| J-7 cleanup | <result> | RR terminal phases; zero keepalive POSTs; lane teardown |
| M-1..M-10 | <per-cell results> | backend RR reads; keepalive counters; audit refusals |
| P-1..P-3 | <per-cell results> | RR CR reads; per-pane session identity |
| P-4 capacity observation | <result; typed max_sessions recorded as capacity, never concurrency failure> | console registry projection; KA typed error |

### Held cells (skip-marked; per plan §5.4)

| Cell | Held behind | Tracking |
|---|---|---|
| M-7 surface fencing specifics | ADR-008 follow-up variant (kubernaut#2884 console consumption) | #397 |
| Terminal presentation / follow-up Q&A | AF-managed follow-up session type (kubernaut#2884 / PR #2887) | #397 (TP-2884 class) |

## Unknowns

- <per-run unknowns: which approval bound fired (M-9), mid-journey
  expiries, capacity refusals, the #2785-wiring vs KA-inactivity
  comparison for M-4/M-5c (the #340 open decision), and any surface
  findings (e.g. the Rev 1 case-less displaced-pane re-presentation
  limitation recorded by the journey driver)>

## Provenance notes

- The lane auto-resolves kubernaut main HEAD at run time
  (`resolve-pins`); qualification runs PIN the ref (owner decision 2,
  2026-12-20) so this record and the run agree. A confirmation pass
  follows kubernaut#2884's console consumption (#397) landing.
- Backend-first discipline: every outcome above cites a
  server-authoritative source (RR/InvestigationSession CR reads, the
  #2749 correlation read, the proxy's session claims); UI surfaces appear
  only as ADR-014-ratified structural observations.
