import ast
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import live
from tests.registry_isolation import isolated_registry


ROOT = Path(__file__).resolve().parents[1]


@isolated_registry
class QuietServerTests(unittest.TestCase):
    def test_disconnect_errors_are_silent(self):
        QuietServer = getattr(live, "QuietServer", None)
        self.assertIsNotNone(QuietServer, "live must define QuietServer")
        server = QuietServer.__new__(QuietServer)
        for error in (ConnectionResetError(), BrokenPipeError(),
                      ConnectionAbortedError(), TimeoutError()):
            with self.subTest(error=type(error).__name__):
                stdout, stderr = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    try:
                        raise error
                    except Exception:
                        server.handle_error(object(), ("192.0.2.1", 5000))
                self.assertEqual(stdout.getvalue(), "")
                self.assertEqual(stderr.getvalue(), "")

    def test_other_errors_log_only_the_exception_type(self):
        QuietServer = getattr(live, "QuietServer", None)
        self.assertIsNotNone(QuietServer, "live must define QuietServer")
        server = QuietServer.__new__(QuietServer)
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                raise ValueError("x")
            except Exception:
                server.handle_error(object(), ("192.0.2.1", 5000))
        self.assertEqual(stdout.getvalue(), "request failed: ValueError\n")
        self.assertEqual(stderr.getvalue(), "")

    def test_main_constructs_quiet_server(self):
        tree = ast.parse((ROOT / "skill" / "scripts" / "live.py").read_text())
        main = next(node for node in tree.body
                    if isinstance(node, ast.FunctionDef) and node.name == "main")
        constructors = [node.func.id for node in ast.walk(main)
                        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)]
        self.assertIn("QuietServer", constructors)
        self.assertNotIn("ThreadingHTTPServer", constructors)


@isolated_registry
class LiveImportTests(unittest.TestCase):
    def test_import_is_silent_and_creates_no_access_key(self):
        code = (
            "import sys; from pathlib import Path; "
            "sys.path.insert(0, str(Path.cwd() / 'skill' / 'scripts')); import live"
        )
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run(
                [sys.executable, "-I", "-c", code],
                cwd=ROOT,
                env=dict(os.environ, TMPDIR=temp),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
            self.assertEqual(result.stderr, "")
            self.assertEqual(list(Path(temp).rglob(".live-key")), [])
