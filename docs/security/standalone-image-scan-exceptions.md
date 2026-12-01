# Standalone image scan exception record

## Resolved — 2026-12-01 (runtime base moved to UBI 10)

The runtime base moved from `ubi9/nginx-126` to
`registry.access.redhat.com/ubi10/nginx-126:1795479895` at manifest-list
digest
`sha256:8e85a835878b40710c812342de5a05d3e40d494440157962c9b17f4b04fef096`
(RHEL 10.3, `sqlite-libs 3.46.1-6.el10_2`). This image scans **clean** —
0 findings, no `.trivyignore` entries required — against the Trivy DB of
2026-12-01. The 2026-11-30 sqlite-libs triage (CVE-2026-1193xx family,
fixed in RHEL 9 only by errata RHSA-2026:102648/104829 with no published
ubi9 image) is therefore obsolete and was removed from `.trivyignore`.
If a future UBI 10 rebuild regresses, re-triage per the process below.

## Current triage and temporary exception — 2026-11-14

PR #190's `security-scan` failure is a fresh runtime-image result, not stale
SARIF. Trivy `0.70.0` analysis `2168564588` scanned merge commit
`42c7195d3f6129a635acb3ea0d04cb623041a345` and reported 29 results: 20
gate-level HIGH and 9 MEDIUM. The filesystem scan in the same job reported
zero results.

The findings are inherited from the pinned runtime image
`registry.access.redhat.com/ubi9/nginx-126:1-1794514156` at manifest-list
digest
`sha256:f50ae8fe82e271456779c175015ac2e57576784de3ccd413460c69e55d89e137`:

| Package family | Installed | Trivy fixed version | Findings |
|---|---|---|---:|
| `krb5-libs` | `1.21.1-10.el9_8.1` | `1.21.1-10.el9_9.2` | 19 (10 HIGH, 9 MEDIUM) |
| `rpm`, `rpm-libs`, `rpm-build-libs`, `rpm-sign-libs`, `python3-rpm` | `4.16.1.3-40.el9` | `4.16.1.3-43.el9_9` | 10 HIGH |

Verification on the x86_64 `helios08` build host pulled the exact pinned
digest and refreshed the image's public UBI repositories. They expose only
`krb5-libs 1.21.1-10.el9_8.1` and the RPM family at `4.16.1.3-40.el9`.
Direct requests to the public UBI CDN returned HTTP 404 for the fixed
`krb5-libs-1.21.1-10.el9_9.2.x86_64.rpm` and
`rpm-4.16.1.3-43.el9_9.x86_64.rpm` objects. Red Hat publishes those versions
for subscribed RHEL 9 repositories in [RHSA-2026:99715](https://access.redhat.com/errata/RHSA-2026:99715)
and [RHSA-2026:99593](https://access.redhat.com/errata/RHSA-2026:99593), but
they are not currently available from public UBI repositories.

The registry's newest numeric `1-*` `ubi9/nginx-126` tag at triage time was
the already-pinned `1-1794514156`; no newer vendor image was available to
replace it. This remains a package-provenance blocker for the image maintainer
or Red Hat UBI publication pipeline.

As a temporary, explicitly expiring exception, `.trivyignore` records these 21
CVEs with Trivy's native `exp:2026-11-29` syntax. This 15-day waiver gives the
UBI publication pipeline time to produce a refreshed image; it is not a
vulnerability fix. Trivy will stop honoring the entries after the expiration
date. Remove the entries when public UBI publishes the fixed packages/image,
or renew only after a new package-availability review. Do not add RHEL-only
RPMs or change severity/reporting settings.

## Current review — 2026-10-31

PR #160 refreshes the runtime base to
`registry.access.redhat.com/ubi9/nginx-126:1-1793251909` at manifest-list digest
`sha256:afe4a17857e88905b559b28d61bfa6dd4169a79bde381b4c5dec3cf46608dd70`.
The timestamped tag and digest were independently resolved from the Red Hat
registry; the manifest list includes both `linux/amd64` and `linux/arm64`.
The build-stage pin, runtime `USER 1001`, and CI/release scan policies are unchanged.

Local Trivy 0.72.0 scans of that exact base on both architectures report **zero
fixable HIGH or CRITICAL findings** under the existing PR gate. This is base-image
evidence, not a deployed qualification or a claim that the image has no known
vulnerabilities. CI separately builds and scans the complete application image.
With the same local database, the preceding runtime digest
`sha256:c9d399b0bded6388a54addc7f3f4096f84bfff9f49790393acf23e6f8569db78`
reports 11 fixable package findings (10 HIGH and 1 CRITICAL across 8 CVEs).
CI also asserts runtime user `1001` and checks that `GET /` serves the built
application entry point before scanning the complete image.

The refreshed vendor image still contains two fixable MEDIUM package findings
for `CVE-2026-8932`: `curl-minimal` and `libcurl-minimal` at
`7.76.1-40.el9_8.8`. The Containerfile therefore upgrades only those RPMs to the
verified `7.76.1-40.el9_8.9` builds, available in the public UBI BaseOS repositories
for both x86_64 and aarch64. The patch runs as root only during image construction;
the final runtime user remains `1001`.

Why the MEDIUM findings also fail CI: the pinned Trivy action
`ed142fd0673e97e23eac54620cfb913e5ce36c25` unsets `TRIVY_SEVERITY` when generating
SARIF unless `limit-severities-for-sarif` is enabled. Thus the current image gate
includes all severities despite its HIGH/CRITICAL input. This fix preserves that
stricter behavior and remediates the two findings; it does not hide them by
changing the report/severity settings. Base-only HIGH/CRITICAL results are not
substitutes for the complete CI image scan.

The unfiltered `linux/amd64` HIGH/CRITICAL scan still reports **39 HIGH package
findings across 10 CVEs, zero CRITICAL**, all without a supplied fixed version:

| CVE | Affected package(s) | Current disposition |
|---|---|---|
| CVE-2026-43961 | `vim-filesystem`, `vim-minimal` | Existing unfixed exception, pending upstream fix. |
| CVE-2026-53613 | `util-linux` and its libraries | Existing unfixed exception, pending upstream fix. |
| CVE-2026-53615 | `util-linux` and its libraries | Existing unfixed exception, pending upstream fix. |
| CVE-2026-57585 | `python3-pip-wheel` | Existing unfixed exception, pending upstream fix. |
| CVE-2026-76641 | `expat` | Existing unfixed exception, pending upstream fix. |
| CVE-2026-97205 | `nginx` and its modules | Existing unfixed exception, pending upstream fix. |
| CVE-2026-15176 | `nginx` and its modules | Newly observed unfixed risk; maintainer disposition required. |
| CVE-2026-114613 | `python3-pip-wheel` | Newly observed unfixed risk; maintainer disposition required. |
| CVE-2026-119373 | `sqlite-libs` | Newly observed unfixed risk; maintainer disposition required. |
| CVE-2026-119586 | `sqlite-libs` | Newly observed unfixed risk; maintainer disposition required. |

The unchanged `ignore-unfixed` policy is not a new approval of those newly
observed risks. Review them on the existing weekly cadence and when upstream
fixes become available. Do not add ignores, reduce severity, disable scanners or
relax the fixable-vulnerability gate. The original snapshot below remains as
historical evidence; its resolved entries are not claims about the current base.

## Historical exception snapshot — 2026-10-17

**Record:** `SEC-EXC-2026-10-17-UBI-001`
**Status:** Accepted, pending upstream fixes
**Owner:** Kubernaut Console maintainers
**Opened:** 2026-10-17
**Review cadence:** Weekly CI/Dependabot runs and whenever either UBI base image changes

## Scope and policy

The CI pull-request scan builds the standalone image from
`packages/standalone/Containerfile` and runs Trivy against the local
`linux/amd64` artifact. It blocks fixable `HIGH` and `CRITICAL` findings, and the
current SARIF action behavior also blocks fixable lower-severity findings as
explained above. The
workflow's `ignore-unfixed: true` setting applies only to this local PR gate;
it does not suppress findings from the unchanged release digest scan.

This record covers unfixed findings inherited from the pinned UBI 9 NGINX
runtime image. They are not application dependencies introduced by the
console build. Each finding remains accepted until Red Hat publishes a fixed
package/image or the runtime base image is replaced. A subsequent scan must
refresh this record if the finding set changes.

## Evidence

- Runtime base: `registry.access.redhat.com/ubi9/nginx-126:1-1791969848`
- Runtime manifest digest: `sha256:0c3626527f8172f2d54ff67bb25ee286640572ff90a0002bcbe926a9c85ed079`
- Image scan: Trivy `0.72.0`, 2026-10-17
- Result: 39 HIGH package findings across 14 unique CVEs; 0 CRITICAL findings
- All listed findings had no fixed version in the Red Hat/Trivy result at scan time

## Accepted findings

| CVE | Severity/status | Affected package(s) | Disposition |
|---|---|---|---|
| CVE-2026-19445 | HIGH / end_of_life | `python3`, `python3-libs` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-19553 | HIGH / end_of_life | `python3`, `python3-libs` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-43961 | HIGH / affected | `vim-filesystem`, `vim-minimal` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-53613 | HIGH / affected | `util-linux` libraries | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-53615 | HIGH / affected | `util-linux` libraries | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-57585 | HIGH / affected | `python3-pip-wheel` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-76641 | HIGH / affected | `expat` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-77214 | HIGH / affected | `expat` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-79824 | HIGH / affected | `python3`, `python3-libs` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-88647 | HIGH / affected | `gnutls` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-88806 | HIGH / affected | `libX11`, `libX11-common` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-97205 | HIGH / affected | `nginx` modules | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-97687 | HIGH / affected | `python3-urllib3` | Accept pending an upstream fixed package or replacement runtime base. |
| CVE-2026-97689 | HIGH / affected | `python3-urllib3` | Accept pending an upstream fixed package or replacement runtime base. |

No CRITICAL finding was present in this scan. Fixable HIGH or CRITICAL findings
remain blocking if they appear in future scans.

## Resolution — 2026-11-30

The temporary `.trivyignore` exception has been removed. The `feat/167`
container hardening (PR #201) resolves the underlying package-provenance
blocker durably: the runtime stage now runs a plain build-time
`dnf -y upgrade --refresh` against the image's public UBI repositories,
which pulls the fixed `krb5-libs` and `rpm` family versions (verified in
the CI build transaction and by a green `security-scan`). UBI repositories
expose no advisory (`updateinfo`) metadata, so `dnf upgrade --security` is
a no-op there — a plain full upgrade is the working mechanism. The
Containerfile also pre-creates `/run/nginx.pid` with `USER 1001`
ownership (the upgrade's RPM scriptlets reset it root-owned, which kills
the non-root nginx master) and validates the configuration and a
non-root startup at build time.

When triaging future scan failures, distinguish: (a) newly published CVEs
against a digest-pinned base (fix: bump the vendor tag/digest or extend
the build-time upgrade), (b) CVEs whose fixes exist only in subscribed
RHEL repos (the pre-#201 situation — now handled by the build-time
upgrade when UBI publishes the fixed RPMs), and (c) genuinely unfixed
CVEs (`.trivyignore` with an expiry, per this record's original policy).
