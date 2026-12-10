import importlib.util
import io
import json
import shutil
import re
import subprocess
import textwrap
import sys
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest import mock
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import ops_routes


class PageRouteTests(unittest.TestCase):
    def test_ops_serves_index_with_view_ops(self):
        body, kind, _ = ops_routes.respond("/ops")
        self.assertEqual(kind, "text/html; charset=utf-8")
        self.assertIn(b'data-view="ops"', body)
        self.assertNotIn(b"__VIEW__", body)

    def test_each_area_view_serves_index_with_its_name(self):
        for area in ("machines", "pipeline", "graph", "terminal", "accounts", "runlog", "network"):
            with self.subTest(area=area):
                body, kind, _ = ops_routes.respond("/view/" + area)
                self.assertEqual(kind, "text/html; charset=utf-8")
                self.assertEqual(body.count(('data-view="%s"' % area).encode()), 1)
                self.assertNotIn(b"__VIEW__", body)

    def test_page_paths_match_exactly(self):
        for path in ("/", "/index.html", "/ops/", "//ops", "/OPS", "/ops/index.html", "/view",
                     "/view/", "/view/graph/", "/view//graph", "/view/Graph", "/view/other",
                     "/view/ops", "/view/graph/x", "/view/%67raph", "/view/graph\n", "/ops\n"):
            with self.subTest(path=path):
                self.assertIsNone(ops_routes.respond(path))


class FakeAssets:
    """A temporary assets/ops tree; patches ops_routes.ASSETS while active."""

    def __enter__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.assets = self.root / "assets" / "ops"
        (self.assets / "js").mkdir(parents=True)
        self.patch = mock.patch.object(ops_routes, "ASSETS", self.assets)
        self.patch.start()
        return self

    def write(self, rel, text):
        target = self.assets / rel
        target.write_text(text, encoding="utf-8")
        return target

    def __exit__(self, *exc):
        self.patch.stop()
        self.tmp.cleanup()


class PagePlaceholderTests(unittest.TestCase):
    def test_placeholder_must_occur_exactly_once(self):
        for text in ("<body></body>", '<body data-view="__VIEW__"><i data-view="__VIEW__"></i></body>'):
            with self.subTest(text=text), FakeAssets() as fake:
                fake.write("index.html", text)
                self.assertIsNone(ops_routes.respond("/ops"))
                self.assertIsNone(ops_routes.respond("/view/graph"))

    def test_missing_index_is_none(self):
        with FakeAssets():
            self.assertIsNone(ops_routes.respond("/ops"))

    def test_index_is_read_at_request_time(self):
        with FakeAssets() as fake:
            fake.write("index.html", '<b data-view="__VIEW__">one</b>')
            self.assertIn(b"one", ops_routes.respond("/ops")[0])
            fake.write("index.html", '<b data-view="__VIEW__">two</b>')
            self.assertEqual(ops_routes.respond("/view/machines")[0], b'<b data-view="machines">two</b>')


class AssetRouteTests(unittest.TestCase):
    def test_css_and_js_files_are_served(self):
        with FakeAssets() as fake:
            fake.write("ops.css", "a{}")
            fake.write("js/main.js", "export {};")
            self.assertEqual(ops_routes.respond("/ops/assets/ops.css")[:2], (b"a{}", "text/css; charset=utf-8"))
            self.assertEqual(ops_routes.respond("/ops/assets/js/main.js")[:2],
                             (b"export {};", "text/javascript; charset=utf-8"))

    def test_repo_module_is_served_byte_for_byte(self):
        # Any real module will do; the names belong to other lanes and may change.
        names = sorted(p for p in (ROOT / "skill" / "assets" / "ops" / "js").glob("*.js")
                       if re.fullmatch(r"[a-z0-9-]{1,40}\.js", p.name) and p.name != "status.js")
        if not names:
            self.skipTest("no module in skill/assets/ops/js yet")
        self.assertEqual(ops_routes.respond("/ops/assets/js/" + names[0].name)[0], names[0].read_bytes())

    def test_names_follow_the_strict_pattern(self):
        with FakeAssets() as fake:
            ok = "a" * 40
            fake.write(ok + ".css", "x")
            fake.write("a" * 41 + ".css", "x")
            for name in ("A", "a_b", "a.b", "a b", "\u00e9", "a\n"):
                try:
                    fake.write(name + ".css", "x")
                except OSError:
                    pass
            self.assertIsNotNone(ops_routes.respond("/ops/assets/%s.css" % ok))
            for name in ("", "a" * 41, "A", "a_b", "a.b", "a b", "a%20b", "\u00e9", "a\n"):
                with self.subTest(name=name):
                    self.assertIsNone(ops_routes.respond("/ops/assets/%s.css" % name))

    def test_extension_must_match_folder(self):
        with FakeAssets() as fake:
            fake.write("main.js", "x")
            fake.write("js/ops.css", "x")
            fake.write("notes.txt", "x")
            for path in ("/ops/assets/main.js", "/ops/assets/js/ops.css", "/ops/assets/notes.txt",
                         "/ops/assets/index.html", "/ops/assets/js/", "/ops/assets/"):
                with self.subTest(path=path):
                    self.assertIsNone(ops_routes.respond(path))

    def test_missing_file_or_directory_is_none(self):
        with FakeAssets() as fake:
            (fake.assets / "dir.css").mkdir()
            self.assertIsNone(ops_routes.respond("/ops/assets/nope.css"))
            self.assertIsNone(ops_routes.respond("/ops/assets/dir.css"))
            self.assertIsNone(ops_routes.respond("/ops/assets/js/nope.js"))

    def test_traversal_and_odd_slashes_are_none(self):
        with FakeAssets() as fake:
            fake.write("ops.css", "x")
            fake.write("js/main.js", "x")
            (fake.root / "assets" / "secret.css").write_text("s")
            for path in ("/ops/assets/../secret.css", "/ops/assets/js/../ops.css", "/ops/assets/..css",
                         "/ops/assets/%2e%2e/secret.css", "/ops/assets/%2E%2E/secret.css",
                         "/ops/assets/js/%2e%2e%2fmain.js", "/ops/assets//ops.css", "//ops/assets/ops.css",
                         "/ops//assets/ops.css", "/ops/assets/js//main.js", "/ops/assets/./ops.css",
                         "/ops/assets\\ops.css", "/ops/assets/ops.css/", "/ops/assets/ops.css\n"):
                with self.subTest(path=path):
                    self.assertIsNone(ops_routes.respond(path))

    def test_symlink_pointing_outside_is_none(self):
        with FakeAssets() as fake:
            outside = fake.root / "outside.css"
            outside.write_text("secret")
            (fake.assets / "leak.css").symlink_to(outside)
            (fake.assets / "js" / "leak.js").symlink_to(outside)
            self.assertIsNone(ops_routes.respond("/ops/assets/leak.css"))
            self.assertIsNone(ops_routes.respond("/ops/assets/js/leak.js"))

    def test_symlink_inside_assets_is_served(self):
        with FakeAssets() as fake:
            fake.write("theme.css", "t")
            (fake.assets / "alias.css").symlink_to(fake.assets / "theme.css")
            self.assertEqual(ops_routes.respond("/ops/assets/alias.css")[0], b"t")


BEGIN = "// @pure:status begin"
END = "// @pure:status end"
TEMPLATE = ROOT / "skill" / "assets" / "template.html"


class StatusModuleTests(unittest.TestCase):
    def test_status_module_wraps_the_template_block_byte_for_byte(self):
        text = TEMPLATE.read_text(encoding="utf-8")
        block = text[text.index(BEGIN) + len(BEGIN):text.index(END)]
        body, kind, _ = ops_routes.respond("/ops/assets/js/status.js")
        self.assertEqual(kind, "text/javascript; charset=utf-8")
        want = "const LIVE = true;\n" + block + "\nexport { liveStatus, liveBasis, badgeParts, actLabel };\n"
        self.assertEqual(body, want.encode("utf-8"))

    def test_bad_markers_give_none(self):
        good = "x\n" + BEGIN + "\nconst a = 1;\n" + END + "\ny"
        cases = {
            "missing begin": good.replace(BEGIN, ""),
            "missing end": good.replace(END, ""),
            "two begins": good + BEGIN,
            "two ends": good + END,
            "end first": "x " + END + " " + BEGIN + " y",
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "template.html"
            with mock.patch.object(ops_routes, "TEMPLATE", path):
                self.assertIsNone(ops_routes.respond("/ops/assets/js/status.js"), "missing template")
                path.write_text(good, encoding="utf-8")
                self.assertIn(b"const a = 1;", ops_routes.respond("/ops/assets/js/status.js")[0])
                for name, text in cases.items():
                    with self.subTest(name=name):
                        path.write_text(text, encoding="utf-8")
                        self.assertIsNone(ops_routes.respond("/ops/assets/js/status.js"))

    def test_generated_module_wins_over_a_file_on_disk(self):
        with FakeAssets() as fake:
            fake.write("js/status.js", "stale")
            self.assertTrue(ops_routes.respond("/ops/assets/js/status.js")[0].startswith(b"const LIVE = true;\n"))

    @unittest.skipUnless(shutil.which("node"), "node not installed")
    def test_generated_module_imports_in_node(self):
        body = ops_routes.respond("/ops/assets/js/status.js")[0].decode("utf-8")
        script = ("const m = await import('data:text/javascript,' + encodeURIComponent(process.argv[1]));"
                  "console.log(Object.keys(m).sort().join(','));"
                  "console.log(m.liveStatus({kind: 'codex', status: 'busy'}, [], true));")
        out = subprocess.run(["node", "--input-type=module", "-e", script, body],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout.split(), ["actLabel,badgeParts,liveBasis,liveStatus", "idle"])


class BootFinder(HTMLParser):
    """Collects <script data-boot> elements: (attrs, raw text, inside <head>)."""

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.boots, self.current, self.in_head = [], None, False

    def handle_starttag(self, tag, attrs):
        if tag == "head":
            self.in_head = True
        if tag == "script" and "data-boot" in dict(attrs):
            self.current = (dict(attrs), [], self.in_head)

    def handle_endtag(self, tag):
        if tag == "head":
            self.in_head = False
        if tag == "script" and self.current:
            attrs, parts, head = self.current
            self.boots.append((attrs, "".join(parts), head))
            self.current = None

    def handle_data(self, data):
        if self.current:
            self.current[1].append(data)


def boot_scripts(html):
    finder = BootFinder()
    finder.feed(html)
    return finder.boots


INDEX = ROOT / "skill" / "assets" / "ops" / "index.html"
OPS = ROOT / "skill" / "assets" / "ops"

# Runs the boot script against a minimal fake DOM and prints what it appended to <head>.
# Each node's onerror (if any) is then called once, and the node records whether it removed itself.
FAKE_DOM = r"""
const [code, attrs, search, nonce] = JSON.parse(process.argv[1]);
const dataset = {};
for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-'))
  dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v ?? '';
const added = [];
const el = tag => { const n = {tag, removed: false, setAttribute(k, v) { this[k] = String(v); },
  remove() { n.removed = true; }}; return n; };
const document = {currentScript: {dataset, nonce}, createElement: el,
  head: {append: (...n) => added.push(...n), appendChild: n => added.push(n)}};
new Function('document', 'location', code)(document, {search});
for (const n of added) if (typeof n.onerror === 'function') { n.hasOnerror = true; n.onerror(); }
console.log(JSON.stringify(added));
"""


def words(text):
    return (text or "").split()


@unittest.skipUnless(shutil.which("node"), "node not installed")
class BootScriptTests(unittest.TestCase):
    def run_boot(self, search, nonce="n0nce-_A1"):
        (attrs, code, _), = boot_scripts(INDEX.read_text(encoding="utf-8"))
        out = subprocess.run(["node", "-e", FAKE_DOM, json.dumps([code, attrs, search, nonce])],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def test_index_has_one_boot_script_in_head(self):
        boots = boot_scripts(INDEX.read_text(encoding="utf-8"))
        self.assertEqual(len(boots), 1)
        self.assertTrue(boots[0][2], "boot script must be in <head>")

    def test_key_goes_into_import_map_styles_and_main(self):
        added = self.run_boot("?x=1&k=a%2Bb%20c")
        q = "?k=a%2Bb%20c"
        kinds = [(n["tag"], n.get("type") or n.get("rel")) for n in added]
        self.assertEqual(kinds[0], ("script", "importmap"))
        self.assertEqual(kinds[-1], ("script", "module"))
        imports = json.loads(added[0]["textContent"])["imports"]
        for name in ("main", "store", "status", "fmt", "accounts-panel", "accounts-model"):
            url = "/ops/assets/js/%s.js" % name
            self.assertEqual(imports[url], url + q)
        self.assertEqual(added[-1]["src"], "/ops/assets/js/main.js" + q)
        (attrs, _, _), = boot_scripts(INDEX.read_text(encoding="utf-8"))
        sheets = [n["href"] for n in added if n["tag"] == "link"]
        self.assertEqual(sheets, ["/ops/assets/%s.css%s" % (n, q) for n in words(attrs["data-css"])])
        self.assertTrue(all(n.get("rel") == "stylesheet" for n in added if n["tag"] == "link"))

    def test_no_key_means_no_k_anywhere(self):
        for search in ("", "?x=1", "?k="):
            with self.subTest(search=search):
                added = self.run_boot(search)
                self.assertNotIn("k=", json.dumps(added))
                self.assertEqual(added[-1]["src"], "/ops/assets/js/main.js")
                imports = json.loads(added[0]["textContent"])["imports"]
                self.assertEqual(imports["/ops/assets/js/status.js"], "/ops/assets/js/status.js")

    def test_nonce_is_copied_onto_the_import_map_and_main_script(self):
        added = self.run_boot("?k=x", nonce="Zm9v-YmFy_")
        scripts = [n for n in added if n["tag"] == "script"]
        self.assertEqual(len(scripts), 2)
        for n in scripts:
            self.assertEqual(n.get("nonce"), "Zm9v-YmFy_")
        self.assertFalse(any("nonce" in n for n in added if n["tag"] == "link"))

    def test_a_missing_sheet_removes_its_link_quietly(self):
        links = [n for n in self.run_boot("?k=x") if n["tag"] == "link"]
        self.assertTrue(links)
        for n in links:
            self.assertTrue(n.get("hasOnerror"), n["href"])
            self.assertTrue(n["removed"], n["href"])


class BootListTests(unittest.TestCase):
    """R5: anything the page loads must be in the boot lists, or it loads without ?k= and gets 404."""

    def attrs(self):
        (attrs, _, _), = boot_scripts(INDEX.read_text(encoding="utf-8"))
        return attrs

    def test_every_module_is_in_data_modules(self):
        listed = set(words(self.attrs().get("data-modules")))
        on_disk = {p.stem for p in (OPS / "js").glob("*.js")}
        want = on_disk | {"status", "accounts-model", "accounts-panel"}
        self.assertEqual(sorted(want - listed), [])

    def test_every_sheet_is_in_data_css(self):
        listed = set(words(self.attrs().get("data-css")))
        on_disk = {p.stem for p in OPS.glob("*.css")}
        self.assertEqual(sorted((on_disk | {"accounts"}) - listed), [])

    def test_lists_hold_only_valid_names(self):
        for attr in ("data-modules", "data-css"):
            names = words(self.attrs().get(attr))
            with self.subTest(attr=attr):
                self.assertEqual(len(names), len(set(names)), "no duplicates")
                for n in names:
                    self.assertRegex(n, r"\A[a-z0-9-]{1,40}\Z")


NONCE = re.compile(r"'nonce-([A-Za-z0-9_-]{22})'")


def page_csp(nonce):
    src = "script-src 'nonce-%s' 'strict-dynamic'" % nonce if nonce else "script-src 'none'"
    return ("default-src 'self'; " + src + "; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


ASSET_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
BASE = [("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")]


def boot_nonce(body):
    (attrs, _, _), = boot_scripts(body.decode("utf-8"))
    return attrs.get("nonce")


class RespondTests(unittest.TestCase):
    def test_page_gets_a_nonce_shared_by_the_boot_script_and_the_csp(self):
        for path in ("/ops", "/view/accounts", "/view/terminal"):
            with self.subTest(path=path):
                body, kind, headers = ops_routes.respond(path)
                self.assertEqual(kind, "text/html; charset=utf-8")
                nonce = boot_nonce(body)
                self.assertRegex(nonce, r"\A[A-Za-z0-9_-]{22}\Z")  # 128 bits, base64url, no padding
                self.assertEqual(headers, BASE + [("Content-Security-Policy", page_csp(nonce))])

    def test_nonce_is_fresh_per_response(self):
        seen = {boot_nonce(ops_routes.respond("/ops")[0]) for _ in range(20)}
        self.assertEqual(len(seen), 20)

    def test_page_body_differs_from_index_only_by_view_and_nonce(self):
        body, _, _ = ops_routes.respond("/view/graph")
        nonce = boot_nonce(body)
        want = INDEX.read_bytes().replace(b'data-view="__VIEW__"', b'data-view="graph"')
        want = want.replace(b"<script data-boot", b'<script nonce="%s" data-boot' % nonce.encode(), 1)
        self.assertEqual(body, want)

    def test_no_unsafe_inline_or_hash_or_self_in_script_src(self):
        csp = dict(ops_routes.respond("/ops")[2])["Content-Security-Policy"]
        self.assertNotIn("unsafe", csp)
        self.assertNotIn("sha256", csp)
        script_src = [d for d in csp.split("; ") if d.startswith("script-src ")][0]
        self.assertNotIn("'self'", script_src)

    def test_assets_get_base_headers_and_a_locked_down_csp(self):
        for path in ("/ops/assets/js/status.js", "/ops/assets/js/main.js", "/ops/assets/theme.css"):
            with self.subTest(path=path):
                hit = ops_routes.respond(path)
                self.assertIsNotNone(hit)
                self.assertEqual(hit[2], BASE + [("Content-Security-Policy", ASSET_CSP)])

    def test_unknown_paths_are_none(self):
        for path in ("/", "/ops/", "/view/other", "/ops/assets/../x.css", "/accounts.json", "/rollups"):
            with self.subTest(path=path):
                self.assertIsNone(ops_routes.respond(path))

    def test_index_is_read_once_per_page_response(self):
        with FakeAssets() as fake:
            fake.write("index.html", '<head><script data-boot>x()</script></head><body data-view="__VIEW__">')
            real = ops_routes._read
            calls = []
            with mock.patch.object(ops_routes, "_read", side_effect=lambda p: calls.append(p) or real(p)):
                body, _, headers = ops_routes.respond("/ops")
            self.assertEqual([p.name for p in calls], ["index.html"])
            self.assertIn(boot_nonce(body), dict(headers)["Content-Security-Policy"])

    def test_without_exactly_one_plain_boot_script_no_script_runs(self):
        pages = ("<body data-view=\"__VIEW__\"><script>x()</script>",
                 '<script data-boot>a()</script><script data-boot>b()</script><b data-view="__VIEW__">',
                 '<script data-booted>x()</script><b data-view="__VIEW__">',
                 '<script data-boot nonce="fixed">x()</script><b data-view="__VIEW__">')
        for text in pages:
            with self.subTest(text=text), FakeAssets() as fake:
                fake.write("index.html", text)
                body, _, headers = ops_routes.respond("/ops")
                self.assertEqual(dict(headers)["Content-Security-Policy"], page_csp(None))
                self.assertNotIn(b"nonce=\"", body.replace(b'nonce="fixed"', b""))

    def test_boot_tag_variants_get_the_nonce(self):
        for tag in ("<script data-boot>", "<SCRIPT data-css='a' data-boot>", "<script\ndata-boot\n>"):
            with self.subTest(tag=tag), FakeAssets() as fake:
                fake.write("index.html", '<head>%sx()</script></head><b data-view="__VIEW__">' % tag)
                body, _, headers = ops_routes.respond("/ops")
                nonce = boot_nonce(body)
                self.assertIsNotNone(nonce)
                self.assertEqual(dict(headers)["Content-Security-Policy"], page_csp(nonce))


class FakeHandler:
    def __init__(self):
        self.status, self.sent, self.body, self.ended, self.fell_through = None, [], b"", False, False

    def send_response(self, code):
        self.status = code

    def send_header(self, name, value):
        self.sent.append((name, value))

    def end_headers(self):
        self.ended = True


class WiringDocTests(unittest.TestCase):
    def wired(self):
        doc = (ROOT / "docs" / "p4-routes.md").read_text(encoding="utf-8")
        blocks = re.findall(r"```python\n(.*?)```", doc, re.S)
        snippet = blocks[0]
        self.assertEqual(len(snippet.splitlines()), 6, "the wiring snippet is six lines")
        self.assertIn("ops_routes.respond(path)", snippet)
        self.assertNotIn("ops_routes.route(", snippet)
        src = ("def do_GET(self, path):\n" + textwrap.indent(textwrap.dedent(snippet), "    ")
               + "    self.fell_through = True\n")
        scope = {"ops_routes": ops_routes}
        exec(compile(src, "p4-routes.md", "exec"), scope)
        return scope["do_GET"]

    def test_snippet_serves_with_the_responses_own_headers(self):
        do_get = self.wired()
        handler = FakeHandler()
        written = []
        handler.wfile = type("W", (), {"write": staticmethod(written.append)})()
        do_get(handler, "/view/graph")
        self.assertEqual(handler.status, 200)
        self.assertTrue(handler.ended)
        self.assertFalse(handler.fell_through)
        (body,) = written
        self.assertEqual(handler.sent, [("Content-Type", "text/html; charset=utf-8"),
                                        ("Content-Length", str(len(body)))]
                         + BASE + [("Content-Security-Policy", page_csp(boot_nonce(body)))])

    def test_snippet_falls_through_for_other_paths(self):
        do_get = self.wired()
        for path in ("/", "/live.json", "/ops/assets/../x.css"):
            with self.subTest(path=path):
                handler = FakeHandler()
                do_get(handler, path)
                self.assertTrue(handler.fell_through)
                self.assertIsNone(handler.status)

    def test_doc_drops_the_csp2_fallback_and_names_the_owner_exception(self):
        doc = (ROOT / "docs" / "p4-routes.md").read_text(encoding="utf-8")
        self.assertNotIn("fallback for browsers without CSP3", doc)
        self.assertIn("## Owner exception (granted in AGENTS.md §7)", doc)
        for needle in ("GET /rollups?host=", "WebKit", "lab-ops-ios", "fmt.withKey", "body = kind = None"):
            self.assertIn(needle, doc)


@isolated_registry
class DevServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("lp1_ops_dev_server", ROOT / "tests" / "tools" / "ops_dev_server.py")
        cls.dev = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.dev)

    def request(self, path, host="alpha", key="t"):
        handler = self.dev.Handler.__new__(self.dev.Handler)
        handler.path = path
        handler.headers = {"Host": host}
        handler.wfile = io.BytesIO()
        handler.sent = []
        handler.send_response = lambda code: setattr(handler, "status", code)
        handler.send_error = lambda code, *args: setattr(handler, "status", code)
        handler.send_header = lambda name, value: handler.sent.append((name, value))
        handler.end_headers = lambda: None
        with mock.patch.dict(self.dev.CFG, hosts={"alpha"}, key=key):
            handler.do_GET()
        return handler

    def test_disabled_accounts_body_and_headers_run_no_commands(self):
        import accounts_feed
        with mock.patch.object(accounts_feed, "subprocess_runner", side_effect=AssertionError("no account command")) as runner:
            for path in ("/accounts.json?k=t", "/accounts.json?k=t&refresh=1"):
                with self.subTest(path=path):
                    h = self.request(path)
                    self.assertEqual(h.status, 200)
                    self.assertEqual(json.loads(h.wfile.getvalue()), {"enabled": False, "providers": []})
                    self.assertEqual(dict(h.sent)["Cache-Control"], "no-store")
                    self.assertEqual(dict(h.sent)["Referrer-Policy"], "no-referrer")
                    self.assertEqual(dict(h.sent)["X-Content-Type-Options"], "nosniff")
                    self.assertEqual(int(dict(h.sent)["Content-Length"]), len(h.wfile.getvalue()))
            runner.assert_not_called()

    def test_accounts_keeps_host_and_key_checks(self):
        for path, host in (("/accounts.json", "alpha"), ("/accounts.json?k=wrong", "alpha"),
                           ("/accounts.json?k=t", "bravo")):
            with self.subTest(path=path, host=host):
                self.assertEqual(self.request(path, host).status, 404)

    def test_respond_headers_stay_paired_with_each_page_body(self):
        for path in ("/ops", "/view/accounts", "/view/terminal"):
            with self.subTest(path=path):
                with mock.patch.object(ops_routes, "respond", wraps=ops_routes.respond) as respond:
                    h = self.request(path + "?k=t")
                respond.assert_called_once_with(path)
                self.assertEqual(h.status, 200)
                self.assertEqual(dict(h.sent)["Content-Security-Policy"], page_csp(boot_nonce(h.wfile.getvalue())))
        self.assertEqual(self.request("/view/other?k=t").status, 404)


if __name__ == "__main__":
    unittest.main()
