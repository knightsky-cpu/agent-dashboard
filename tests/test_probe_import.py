import ast
from pathlib import Path
import unittest


PROBE = Path(__file__).resolve().parents[1] / "skill" / "scripts" / "probe.py"


class ProbeImportTests(unittest.TestCase):
    def setUp(self):
        self.module = ast.parse(PROBE.read_text())

    def test_no_module_level_main_call(self):
        for statement in self.module.body:
            with self.subTest(line=statement.lineno):
                self.assertFalse(
                    isinstance(statement, ast.Expr)
                    and isinstance(statement.value, ast.Call)
                    and isinstance(statement.value.func, ast.Name)
                    and statement.value.func.id == "main"
                )

    def test_last_statement_guards_main(self):
        expected = ast.parse('if __name__ == "__main__":\n    main()\n').body[0]
        self.assertEqual(ast.dump(self.module.body[-1]), ast.dump(expected))


if __name__ == "__main__":
    unittest.main()
