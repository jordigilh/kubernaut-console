#!/usr/bin/env python3
"""Build-artifact screen-style hook-contract check (issue #357).

Fails CI when a console screen's live mount hooks have no rules in the
*built* stylesheet -- the #353 failure class (screens shipping without
their CSS). A source-level test cannot catch it: the CSS can exist under
packages/ui-core yet be dropped by the standalone bundle (#355), so this
check runs against packages/standalone/dist after `pnpm build`.

The contract lives in docs/design/console/screen-style-hooks.json:

- `hooks`: screenId -> 1-3 live mount class names. Keys must equal the
  registry `screenIds` (packages/ui-core/src/console/registry.ts) plus
  "chat": adding a screen without a hook contract fails.
- `shared`: selector tokens every screen relies on (currently
  `.kn-console-screen`), held to the same rules as screen hooks.
- `pending`: token -> tracking issue number for tokens whose CSS has not
  landed yet (#353 / #354 / #356).
- `unbundled`: packages/ui-core/src/{console,styles}/*.css files that no
  @import chain from packages/standalone/src/index.css reaches, each with
  the tracking issue for bundling it (#355).

Pending semantics (the anti-regression rule):

1. Every hook must still be a live mount class: its name appears inside
   a className attribute value -- a string literal ("..."), template
   literal (`...`), or the same braced in an expression, filling the
   braces exactly -- as a
   complete whitespace-delimited class token (interpolation fragments
   attached to a hook, e.g. ``kn-x${suffix}``, are not mounts; the
   complete class is unknown) -- in
   packages/ui-core/src or packages/standalone/src source,
   EXCLUDING test/spec/spike/stories files (a hook kept alive only by a
   test or a story decorator is not
   a live mount). Source comments are stripped first -- including
   inside template ${...} interpolations -- so a
   commented-out attribute is not a mount. Braced non-literal or
   continuing classNames (clsx(...), ternaries, &&, concatenations)
   and single-quoted values are NOT recognized and fail
   loud as "not mounted" -- the fail-safe direction; a data-testid,
   aria-label or comment mention is not a mount. A pending screen whose hooks vanish from source
   FAILS -- pending suspends the CSS requirement, never the hook contract.
2. A token (screen or shared) is SHIPPED only when EVERY one of its hooks
   has >= 1 rule in the built bundle -- a rule is a selector token
   `.kn-<hook>` followed by `{ , : . [ #`, whitespace, or a
   combinator/functional-pseudo boundary (`> + ~ )`), so
   `.kn-overview>.child{}`, `.kn-overview#main{}` and `:is(.kn-overview){}`
   all count, while `.kn-overview` does not match `.kn-overview-explore`.
   @supports conditions are not rules: their preludes are stripped
   before counting, while rules inside the @supports block count.
   Per-hook accounting closes the
   hook-borrowing hole: appending an already-shipped hook (e.g. kn-chat)
   to a zero-CSS screen's list does not green-light it, because its own
   hook still has zero rules. CSS comments are stripped before scanning;
   string literals are assumed not to contain selector-shaped content
   (true of the minified production bundle).
3. A token with ANY zero-rule hook passes ONLY while it is listed in
   `pending` with an integer issue number (`type(x) is int`). Therefore
   `pending` can shrink only by actually landing CSS: deleting a pending
   entry while any hook still has zero rules fails, and once every hook
   has rules, dropping the pending entry graduates the token to the hard
   contract.
4. Every packages/ui-core/src/{console,styles}/*.css must be reachable
   via @import chains from the standalone entry (comments stripped
   before extracting imports), or be listed in `unbundled` with an
   integer tracking issue (`type(x) is int`, the same rule as
   `pending`). A file moving out of the allowlist
   without becoming reachable fails; a listed file that is actually
   reachable (stale entry) also fails. Reachability follows CSS @import
   chains only; CSS imported from JS (e.g. fixture-scope.tsx) is treated
   as unreachable -- the fail-safe direction (it can flag a bundled file,
   never let unstyled CSS slip through).
"""
from pathlib import Path
import json, re, sys

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / 'docs/design/console'
UI_CORE_SRC = ROOT / 'packages/ui-core/src'
STANDALONE_SRC = ROOT / 'packages/standalone/src'
DIST_ASSETS = ROOT / 'packages/standalone/dist/assets'
CHAT = 'chat'

IMPORT_RE = re.compile(r'@import\s+(?:url\(\s*)?["\']([^"\')]+)')
HOOK_RE = re.compile(r'^kn-[a-z0-9-]+$')

def parse_screen_ids(registry_text):
    """Extract the screenIds tuple from registry.ts textually.

    Robust against the `as const` suffix and quoting style: pull the
    bracketed array after the `screenIds =` assignment and take every
    double-quoted token inside it. Note: a commented-out id inside the
    block would be picked up; the pinning self-test
    (test_parse_screen_ids_extracts_the_registry_tuple) fails loudly if
    the real registry ever drifts from the expected set.
    """
    block = re.search(r'export const screenIds\s*=\s*\[(.*?)\]', registry_text, re.S)
    assert block, 'screenIds array not found in registry.ts'
    return re.findall(r'"([^"]+)"', block.group(1))

def selector_rules(css, hook):
    """Count rules whose selectors contain the hook as a whole token.

    The lookahead -- { , : . [ #, whitespace, or a combinator/functional-
    pseudo boundary (> + ~ )) -- prevents `.kn-overview` from matching
    `.kn-overview-explore` while still counting scoped, compound,
    combinator (`.kn-overview>.child{}`), id (`.kn-overview#main{}`) and
    functional-pseudo (`:is(.kn-overview){}`) selectors that genuinely
    target the hook. `:not(.kn-hook)` counts too: a mild false positive
    (a negation still proves the hook's selector shipped), accepted to
    keep the boundary charset simple. @supports conditions are stripped
    first (only @supports preludes -- the at-rule toolchain emits no
    other selector-bearing prelude), so `@supports selector(.kn-hook)`
    never counts, while rules inside the block do; string literals are
    assumed not to contain selector-shaped or "@supports" text (true of
    the minified production bundle).
    """
    css = re.sub(r'@supports\b[^{]*', '', css)
    return len(re.findall(r'\.' + re.escape(hook) + r'(?=[{,:.\[\s>+~)#])', css))

def strip_css_comments(css):
    """Remove /* ... */ blocks so commented-out selectors never count."""
    return re.sub(r'/\*.*?\*/', '', css, flags=re.S)

def live_sources():
    """className-bearing source files: every ui-core/standalone [jt]sx
    EXCEPT test/spec/spike/stories files -- a hook kept alive only by a
    test or a story decorator is not a live mount."""
    def is_live(p):
        name = p.name.lower()
        return not ('.test.' in name or '.spec.' in name or '.spike.' in name or '.stories.' in name)
    roots = [UI_CORE_SRC, STANDALONE_SRC]
    return {str(p): p.read_text() for root in roots
            for p in root.rglob('*.[jt]sx') if is_live(p)}

def strip_source_comments(text):
    """Strip comments with a single-pass scanner that distinguishes
    literals from comments, so a commented-out className never counts
    as a mount while string and template content stays verbatim: `//`
    inside "https://..." or after a closing quote (`"abc"// ...`) is
    classified by string state, not by neighbor characters. ${...}
    template interpolations are scanned recursively (with string-aware
    brace tracking), so comments inside them -- at any nesting depth --
    are stripped too. A single quote opens a string only when the
    previous character is not a word character, so `don't` in JSX text
    stays text. Block comments are replaced with a space so tokens
    never glue; line comments drop to the newline.

    Fail-loud assumptions (a swallowed mount reads as "not mounted",
    never a silent green): a regex literal containing // or /* is read
    as a comment; a lone unbalanced double quote in JSX text makes the
    scanner read code as a string up to the next quote, so comments in
    that span are not stripped (a commented-out attribute there still
    counts -- assumed absent); an apostrophe preceded by a non-word
    character in JSX text (e.g. 'tis) opens a string; an unterminated
    /*, template or interpolation swallows to end of file; JSX text
    containing // loses the rest of its line; a line comment glued to
    a closing */ (`1/* c *// <div ...>`) keeps one slash. HTML comments
    (<!-- ... -->) are not stripped -- invalid in TSX, assumed absent. An
    interpolation over-extends only on invalid/unusual input -- an
    unbalanced brace inside a regex literal, or a line comment
    consuming the closing brace -- assumed absent.
    """
    return ''.join(_scan(text, 0, False)[0])

def _scan(text, i, in_interp):
    """Scan text from i, stripping comments; shared by the top level
    and by ${...} template interpolations (recursively, so comments
    inside interpolations are stripped too). Returns (chars,
    next_index); in interpolation mode it stops at the unescaped }
    closing it."""
    out = []
    n = len(text)
    depth = 0
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ''
        if in_interp and c == '{':
            depth += 1
            out.append(c)
            i += 1
        elif in_interp and c == '}' and depth == 0:
            return out, i
        elif in_interp and c == '}':
            depth -= 1
            out.append(c)
            i += 1
        elif c == '/' and nxt == '/':
            j = text.find('\n', i)
            i = n if j == -1 else j
        elif c == '/' and nxt == '*':
            j = text.find('*/', i + 2)
            i = n if j == -1 else j + 2
            out.append(' ')
        elif c == '`':
            # Template literal. ${...} interpolations are scanned
            # recursively so their comments are stripped too.
            out.append(c)
            i += 1
            while i < n:
                ch = text[i]
                if ch == '\\':
                    out.append(text[i:i + 2])
                    i += 2
                    continue
                if ch == '`':
                    out.append(ch)
                    i += 1
                    break
                if ch == '$' and i + 1 < n and text[i + 1] == '{':
                    out.append('${')
                    i += 2
                    inner, i = _scan(text, i, True)
                    out.extend(inner)
                    if i < n and text[i] == '}':
                        out.append('}')
                        i += 1
                    continue
                out.append(ch)
                i += 1
        elif c == '"' or (c == "'" and not (out and (out[-1].isalnum() or out[-1] == '_'))):
            # Plain string: copy verbatim, skipping escapes.
            j = i + 1
            while j < n:
                if text[j] == '\\':
                    j += 2
                    continue
                if text[j] == c:
                    break
                j += 1
            out.append(text[i:j + 1])
            i = j + 1
        else:
            out.append(c)
            i += 1
    return out, i

CLASSNAME_ATTR_RE = re.compile(
    r'(?<![\w.-])className\s*=\s*(?:'
    r'(?P<val>"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)'
    r'|\{\s*(?P<bval>"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*\}'
    r')', re.S)

def mount_values(text):
    """Yield the className attribute values in text, unquoted: a plain
    string/template literal, or the same filling a braced expression
    exactly ({"..."}, `{...}`) -- anything continuing after the literal
    (&&, +, ternary, clsx) is rejected. Source comments are stripped
    first so a commented-out attribute never yields a value, including
    comments inside ${...} interpolations.
    """
    for m in CLASSNAME_ATTR_RE.finditer(strip_source_comments(text)):
        yield (m.group('val') or m.group('bval'))[1:-1]

def mounted(hook, sources):
    """True when the class name appears inside a className attribute value.

    Only string literals ("..."), template literals (`...`) and those same
    literals braced in an expression ({"..."}, `{...}`) count as mounts --
    a braced expression must be exactly one literal: `{"kn-x" && "kn-y"}`
    evaluates to kn-y, so kn-x does not count; concatenations, ternaries,
    clsx(...) and identifiers fail loud as "not mounted". Values count
    only as complete whitespace-delimited class tokens: a hook fragment
    attached to an interpolation (`kn-${suffix}`) is not a mount -- the
    complete class is unknown -- while `kn-x ${extra}` is. Single-quoted
    values, interpolation prefixes (`${prefix}kn-x`) and commented-out
    attributes fail loud too; a template truncates only at a nested
    backtick. data-testid, aria-label or comment mentions are not
    mounts, and a spread prop ({...{className: ...}}) is not
    recognized (fail loud). A string literal containing
    attribute-shaped text (e.g. 'className="kn-x"') would count;
    assumed absent from built-valid sources.
    """
    pattern = re.compile(r'(?<!\S)' + re.escape(hook) + r'(?!\S)')
    return any(pattern.search(value)
               for text in sources.values()
               for value in mount_values(text))

def exports_map(package_json):
    """Map `@kubernaut/ui-core/styles...` specifiers to src paths.

    An export counts when its key or its target is a CSS file, so the
    extensionless `./styles` alias (→ ./src/index.css) resolves too.
    Non-string export values (the "." entry maps to a dict) are skipped.
    """
    return {k.lstrip('./'): v.lstrip('./') for k, v in package_json['exports'].items()
            if isinstance(v, str) and (k.endswith('.css') or v.endswith('.css'))}

def reachable_css(entry, ui_core_src, exports):
    """CSS files under ui_core_src reached by @import chains from entry.

    Specifiers are either package subpath imports (`@kubernaut/ui-core/
    styles/...`, resolved through the exports map) or repo-relative
    paths; anything else (node_modules such as PatternFly) is ignored.
    Returns paths relative to ui_core_src, posix-style.
    """
    seen, queue = set(), [entry.resolve()]
    while queue:
        path = queue.pop()
        if path in seen: continue
        seen.add(path)
        for spec in IMPORT_RE.findall(strip_css_comments(path.read_text())):
            if spec.startswith('@kubernaut/ui-core/'):
                subpath = spec.removeprefix('@kubernaut/ui-core/')
                if subpath not in exports:
                    raise ValueError('no exports entry for @kubernaut/ui-core/' + subpath +
                                     ' -- check packages/ui-core/package.json exports')
                target = ui_core_src.parent / exports[subpath]
            elif not spec.startswith('/') and spec.endswith('.css'):
                target = (path.parent / spec).resolve()
            else:
                continue
            if target.is_file(): queue.append(target)
    return {str(p.relative_to(ui_core_src)) for p in seen if p.is_file() and ui_core_src in p.parents}

def evaluate(manifest, screen_ids, css, sources, ui_core_css, reachable):
    """Return a list of violation strings for the parsed inputs."""
    errors = []
    hooks, shared = manifest['hooks'], manifest.get('shared', [])
    pending, unbundled = manifest['pending'], manifest['unbundled']
    tokens = {**hooks, **{t: [t] for t in shared}}

    expected = set(screen_ids) | {CHAT}
    if set(hooks) != expected:
        errors.append('hooks keys must equal registry screenIds plus "chat"; missing: %s; unexpected: %s' % (
            sorted(expected - set(hooks)), sorted(set(hooks) - expected)))
    if 'kn-console-screen' not in shared:
        errors.append('shared must list the kn-console-screen token -- unlike registry screenIds it has no independent presence check, so dropping it would silently retire the shell contract')
    if not set(pending) <= set(tokens):
        errors.append('pending names unknown tokens: %s' % sorted(set(pending) - set(tokens)))
    if not set(unbundled) <= ui_core_css:
        errors.append('unbundled lists files that do not exist under ui-core src: %s' % sorted(set(unbundled) - ui_core_css))
    if set(unbundled) & reachable:
        errors.append('unbundled entries are actually bundled (remove them): %s' % sorted(set(unbundled) & reachable))
    for name, issue in unbundled.items():
        if type(issue) is not int:
            errors.append('unbundled entry %s must be a tracking issue number, got %r' % (name, issue))

    for token, token_hooks in tokens.items():
        if not 1 <= len(token_hooks) <= 3 or any(not HOOK_RE.match(h) for h in token_hooks):
            errors.append('%s: expected 1-3 kn-* mount hooks, got %r' % (token, token_hooks)); continue
        for hook in token_hooks:
            if not mounted(hook, sources):
                errors.append('%s: mount hook .%s is not mounted in ui-core/standalone source' % (token, hook))
        # Per-hook accounting: appending an already-shipped hook must not
        # green-light a zero-CSS screen (the hook-borrowing hole).
        zero_rule_hooks = [h for h in token_hooks if selector_rules(css, h) == 0]
        if zero_rule_hooks and token not in pending:
            errors.append('%s: no rules for %s in the built bundle and no pending issue -- add the CSS or a pending entry' % (token, zero_rule_hooks))
        # The int check runs for shipped tokens too: a typo'd pending
        # value must not sit in the manifest unvalidated.
        if token in pending and type(pending[token]) is not int:
            errors.append('%s: pending entry must be a tracking issue number' % token)

    unreachable = ui_core_css - reachable - set(unbundled)
    if unreachable:
        errors.append('ui-core CSS not reachable from the standalone entry and not unbundled (see #355): %s' % sorted(unreachable))
    return errors

def check():
    manifest = json.loads((DOC / 'screen-style-hooks.json').read_text())
    screen_ids = parse_screen_ids((UI_CORE_SRC / 'console/registry.ts').read_text())
    bundles = sorted(DIST_ASSETS.glob('index-*.css'))
    if len(bundles) != 1:
        print('ERROR: expected exactly one packages/standalone/dist/assets/index-*.css, found %d -- run pnpm build' % len(bundles), file=sys.stderr)
        sys.exit(1)
    sources = live_sources()
    ui_core_src = UI_CORE_SRC.resolve()
    ui_core_css = {str(p.relative_to(ui_core_src)) for p in ui_core_src.glob('console/*.css')} | {str(p.relative_to(ui_core_src)) for p in ui_core_src.glob('styles/*.css')}
    exports = exports_map(json.loads((UI_CORE_SRC.parent / 'package.json').read_text()))
    reachable = reachable_css(STANDALONE_SRC / 'index.css', ui_core_src, exports)
    css = strip_css_comments(bundles[0].read_text())
    errors = evaluate(manifest, screen_ids, css, sources, ui_core_css, reachable)
    if errors:
        for e in errors: print('ERROR: ' + e, file=sys.stderr)
        sys.exit(1)
    tokens = {**manifest['hooks'], **{t: [t] for t in manifest.get('shared', [])}}
    green = [t for t, hs in tokens.items() if all(selector_rules(css, h) > 0 for h in hs)]
    # A pending token can have rules (partial CSS, e.g. investigations.list's
    # shared phase chips); counting it as "shipped" would overstate the hard
    # contract, so the summary separates the two.
    pending_green = [t for t in green if t in manifest['pending']]
    print(json.dumps({'passed': True, 'hookTokens': len(tokens), 'shipped': len(green) - len(pending_green),
                      'pendingWithShippedCss': len(pending_green), 'pending': len(manifest['pending']),
                      'unbundled': len(manifest['unbundled']), 'bundle': bundles[0].name}, indent=2))

if __name__ == '__main__':
    check()
