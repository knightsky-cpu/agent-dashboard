"""Coverage guard for the lane's Python 3.9 source contract."""
import ast
import io
from pathlib import Path
import tokenize
import unittest


ROOT = Path(__file__).resolve().parents[1]


def violations(source):
    tree = ast.parse(source)
    problems = []
    for node in ast.walk(tree):
        if type(node).__name__ == "Match":
            problems.append("match")
        annotations = []
        if isinstance(node, ast.arg) and node.annotation is not None:
            annotations.append(node.annotation)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.returns:
            annotations.append(node.returns)
        if isinstance(node, ast.AnnAssign):
            annotations.append(node.annotation)
        for annotation in annotations:
            if any(isinstance(part, ast.BinOp) and isinstance(part.op, ast.BitOr)
                   for part in ast.walk(annotation)):
                problems.append("union annotation")
        if isinstance(node, (ast.With, ast.AsyncWith)) and len(node.items) > 1:
            tokens = tokenize.generate_tokens(io.StringIO(ast.get_source_segment(source, node)).readline)
            significant = [token.string for token in tokens if token.type not in
                           (tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT)]
            index = significant.index("with")
            if significant[index + 1] == "(":
                problems.append("parenthesized multi-item with")
    return problems


class SyntaxTests(unittest.TestCase):
    def test_lane_sources_obey_python39_style(self):
        paths = [ROOT / "skill/scripts/probe.py", ROOT / "skill/scripts/collector.py"]
        paths.extend(sorted((ROOT / "tests").glob("test_probe_*.py")))
        paths.extend(sorted((ROOT / "tests").glob("test_collector_*.py")))
        for path in paths:
            with self.subTest(path=path.name):
                self.assertTrue(path.exists(), "%s missing" % path.name)
                self.assertEqual(violations(path.read_text()), [])

    def test_guard_detects_forbidden_forms(self):
        self.assertEqual(violations("x: int | str = 1"), ["union annotation"])
        self.assertEqual(violations("def f(x: int | str) -> int | str: pass"),
                         ["union annotation", "union annotation"])
        self.assertEqual(violations("with (open('a'), open('b')): pass"),
                         ["parenthesized multi-item with"])
        self.assertEqual(violations("with open('a'), open('b'): pass"), [])
        self.assertEqual(violations("x = 1 | 2"), [])
        if hasattr(ast, "Match"):
            self.assertEqual(violations("match x:\n    case 1: pass"), ["match"])


if __name__ == "__main__":
    unittest.main()
