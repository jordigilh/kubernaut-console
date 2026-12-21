#!/usr/bin/env python3
"""Business-level regression tests for the screen-style hook-contract check.

Each test exercises one failure mode the checker exists to catch (the
#353 class), plus the pending-shrink anti-regression rule. Run with:
python3 scripts/test_console_screen_styles.py
"""

from __future__ import annotations

import importlib.util
import json
import re
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-console-screen-styles.py")
SPEC = importlib.util.spec_from_file_location("check_console_screen_styles", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
CHECK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECK)

GREEN_CSS = """.kn-console-screen{padding:1rem}
.kn-overview{display:grid}
.kn-approval-console{display:flex}
.kn-approval-panel{border:1px solid}
.kn-workflows-page table{width:100%}
.kn-executions-live .kn-executions-live-block>p{margin:0}
.kn-exec-verification{display:grid}
.kn-history-detail .kn-history-detail-view>p{margin:0}
.kn-investigations-live table{width:100%}
.kn-inv-workspace-view{display:grid}
.kn-console-policies-hub .kn-console-policies-grid{display:grid}
.kn-console-policy-context .kn-console-policy-context-grid{display:grid}
.kn-console-policy-scope .kn-console-policy-scope-list{display:grid}
.kn-audit-query{display:flex}
.kn-console-resources .kn-console-resources-list{display:grid}
.kn-console-administration .kn-console-administration-grid{display:grid}
.kn-console-settings .kn-foundation-read>p:last-child{margin:0}
.kn-chat{color:red}
.kn-inv-case{display:grid}
.kn-scope-visual{display:block}
"""
# Every screen's hooks plus the shared token; used as the all-green baseline.
FULL_CSS = GREEN_CSS + "".join(
    ".%s{display:block}\n" % h
    for hs in ["kn-approval-console", "kn-investigations-live", "kn-inv-case", "kn-inv-workspace-view",
               "kn-executions-live", "kn-exec-verification", "kn-history-detail", "kn-console-resources", "kn-scope-visual",
               "kn-console-policies-hub", "kn-console-policy-context", "kn-console-policy-scope",
               "kn-audit-query", "kn-console-administration", "kn-console-settings"]
    for h in [hs]
)

REGISTRY_IDS = ["overview", "approvals.inbox", "approvals.review", "investigations.list",
                "investigations.case", "investigations.workspace", "workflows.catalog", "workflows.detail",
                "workflows.executions", "executions.detail", "outcomes.verification", "executions.history", "resources.list",
                "resources.detail", "clusters.list", "clusters.detail", "governance.policies",
                "policies.context", "policies.scope", "governance.audit", "audit.event", "administration",
                "settings.console", "settings.access"]

SOURCES = {
    "overview-page.tsx": '<section className="kn-console-screen kn-overview">',
    "ApprovalsPage.tsx": '<div className="kn-approval-panel">',
    "ApprovalConsole.tsx": '<div className="kn-approval-console" data-fixture="true">',
    "investigations-page.tsx": '<section className="kn-console-screen kn-investigations-live" data-live="true"><div className="kn-inv-case"></div><div className="kn-inv-workspace-view"></div>',
    "workflows-page.tsx": '<section className="kn-console-screen kn-workflows-page">',
    "executions-page.tsx": '<section className="kn-console-screen kn-executions-live" data-live="true"><div className="kn-exec-verification"></div><section className="kn-console-screen kn-history-detail" data-live="true"></section>',
    "resources-page.tsx": '<div className="kn-console-resources">',
    "fixture-scope.tsx": '<div className="kn-scope-visual">',
    "policies-hub.tsx": '<div className="kn-console-policies-hub">',
    "policy-context-page.tsx": '<div className="kn-console-policy-context">',
    "policies-scope-page.tsx": '<div className="kn-console-policy-scope">',
    "audit-live.tsx": '<form className="kn-audit-query">',
    "administration-page.tsx": '<div className="kn-console-administration">',
    "settings-screens.tsx": '<div className="kn-console-settings">',
    "ChatContainer.tsx": '<div className="kn-chat">',
}


def manifest_with(pending_overrides=None, drop_pending=(), unbundled=None, drop_hooks=(), shared=None):
    manifest = json.loads((Path(__file__).resolve().parents[1] / "docs/design/console/screen-style-hooks.json").read_text())
    hooks = {k: v for k, v in manifest["hooks"].items() if k not in drop_hooks}
    pending = {k: v for k, v in manifest["pending"].items() if k not in drop_pending}
    pending.update(pending_overrides or {})
    return {"hooks": hooks, "shared": shared if shared is not None else manifest["shared"], "pending": pending,
            "unbundled": unbundled if unbundled is not None else manifest["unbundled"],
            "scope": manifest["scope"], "notes": manifest.get("notes", {})}


def _entry_without(entry_text, import_specifier):
    """The entry text with exactly the one @import statement removed."""
    return re.sub(r'@import\s+(?:url\(\s*)?["\']' + re.escape(import_specifier) + r'["\']\s*;?', '', entry_text, count=1)


def ui_core_css():
    root = Path(__file__).resolve().parents[1] / "packages/ui-core/src"
    return {str(p.relative_to(root)) for p in list(root.glob("console/*.css")) + list(root.glob("styles/*.css"))}


def evaluate(manifest, css, sources=None, screen_ids=None, css_files=None, reachable=None):
    if reachable is None:
        # The real reachability of the real entry -- repo drift (e.g. new
        # stylesheets landing on main) updates this automatically instead of
        # failing against a stale synthetic set.
        repo = Path(__file__).resolve().parents[1]
        reachable = CHECK.reachable_css(
            repo / "packages/standalone/src/index.css",
            (repo / "packages/ui-core/src").resolve(),
            CHECK.exports_map(json.loads((repo / "packages/ui-core/package.json").read_text())))
    return CHECK.evaluate(
        manifest,
        screen_ids if screen_ids is not None else REGISTRY_IDS,
        css,
        sources if sources is not None else SOURCES,
        css_files if css_files is not None else ui_core_css(),
        reachable,
    )


class GreenPathTests(unittest.TestCase):
    def test_current_manifest_and_partial_bundle_pass_landing_green(self) -> None:
        """End state (#354 complete): every hook-contract token ships —
        pending is empty. The graduated history: investigations.case and
        clusters.list/detail in #355; the shared kn-console-screen shell
        in #399 (PR 1); the workflows/executions family in #401 (PR 2);
        investigations.list/workspace in #404 (PR 3); the governance
        family in #408 (PR 4); resources/administration/settings in PR 5.
        The hook contract is now hard for every screen: removing a rule
        fails CI with no pending escape hatch left."""
        self.assertEqual(evaluate(manifest_with(), GREEN_CSS), [])

    def test_fully_shipped_bundle_passes(self) -> None:
        # #354 complete: pending is empty, so the green-path state and the
        # fully-shipped state coincide — this pin keeps the FULL_CSS
        # bundle (every hook with an isolated rule) passing alongside the
        # composed GREEN_CSS above.
        self.assertEqual(evaluate(manifest_with(), FULL_CSS), [])


class HookContractTests(unittest.TestCase):
    def test_new_screen_without_hook_contract_fails(self) -> None:
        ids = REGISTRY_IDS + ["settings.platform"]
        errors = evaluate(manifest_with(), GREEN_CSS, screen_ids=ids)
        self.assertTrue(any("missing: ['settings.platform']" in e for e in errors), errors)

    def test_hook_vanished_from_source_fails(self) -> None:
        # Shipped or pending alike, a hook class that stops mounting in
        # source fails loudly (with pending empty since #354 completed,
        # this exercises the hard-contract case).
        sources = {k: v.replace("kn-investigations-live", "") for k, v in SOURCES.items()}
        errors = evaluate(manifest_with(), GREEN_CSS, sources=sources)
        self.assertTrue(any("kn-investigations-live" in e and "not mounted" in e for e in errors), errors)

    def test_prefixed_selector_does_not_count_as_a_rule(self) -> None:
        """`.kn-overview` must not be satisfied by `.kn-overview-explore`."""
        self.assertEqual(CHECK.selector_rules(".kn-overview-explore{display:grid}", "kn-overview"), 0)
        self.assertEqual(CHECK.selector_rules(".kn-overview{display:grid}", "kn-overview"), 1)
        self.assertEqual(CHECK.selector_rules(".kn-overview .card{display:grid}", "kn-overview"), 1)

    def test_combinator_and_functional_pseudo_selectors_count(self) -> None:
        """Review comment 4934361635: minified combinators, id selectors and
        functional pseudo-classes must count as rules for shipped tokens."""
        for css in (".kn-overview>.child{}", ".kn-overview+.x{}", ".kn-overview~.y{}",
                    ":is(.kn-overview){}", ":where(.kn-overview){}", ".kn-overview#main{}"):
            self.assertEqual(CHECK.selector_rules(css, "kn-overview"), 1, css)
        self.assertEqual(CHECK.selector_rules(".kn-overview-explore{display:grid}", "kn-overview"), 0)

    def test_supports_condition_does_not_count_as_a_rule(self) -> None:
        """Follow-up CodeRabbit finding: an @supports condition mentions the
        hook without styling it; only rules inside the block count."""
        self.assertEqual(CHECK.selector_rules("@supports selector(.kn-overview){.other{display:block}}", "kn-overview"), 0)
        self.assertEqual(CHECK.selector_rules("@supports selector(.kn-overview){.kn-overview{color:red}}", "kn-overview"), 1)
        self.assertEqual(CHECK.selector_rules(":is(.kn-overview){}", "kn-overview"), 1)

    def test_data_testid_comment_and_aria_label_do_not_mount(self) -> None:
        """Review comment 4934361657: a hook named outside a className
        value (data-testid, aria-label, comment) is not a live mount."""
        sources = {
            "a.tsx": '<div data-testid="kn-x">kn-x</div>',
            "b.tsx": "// kn-x mentioned in a comment\nexport const x = 1;\n",
            "c.tsx": '<div aria-label="kn-x">',
        }
        self.assertFalse(CHECK.mounted("kn-x", sources))

    def test_expression_classnames_do_not_mount(self) -> None:
        """clsx/ternary/&&/identifier classNames are fail-loud rejections:
        they must not silently keep a dead hook green."""
        sources = {
            "a.tsx": '<div className={cond ? "kn-x" : "kn-y"}>',
            "b.tsx": '<div className={clsx("kn-x")}>',
            "c.tsx": '<div className={cond && "kn-x"}>',
            "d.tsx": "<div className={styles.foo}>",
        }
        self.assertFalse(CHECK.mounted("kn-x", sources))
        self.assertFalse(CHECK.mounted("kn-y", sources))

    def test_interpolation_attached_to_a_hook_is_not_a_mount(self) -> None:
        """Follow-up CodeRabbit finding: `kn-x${suffix}` leaves the complete
        class unknown, so it must not count; `kn-x ${extra}` still does."""
        self.assertFalse(CHECK.mounted("kn-x", {"a.tsx": "<div className={`kn-x${mode}`}>"}))
        self.assertTrue(CHECK.mounted("kn-x", {"a.tsx": "<div className={`kn-x ${mode}`}>"}))
        self.assertFalse(CHECK.mounted("kn-x", {"a.tsx": "<div className={`${prefix}kn-x`}>"}))

    def test_commented_out_classname_does_not_mount(self) -> None:
        """CodeRabbit 4935311292: commented-out attributes must not count,
        in every comment form, while real mounts in the same file -- even
        on the same line (see fixture-governance.tsx) -- still do."""
        sources = {
            "jsx-comment.tsx": '<div>{/* <div className="kn-x" /> */}<span className="kn-real">x</span></div>',
            "block-comment.tsx": '/* <div className="kn-x"> */\nexport const a = 1;\n',
            "line-comment.tsx": '// <div className="kn-x">\nexport const b = 1;\n',
            "protocol-url.tsx": 'const u = "https://example.com";\n<div className="kn-real2">y</div>',
        }
        self.assertFalse(CHECK.mounted("kn-x", sources))
        self.assertTrue(CHECK.mounted("kn-real", sources))
        self.assertTrue(CHECK.mounted("kn-real2", sources))

    def test_expression_continuing_after_a_literal_does_not_mount(self) -> None:
        """CodeRabbit 4935311292: {"kn-x" && "kn-y"} evaluates to kn-y, so
        kn-x must not count. Any expression continuing after a literal is
        rejected -- including spaced ternaries and concatenations."""
        sources = {
            "a.tsx": '<div className={"kn-x" && "kn-y"}>',
            "b.tsx": '<div className={"kn-x" + "kn-z"}>',
            "c.tsx": '<div className={ cond ? "kn-x" : "kn-y" }>',
        }
        for hook in ("kn-x", "kn-y", "kn-z"):
            self.assertFalse(CHECK.mounted(hook, sources), hook)

    def test_comment_inside_braces_never_changes_the_verdict(self) -> None:
        """Pins strip-then-match ordering: a comment inside braces leaves
        a lone literal mountable, and a continuing expression rejected."""
        self.assertTrue(CHECK.mounted("kn-x", {"a.tsx": '<div className={/* c */ "kn-x"}>'}))
        self.assertTrue(CHECK.mounted("kn-x", {"b.tsx": '<div className={"kn-x" /* trailing */}>'}))
        self.assertFalse(CHECK.mounted("kn-x", {"c.tsx": '<div className={"kn-x" && /* c */ "kn-y"}>'}))

    def test_string_literals_preserve_comment_shaped_text(self) -> None:
        """The scanner classifies by string state, not neighbor characters,
        so literals containing /* or // no longer swallow later mounts."""
        sources = {
            "a.tsx": 'const s = "a /* b";\n<div className="kn-x">\n/* end */',
            "b.tsx": '// note /* below\n<div className="kn-x">\n/* end */',
            "c.tsx": 'const s = "a // b"; <div className="kn-x">',
            "d.tsx": 'const s = "a//b"; <div className="kn-x">',
            "e.tsx": "const t = `a // b`;\n<div className=\"kn-x\">",
        }
        for name, src in sources.items():
            self.assertTrue(CHECK.mounted("kn-x", {name: src}), name)

    def test_scanner_loss_assumptions_fail_loud(self) -> None:
        """strip_source_comments documents its fail-loud loss assumptions;
        pin them so a future scanner tweak cannot silently flip a loss
        into a green. All losses are loud ("not mounted"), never silent."""
        # Regex literal containing // is read as a comment.
        self.assertFalse(CHECK.mounted("kn-x", {"a.tsx": 'const r = /[//]/; <div className="kn-x">'}))
        # JSX text containing // loses the rest of its line (no : guard).
        self.assertFalse(CHECK.mounted("kn-x", {"b.tsx": '<a>see https://example.com</a> <div className="kn-x">'}))
        # Unterminated /* swallows to end of file.
        self.assertFalse(CHECK.mounted("kn-x", {"c.tsx": 'const a = 1; /* unterminated\n<div className="kn-x">'}))
        # A lone unbalanced double quote in JSX text makes the scanner read
        # code as a string, so comments in that span are NOT stripped --
        # a commented-out attribute there still counts (documented caveat).
        self.assertTrue(CHECK.mounted("kn-x", {"d.tsx": '<p>don"t</p> // <div className="kn-x">'}))
        # A line comment glued to a closing */ keeps one slash -- the
        # attribute after it still counts (documented caveat).
        self.assertTrue(CHECK.mounted("kn-x", {"e.tsx": 'const a = 1/* c *// <div className="kn-x">'}))

    def test_interpolation_comments_do_not_mount(self) -> None:
        """CodeRabbit 4938474161: comments inside ${...} interpolations are
        stripped (recursively, string-aware), so a hook named only in an
        interpolation comment does not count, while the literal part and
        later tokens in the same template still mount."""
        src = "<div className={`kn-x ${/* kn-y */ false}`}>"
        self.assertTrue(CHECK.mounted("kn-x", {"a.tsx": src}))
        self.assertFalse(CHECK.mounted("kn-y", {"a.tsx": src}))
        # A comment mid-value keeps later tokens in the same template.
        src2 = "<div className={`kn-a ${/* c */ cond} kn-b`}>"
        self.assertTrue(CHECK.mounted("kn-a", {"b.tsx": src2}))
        self.assertTrue(CHECK.mounted("kn-b", {"b.tsx": src2}))
        # Nested template inside an interpolation: comments stripped at
        # every depth. (Pinned via the scanner: CLASSNAME_ATTR_RE
        # deliberately does not match className values containing a
        # nested template -- documented "truncates only at a nested
        # backtick" -- so mounted() reports not-mounted, fail loud.)
        src3 = "<div className={`kn-c ${`inner ${/* kn-d */ 1}`}`}>"
        stripped = CHECK.strip_source_comments(src3)
        self.assertIn("kn-c", stripped)
        self.assertNotIn("kn-d", stripped)
        self.assertFalse(CHECK.mounted("kn-c", {"c.tsx": src3}))
        # String-aware brace tracking: f("{") no longer over-extends the
        # template, so a later comment strips and a later mount counts.
        src4 = 'const t = `a${ f("{") }`\n// <div className="kn-x">\n<div className="kn-real">'
        self.assertFalse(CHECK.mounted("kn-x", {"d.tsx": src4}))
        self.assertTrue(CHECK.mounted("kn-real", {"d.tsx": src4}))

    def test_inline_comment_after_code_does_not_mount(self) -> None:
        """CodeRabbit 4936781037: `1// <div className="kn-x" />` is a line
        comment (no // operator exists outside literals), so the
        commented-out attribute must not count, while real mounts on
        later lines still do. URL strings stay intact."""
        sources = {
            "a.tsx": 'const value = 1// <div className="kn-x" />\nconst real = <div className="kn-real" />;',
            "b.tsx": 'const u = "https://example.com";\n<div className="kn-real2">y</div>',
            "c.tsx": "const p = '//example.com/x';\n<div className=\"kn-real3\">z</div>",
            "d.tsx": "const t = `//example.com`;\n<div className=\"kn-real4\">w</div>",
        }
        self.assertFalse(CHECK.mounted("kn-x", sources))
        for hook in ("kn-real", "kn-real2", "kn-real3", "kn-real4"):
            self.assertTrue(CHECK.mounted(hook, sources), hook)

    def test_string_end_followed_by_inline_comment_does_not_mount(self) -> None:
        """CodeRabbit 4938325923: `"abc"// <div className="kn-x" />` is a
        comment after a closing quote, not a protocol-relative URL; and a
        URL containing // keeps a later same-line mount intact."""
        src = 'const value = "abc"// <div className="kn-x" />\nconst real = <div className="kn-real" />;'
        self.assertFalse(CHECK.mounted("kn-x", {"a.tsx": src}))
        self.assertTrue(CHECK.mounted("kn-real", {"a.tsx": src}))
        self.assertTrue(CHECK.mounted("kn-x", {"b.tsx": 'const u = "https://example.com/a//b"; <div className="kn-x">'}))

    def test_shared_contract_cannot_be_dropped(self) -> None:
        """CodeRabbit 4938293804: shared=[] (with its pending entry removed)
        must fail loudly instead of silently retiring the shell contract."""
        manifest = manifest_with(shared=[], drop_pending={"kn-console-screen"})
        errors = evaluate(manifest, GREEN_CSS)
        self.assertTrue(any("shared must list" in e for e in errors), errors)

    def test_story_only_mount_is_not_a_live_mount(self) -> None:
        """CodeRabbit 4938293795: a hook that appears only in a *.stories.tsx
        decorator must fail the mounted check -- live_sources() excludes
        test/spec/spike/stories files."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "packages/ui-core/src").mkdir(parents=True)
            (root / "packages/standalone/src").mkdir(parents=True)
            (root / "packages/ui-core/src/Some.stories.tsx").write_text(
                '<div className="kn-investigations-live">')
            CHECK.UI_CORE_SRC = root / "packages/ui-core/src"
            CHECK.STANDALONE_SRC = root / "packages/standalone/src"
            try:
                sources = CHECK.live_sources()
                self.assertEqual(sources, {})
                self.assertFalse(CHECK.mounted("kn-investigations-live", sources))
            finally:
                CHECK.UI_CORE_SRC = SCRIPT.parents[1] / "packages/ui-core/src"
                CHECK.STANDALONE_SRC = SCRIPT.parents[1] / "packages/standalone/src"

    def test_shipped_token_with_non_integer_pending_entry_fails(self) -> None:
        """Fresh-eyes finding: the pending int check must run for tokens
        whose hooks all have rules too, not only zero-rule tokens."""
        errors = evaluate(manifest_with(pending_overrides={"chat": "oops"}), GREEN_CSS)
        self.assertTrue(any("chat" in e and "tracking issue" in e for e in errors), errors)

    def test_string_template_and_braced_classnames_mount(self) -> None:
        sources = {
            "a.tsx": '<section\n  className="kn-console-screen kn-x"\n>',
            "b.tsx": '<div className={"kn-x"}>',
            "c.tsx": "<div className={`kn-x\nkn-y`}>",
            "d.tsx": '<div className={\n  "kn-x"\n}>',
        }
        for hook in ("kn-x", "kn-y"):
            self.assertTrue(CHECK.mounted(hook, sources), hook)

    def test_every_manifest_hook_is_mounted_in_real_source(self) -> None:
        """Landing-green pin: the className-scoped matcher still finds every
        hook of the real manifest in the real (non-test/spec/spike/stories)
        sources."""
        manifest = json.loads((Path(__file__).resolve().parents[1] / "docs/design/console/screen-style-hooks.json").read_text())
        hooks = {h for hs in manifest["hooks"].values() for h in hs} | set(manifest["shared"])
        sources = CHECK.live_sources()
        for hook in sorted(hooks):
            self.assertTrue(CHECK.mounted(hook, sources), hook)

    def test_hook_borrowing_does_not_green_light_a_zero_css_screen(self) -> None:
        """Appending an already-shipped hook (kn-chat) to a pending screen's
        list must NOT let its pending entry be deleted while its own hook
        still has zero rules (review finding 2)."""
        manifest = manifest_with(drop_pending={"overview"})
        manifest["hooks"]["overview"] = ["kn-overview", "kn-chat"]
        css_without_overview = GREEN_CSS.replace(".kn-overview{display:grid}\n", "")
        errors = evaluate(manifest, css_without_overview)
        self.assertTrue(any("overview" in e and "no rules" in e for e in errors), errors)

    def test_test_only_mount_is_not_a_live_mount(self) -> None:
        """A hook that appears only in a *.test.tsx file must fail the
        mounted check: live_sources() excludes test/spec/spike/stories
        files."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "packages/ui-core/src").mkdir(parents=True)
            (root / "packages/standalone/src").mkdir(parents=True)
            (root / "packages/ui-core/src/Some.test.tsx").write_text(
                '<div className="kn-investigations-live">')
            CHECK.UI_CORE_SRC = root / "packages/ui-core/src"
            CHECK.STANDALONE_SRC = root / "packages/standalone/src"
            try:
                sources = CHECK.live_sources()
                self.assertEqual(sources, {})
                self.assertFalse(CHECK.mounted("kn-investigations-live", sources))
            finally:
                CHECK.UI_CORE_SRC = SCRIPT.parents[1] / "packages/ui-core/src"
                CHECK.STANDALONE_SRC = SCRIPT.parents[1] / "packages/standalone/src"

    def test_commented_out_selector_does_not_count_as_a_rule(self) -> None:
        """CSS comments are stripped before scanning (review finding 4)."""
        self.assertEqual(CHECK.selector_rules(CHECK.strip_css_comments("/* .kn-overview {} */"), "kn-overview"), 0)

    def test_boolean_pending_entry_fails(self) -> None:
        """`true` in JSON is not a tracking issue number (review finding 3)."""
        errors = evaluate(manifest_with(pending_overrides={"administration": True}), GREEN_CSS)
        self.assertTrue(any("administration" in e and "tracking issue number" in e for e in errors), errors)

    def test_missing_exports_entry_raises_a_clean_error(self) -> None:
        """A ui-core styles import with no exports entry must raise a
        readable ValueError, not a KeyError (review finding 5)."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            (root / "entry.css").write_text('@import "@kubernaut/ui-core/styles/missing.css";\n')
            with self.assertRaises(ValueError) as ctx:
                CHECK.reachable_css(root / "entry.css", (root / "src").resolve(), {})
            self.assertIn("missing.css", str(ctx.exception))


class PendingShrinkTests(unittest.TestCase):
    """The anti-regression rules around `pending` (a token may graduate only
    by landing CSS; a pending entry needs an integer tracking issue),
    exercised on a SYNTHETIC token now that #354 is complete and the real
    manifest carries no pending entries: administration is stripped from
    the fixture bundle to stand in for an unshipped screen."""

    ADMINISTRATION_CSS = GREEN_CSS.replace(
        ".kn-console-administration .kn-console-administration-grid{display:grid}\n", "")

    def test_token_without_css_passes_while_pending(self) -> None:
        errors = evaluate(manifest_with(pending_overrides={"administration": 354}), self.ADMINISTRATION_CSS)
        self.assertEqual(errors, [])

    def test_pending_entry_removed_without_css_fails(self) -> None:
        errors = evaluate(manifest_with(), self.ADMINISTRATION_CSS)
        self.assertTrue(any("administration" in e and "no rules" in e for e in errors), errors)

    def test_pending_entry_without_issue_number_fails(self) -> None:
        errors = evaluate(manifest_with(pending_overrides={"administration": "later"}), self.ADMINISTRATION_CSS)
        self.assertTrue(any("administration" in e and "tracking issue number" in e for e in errors), errors)

    def test_pending_may_shrink_once_css_lands(self) -> None:
        # The real end state: administration ships (GREEN_CSS) and carries
        # no pending entry — and no error.
        errors = evaluate(manifest_with(), GREEN_CSS)
        self.assertFalse(any("administration" in e for e in errors), errors)


class ReachabilityTests(unittest.TestCase):
    def test_unreachable_unallowlisted_css_fails(self) -> None:
        css_files = ui_core_css() | {"console/screen-x.css"}
        errors = evaluate(manifest_with(), GREEN_CSS, css_files=css_files)
        self.assertTrue(any("screen-x.css" in e for e in errors), errors)

    def test_stale_unbundled_entry_for_a_bundled_file_fails(self) -> None:
        # #355: fixture-scope-visual.css is genuinely bundled now, so the
        # stale-entry simulation uses the REAL reachable set (evaluate's
        # default) and injects only the stale unbundled entry into the
        # manifest. Using the real default also pins that the file is truly
        # reachable: if the @import regressed away, the injected entry
        # would no longer collide and this test would fail.
        manifest = manifest_with()
        manifest["unbundled"] = {**manifest["unbundled"], "console/fixture-scope-visual.css": 355}
        errors = evaluate(manifest, GREEN_CSS)
        self.assertTrue(any("actually bundled" in e and "fixture-scope-visual.css" in e for e in errors), errors)

    def test_dropped_fixture_import_fails_by_name(self) -> None:
        """#355 companion: with either @import regressed away, the real
        manifest must fail naming the file (not with an opaque empty list,
        which is how the stale-entry test above would fail). The graduated
        unbundled removal is what turns the regression loud."""
        repo = Path(__file__).resolve().parents[1]
        entry = repo / "packages/standalone/src/index.css"
        entry_text = entry.read_text()
        exports = CHECK.exports_map(json.loads((repo / "packages/ui-core/package.json").read_text()))
        for spec in ("@kubernaut/ui-core/styles/fixture-investigations.css",
                     "@kubernaut/ui-core/styles/fixture-scope-visual.css"):
            with self.subTest(spec=spec):
                reduced = _entry_without(entry_text, spec)
                self.assertNotEqual(reduced, entry_text, "the real entry must import " + spec)
                with tempfile.TemporaryDirectory() as directory:
                    probe = Path(directory) / "entry.css"
                    probe.write_text(reduced)
                    reachable = CHECK.reachable_css(
                        probe, (repo / "packages/ui-core/src").resolve(), exports)
                errors = evaluate(manifest_with(), GREEN_CSS, reachable=reachable)
                filename = spec.rsplit("/", 1)[1]
                self.assertTrue(any("not reachable" in e and filename in e for e in errors), errors)

    def test_unbundled_entry_for_missing_file_fails(self) -> None:
        css_files = ui_core_css() - {"console/fixture-workflows.css"}
        errors = evaluate(manifest_with(), GREEN_CSS, css_files=css_files)
        self.assertTrue(any("fixture-workflows.css" in e and "do not exist" in e for e in errors), errors)

    def test_unbundled_entry_without_issue_number_fails(self) -> None:
        """Review comment 4934361686: non-int unbundled values lose the
        exemption -- strings, null and booleans all fail."""
        for bad in ("later", None, True):
            manifest = manifest_with()
            manifest["unbundled"] = {**manifest["unbundled"], "console/fixture-workflows.css": bad}
            errors = evaluate(manifest, GREEN_CSS)
            self.assertTrue(any("fixture-workflows.css" in e and "tracking issue" in e for e in errors),
                            (bad, errors))

    def test_integer_unbundled_entry_keeps_the_exemption(self) -> None:
        manifest = manifest_with()
        manifest["unbundled"] = {**manifest["unbundled"], "console/fixture-workflows.css": 355}
        errors = evaluate(manifest, GREEN_CSS)
        self.assertFalse(any("fixture-workflows.css" in e for e in errors), errors)


class ImportChainTests(unittest.TestCase):
    def test_reachable_css_follows_exports_and_nested_imports(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            exports = {"styles/page.css": "./src/console/page.css"}
            (root / "src/console").mkdir(parents=True)
            (root / "src/console/page.css").write_text('@import "../styles/nested.css";\n')
            (root / "src/styles").mkdir(parents=True)
            (root / "src/styles/nested.css").write_text("body{margin:0}\n")
            (root / "src/styles/unused.css").write_text("body{margin:1px}\n")
            (root / "entry.css").write_text('@import "@kubernaut/ui-core/styles/page.css";\n')
            reachable = CHECK.reachable_css(root / "entry.css", (root / "src").resolve(), exports)
            self.assertEqual(reachable, {"console/page.css", "styles/nested.css"})
            self.assertNotIn("styles/unused.css", reachable)

    def test_extensionless_css_export_resolves(self) -> None:
        """Follow-up CodeRabbit finding: the extensionless `./styles` export
        (→ ./src/index.css) must be in the exports map so
        `@import "@kubernaut/ui-core/styles"` resolves instead of raising."""
        exports = CHECK.exports_map({"exports": {
            ".": {"import": "./dist/index.js"},
            "./styles": "./src/index.css",
            "./styles/approval-console.css": "./src/styles/approval-console.css"}})
        self.assertEqual(exports, {"styles": "src/index.css",
                                   "styles/approval-console.css": "src/styles/approval-console.css"})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            (root / "src/index.css").write_text("body{margin:0}\n")
            entry = root / "entry.css"
            entry.write_text('@import "@kubernaut/ui-core/styles";\n')
            self.assertIn("index.css", CHECK.reachable_css(entry, (root / "src").resolve(), exports))

    def test_dropped_import_makes_previously_reachable_css_unreachable(self) -> None:
        """The issue's 'dropped @import' catch, against the REAL entry file:
        remove one ui-core import statement from
        packages/standalone/src/index.css and its resolved file must fall
        out of the reachable set. Robust to multi-importer files: a file
        imported twice (e.g. document-base.css, also imported by
        console/foundation.css) stays reachable, so the test picks an
        import whose removal genuinely shrinks the set."""
        repo = Path(__file__).resolve().parents[1]
        entry = repo / "packages/standalone/src/index.css"
        entry_text = entry.read_text()
        imports = CHECK.IMPORT_RE.findall(entry_text)
        exports = CHECK.exports_map(json.loads((repo / "packages/ui-core/package.json").read_text()))
        ui_core_src = (repo / "packages/ui-core/src").resolve()
        baseline = CHECK.reachable_css(entry, ui_core_src, exports)
        candidates = [i for i in imports if i.startswith("@kubernaut/ui-core/")]
        self.assertGreaterEqual(len(candidates), 2, "expected the real entry to import >= 2 ui-core stylesheets")
        dropped = None
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            probe = root / "entry.css"
            for candidate in candidates:
                probe.write_text(_entry_without(entry_text, candidate))
                reachable_probe = CHECK.reachable_css(probe, ui_core_src, exports)
                resolved_probe = next(p.lstrip('./').removeprefix('src/') for s, p in exports.items()
                                      if candidate.endswith(s))
                if resolved_probe in baseline and resolved_probe not in reachable_probe:
                    dropped = candidate
                    break
        self.assertIsNotNone(dropped, "no single ui-core import in the real entry reduces the reachable set")
        reduced = _entry_without(entry_text, dropped)
        self.assertNotIn(dropped, reduced)
        self.assertEqual(len(CHECK.IMPORT_RE.findall(reduced)), len(imports) - 1)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            (root / "entry.css").write_text(reduced)
            reachable = CHECK.reachable_css(root / "entry.css", ui_core_src, exports)
            resolved = next(p.lstrip('./').removeprefix('src/') for s, p in exports.items() if dropped.endswith(s))
            self.assertIn(resolved, baseline)
            self.assertNotIn(resolved, reachable)

    def test_commented_out_import_does_not_make_css_reachable(self) -> None:
        """Review comment 4934361672: a commented-out @import must not mark
        its file reachable (comments are stripped before extraction)."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            (root / "src/styles").mkdir(parents=True)
            (root / "src/styles/nested.css").write_text("body{margin:0}\n")
            entry = root / "src" / "entry.css"
            entry.write_text('/* @import "styles/nested.css"; */\n')
            self.assertNotIn("styles/nested.css", CHECK.reachable_css(entry, (root / "src").resolve(), {}))
            entry.write_text('@import "styles/nested.css";\n')
            self.assertIn("styles/nested.css", CHECK.reachable_css(entry, (root / "src").resolve(), {}))

    def test_parse_screen_ids_extracts_the_registry_tuple(self) -> None:
        text = Path(__file__).resolve().parents[1] / "packages/ui-core/src/console/registry.ts"
        self.assertEqual(CHECK.parse_screen_ids(text.read_text()), REGISTRY_IDS)


if __name__ == "__main__":
    unittest.main()
