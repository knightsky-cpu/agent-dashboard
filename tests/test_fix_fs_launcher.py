"""Execute launcher functions with invented process/listener command output."""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'skill/scripts/agent-dash'


class LauncherTests(unittest.TestCase):
    def run_functions(self, body):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            (folder / '.run').mkdir()
            (folder / '.run/live.pid').write_text('424242')
            (folder / '.live-key').write_text('invented-private-key')
            script = SOURCE.read_text().split('answering() {', 1)[1]
            script = 'answering() {' + script.split('case "$ACTION" in', 1)[0]
            prelude = 'DIR=' + shlex.quote(str(folder)) + '\n'
            prelude += 'SCRIPTS="$DIR/scripts"; RUN="$DIR/.run"; PIDFILE="$RUN/live.pid"; LOG="$RUN/live.log"; PORT=8790; NAME=alpha\n'
            prelude += 'curl() { printf 404; }; uname() { printf Linux; }\n'
            result = subprocess.run(['bash', '-c', prelude + script + '\n' + body],
                                    capture_output=True, text=True, timeout=15,
                                    env=dict(os.environ, TMPDIR=str(folder)))
            files = {p.name: (p.read_text(), p.stat().st_mode & 0o777) for p in folder.joinpath('.run').iterdir()}
            return result, files

    def test_unrelated_404_is_not_successful_startup(self):
        result, _ = self.run_functions('ps() { return 1; }; lsof() { printf 424242; }; answering')
        self.assertNotEqual(result.returncode, 0, 'an unrelated 404 was accepted as a successful new server')

    def test_live_pid_must_own_the_listener(self):
        body = 'ps() { printf "python3 -I %s/live.py %s --lan" "$SCRIPTS" "$DIR"; }; lsof() { printf 424243; }; answering'
        result, _ = self.run_functions(body)
        self.assertNotEqual(result.returncode, 0)

    def test_protected_matching_listener_is_ready(self):
        body = 'ps() { printf "python3 -I %s/live.py %s --lan" "$SCRIPTS" "$DIR"; }; lsof() { printf 424242; }; answering'
        result, _ = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_linux_without_lsof_uses_ss_listener_ownership(self):
        body = '''
command() { if [ "$1" = -v ] && [ "$2" = lsof ]; then return 1; else builtin command "$@"; fi; }
lsof() { return 127; }
ss() { printf 'LISTEN 0 5 127.0.0.1:8790 0.0.0.0:* users:(("python3",pid=424242,fd=3))\\n'; }
ps() { printf 'python3 -I %s/live.py %s --lan' "$SCRIPTS" "$DIR"; }
dash_pids
'''
        result, _ = self.run_functions(body)
        self.assertEqual(result.stdout.strip(), '424242')

    def test_linux_open_is_skipped_successfully(self):
        result, _ = self.run_functions('open() { echo unexpected-open; return 9; }; open_page')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('unexpected-open', result.stdout)
        self.assertNotIn('invented-private-key', result.stdout)

    def test_macos_browser_argv_contains_no_key_and_handoff_file_is_private(self):
        body = 'uname() { printf Darwin; }; open() { printf "%s\\n" "$@"; }; open_page'
        result, files = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('invented-private-key', result.stdout)
        handoffs = [value for name, value in files.items() if name.endswith('.html')]
        self.assertEqual(len(handoffs), 1)
        self.assertIn('invented-private-key', handoffs[0][0])
        self.assertEqual(handoffs[0][1], 0o600)

    def test_macos_handoff_opens_dashboard_without_phone_fragment(self):
        body = 'uname() { printf Darwin; }; open() { return 0; }; open_page'
        result, files = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('url=http://127.0.0.1:8790/?k=invented-private-key">',
                      files['open.html'][0])
        self.assertNotIn('#phone', files['open.html'][0])

    def test_ss_with_any_unidentified_listener_refuses_startup(self):
        body = '''
command() { if [ "$1" = -v ] && [ "$2" = lsof ]; then return 1; else builtin command "$@"; fi; }
ss() { printf 'LISTEN 0 5 127.0.0.1:8790 0.0.0.0:* users:(("python3",pid=424242,fd=3))\nLISTEN 0 5 [::1]:8790 [::]:*\n'; }
listener_pids
'''
        result, _ = self.run_functions(body)
        self.assertNotEqual(result.returncode, 0, 'an unidentified listener was ignored')

    def test_status_reports_foreign_http_listener_without_claiming_dashboard(self):
        action = SOURCE.read_text().split('case "$ACTION" in', 1)[1]
        body = 'ACTION=--status; ps() { return 1; }; lsof() { return 0; };\ncase "$ACTION" in' + action
        result, _ = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('something that is not a dashboard server answers', result.stdout)
        self.assertNotIn(' is up ', result.stdout)

    def test_startup_allows_child_to_exec_before_its_command_is_identifiable(self):
        action = SOURCE.read_text().split('case "$ACTION" in', 1)[1]
        body = '''
ACTION=--up; tries=0
listener_pids() { return 0; }; other_pids() { return 0; }; stop_dash() { return 1; }
clean_run() { return 0; }; nohup() { return 0; }; open_page() { return 0; }
sleep() { return 0; }; our_pid() { return 1; }
answering() { tries=$((tries+1)); [ "$tries" -ge 3 ]; }
case "$ACTION" in''' + action
        result, _ = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('alpha is up on port', result.stdout)
