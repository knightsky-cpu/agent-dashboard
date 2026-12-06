"""Coverage for rendering the status markers into the dashboard template."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import build


class TemplateTests(unittest.TestCase):
    def test_render_includes_status_markers_and_embeds_data(self):
        data = {
            "machines": [
                {
                    "id": "alpha",
                    "name": "alpha",
                    "agents": [
                        {"name": "lane-1", "kind": "codex", "status": "busy"}
                    ],
                }
            ],
            "metrics": {"alpha": {"procs": []}},
        }

        page = build.render(data, "Test")

        self.assertIn("inferred, not measured", page)
        self.assertEqual(page.count("@pure:status begin"), 1)
        self.assertNotIn("__LAB_DATA__", page)


if __name__ == "__main__":
    unittest.main()
