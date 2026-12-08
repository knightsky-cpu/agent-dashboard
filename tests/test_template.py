"""Coverage for rendering the status markers into the dashboard template."""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import build


class TemplateTests(unittest.TestCase):
    def test_static_build_never_publishes_presence_configuration_or_phone(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            canaries = ['private-phone-canary', 'ignored-presence-canary']
            data = {'machines': [
                {'id': 'phone', 'name': 'Pocket', 'host': 'none',
                 'presence': {'tailscale': canaries[0]}},
                {'id': 'alpha', 'name': 'Alpha', 'agents': [], 'host': 'alpha',
                 'presence': {'tailscale': canaries[1]}, 'collector': {'enabled': False}},
            ]}
            source = folder / 'dashboard.json'
            source.write_text(json.dumps(data))
            with mock.patch.object(sys, 'argv', ['build.py', str(folder)]), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(build.main(), 0)
            outputs = [path for path in folder.rglob('*') if path.is_file() and path != source]
            self.assertTrue(outputs)
            for output in outputs:
                text = output.read_text()
                for canary in canaries:
                    self.assertNotIn(canary, text)
                embedded = json.loads(text.split('type="application/json">', 1)[1].split('</script>', 1)[0])
                self.assertEqual([m['id'] for m in embedded['machines']], ['alpha'])
                self.assertNotIn('presence', embedded['machines'][0])
                self.assertNotIn('collector', embedded['machines'][0])
            self.assertEqual(json.loads(source.read_text()), data)
            command = [sys.executable, '-I', str(Path(build.__file__)), str(folder)]
            result = subprocess.run(command, capture_output=True, text=True, timeout=120)
            self.assertEqual(result.returncode, 0, result.stderr)
            cli_page = (folder / 'agent-dashboard.html').read_text()
            for canary in canaries:
                self.assertNotIn(canary, cli_page)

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
