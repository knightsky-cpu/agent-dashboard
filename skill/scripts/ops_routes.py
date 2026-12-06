"""Routes for the P4 ops page (docs/p4-design.md §2-§3, docs/p4-routes.md). live.py calls respond() after its checks."""
import re
import secrets
import threading
from pathlib import Path

ASSETS = Path(__file__).resolve().parent.parent / "assets" / "ops"
TEMPLATE = ASSETS.parent / "template.html"
HTML = "text/html; charset=utf-8"
JS = "text/javascript; charset=utf-8"
STATUS_PATH = "/ops/assets/js/status.js"
BEGIN = b"// @pure:status begin"
END = b"// @pure:status end"
# Matched against the raw request path: no decoding, so "%2e%2e", "//" and ".." can never match.
FILES = (
    (re.compile(r"/ops/assets/([a-z0-9-]{1,40}\.css)"), "", "text/css; charset=utf-8"),
    (re.compile(r"/ops/assets/js/([a-z0-9-]{1,40}\.js)"), "js", JS),
)
PLACEHOLDER = b'data-view="__VIEW__"'
AREAS = ("machines", "pipeline", "graph", "terminal", "accounts")
PAGES = dict([("/ops", "ops")] + [("/view/" + a, a) for a in AREAS])
# The opening tag of every <script ...> element; group 1 is its attributes.
SCRIPT_TAG = re.compile(rb"<script\b([^>]*)>", re.I)
BOOT_ATTR = re.compile(rb"(?:^|\s)data-boot(?=[\s=/]|$)", re.I)
NONCE_ATTR = re.compile(rb"(?:^|\s)nonce(?=[\s=/]|$)", re.I)
BASE_HEADERS = [("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"),
                ("Referrer-Policy", "no-referrer")]
# The boot script carries the per-response nonce; 'strict-dynamic' extends trust to the import map and
# main module it inserts (it also copies the nonce onto both, for browsers that check it there).
PAGE_CSP = ("default-src 'self'; script-src {script}; style-src 'self'; img-src 'self' data:; "
            "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
ASSET_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
_HANDOFF = threading.local()


def _read(path):
    try:
        return path.read_bytes()
    except OSError:
        return None


def _page_headers(nonce):
    script = "'nonce-%s' 'strict-dynamic'" % nonce if nonce else "'none'"
    return BASE_HEADERS + [("Content-Security-Policy", PAGE_CSP.format(script=script))]


def _with_nonce(page):
    """Put a fresh nonce on the one <script data-boot> tag. Returns (page, nonce); nonce is None (and the
    page unchanged) unless there is exactly one boot tag and it has no nonce of its own."""
    boots = [m for m in SCRIPT_TAG.finditer(page) if BOOT_ATTR.search(m.group(1))]
    if len(boots) != 1 or NONCE_ATTR.search(boots[0].group(1)):
        return page, None
    nonce = secrets.token_urlsafe(16)  # 128 bits, base64url without padding: 22 characters
    at = boots[0].start() + len(b"<script")
    return page[:at] + b' nonce="' + nonce.encode("ascii") + b'"' + page[at:], nonce


def _page(view):
    page = _read(ASSETS / "index.html")
    if page is None or page.count(PLACEHOLDER) != 1:
        return None
    page, nonce = _with_nonce(page.replace(PLACEHOLDER, b'data-view="' + view.encode() + b'"'))
    return page, HTML, _page_headers(nonce)


def _file(folder, name):
    root = ASSETS.resolve()
    target = (ASSETS / folder / name).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        return None
    return _read(target)


def _status():
    """status.js is built from the classic template so the status logic stays single-source."""
    text = _read(TEMPLATE)
    if text is None or text.count(BEGIN) != 1 or text.count(END) != 1:
        return None
    start, finish = text.index(BEGIN) + len(BEGIN), text.index(END)
    if finish < start:
        return None
    body = (b"const LIVE = true;\n" + text[start:finish]
            + b"\nexport { liveStatus, liveBasis, badgeParts, actLabel };\n")
    return body, JS


def _asset(path):
    if path == STATUS_PATH:
        return _status()
    for pattern, folder, kind in FILES:
        m = pattern.fullmatch(path)
        if m:
            body = _file(folder, m.group(1))
            return None if body is None else (body, kind)
    return None


def respond(path):
    """(body: bytes, content_type: str, headers: list of (name, value)) for an ops route, else None (404).
    Pages read index.html once and carry a fresh nonce in both the boot script and the CSP."""
    if path in PAGES:
        return _page(PAGES[path])
    hit = _asset(path)
    return None if hit is None else hit + (BASE_HEADERS + [("Content-Security-Policy", ASSET_CSP)],)


def route(path):
    """Deprecated (tests/tools/ops_dev_server.py only): respond() without headers. The page's headers are
    handed to the next headers() call on the same thread, so the two still share one nonce."""
    hit = respond(path)
    _HANDOFF.headers = hit[2] if hit is not None and path in PAGES else None
    return None if hit is None else hit[:2]


def headers(path):
    """Deprecated: the headers for the response route(path) just built on this thread. Each page nonce is
    handed out once; without one, no script may run."""
    if path not in PAGES:
        return BASE_HEADERS + [("Content-Security-Policy", ASSET_CSP)]
    got, _HANDOFF.headers = getattr(_HANDOFF, "headers", None), None
    return got or _page_headers(None)
