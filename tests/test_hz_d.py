"""HZ lane D, batch 1: hardening tests for the hub rollups route, the hub store and the fingerprint."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import quote

from tests import test_fix_fs_launcher
from tests import test_fix_fs_security
from tests import test_hub_attention
from tests import test_hub_chains
from tests import test_hub_store as base
from tests import test_hub_pull
from tests import test_hub_routes
from tests.registry_isolation import isolated_registry

import live
import chat
import hub_store  # noqa: F401  (path is set by test_hub_routes)

SCRIPTS = Path(__file__).resolve().parents[1] / "skill" / "scripts"


@isolated_registry
class RouteFixture(unittest.TestCase):
    """Borrow the route fixtures without inheriting (and rerunning) that suite's tests."""
    setUp = test_hub_routes.HubRouteTests.setUp
    config = test_hub_routes.HubRouteTests.config
    machine = test_hub_routes.HubRouteTests.machine
    store = test_hub_routes.HubRouteTests.store
    hub = test_hub_routes.HubRouteTests.hub
    ingest = test_hub_routes.HubRouteTests.ingest
    handler = test_hub_routes.HubRouteTests.handler
    assert_status = test_hub_routes.HubRouteTests.assert_status
    rollup_row = test_hub_routes.HubRouteTests.rollup_row
    rollup_request = test_hub_routes.HubRouteTests.rollup_request


@isolated_registry
class HubRollupParameterTests(RouteFixture):
    def test_since_refuses_non_ascii_digits_after_a_valid_first_digit(self):
        self.hub()
        for key in ("invented-key", None):
            with mock.patch.dict(live.STATE, {"key": key}):
                for value in ("1١", "1١٢", "9٦", "1" + "١" * 5):
                    with self.subTest(key_enabled=key is not None, since=value):
                        handler = self.rollup_request("since=" + quote(value, safe="") + "&res=60",
                                                      key=key is not None)
                        self.assert_status(handler, 400)
                        self.assertEqual(handler.wfile.getvalue(), b"")

    def test_query_parser_is_limited_to_three_fields(self):
        # With three allowed names, a fourth field is always a duplicate that the
        # field-set check also refuses, so the parser limit is pinned by its argument.
        self.hub()
        with mock.patch.object(live, "parse_qs", wraps=live.parse_qs) as parser:
            self.assert_status(self.rollup_request("since=0&res=60"), 200)
        self.assertEqual(parser.call_count, 1)
        self.assertEqual(parser.call_args.kwargs.get("max_num_fields"), 3)
        with mock.patch.dict(live.STATE, {"key": None}), \
                mock.patch.object(live, "parse_qs", wraps=live.parse_qs) as parser:
            handler = self.rollup_request("since=0&since=0&res=60&res=60", key=False)
        self.assert_status(handler, 400)
        self.assertEqual(parser.call_args.kwargs.get("max_num_fields"), 3)

    def test_blank_or_any_k_is_accepted_when_key_protection_is_off(self):
        # A client that always sends k keeps working against a keyless hub; the
        # value is ignored, and a single k is not a parameter error.
        self.hub()
        with mock.patch.dict(live.STATE, {"key": None}):
            for query in ("since=0&res=60&k=", "since=0&res=60&k=anything", "k=&since=0&res=60"):
                with self.subTest(query=query):
                    self.assert_status(self.rollup_request(query, key=False), 200)
            for query in ("since=0&res=60&k=&k=", "since=0&res=60&k=a&k=b"):
                with self.subTest(query=query):
                    self.assert_status(self.rollup_request(query, key=False), 400)


@isolated_registry
class RollupLockTests(RouteFixture):
    def test_activity_rollups_waits_for_the_store_lock(self):
        store = self.hub()
        store.record_error("alpha", "timeout", 0)
        with store.db:
            self.rollup_row(store, bucket=0)
        finished = threading.Event()
        result = []

        def read():
            result.append(store.activity_rollups(0, 60, 180))
            finished.set()

        with store.lock:
            thread = threading.Thread(target=read, daemon=True)
            thread.start()
            self.assertFalse(finished.wait(0.3), "a rollup read must wait while the store lock is held")
        self.assertTrue(finished.wait(10))
        thread.join(10)
        self.assertEqual(result, [{"alpha": [[0, 1.5, 2]]}])


@isolated_registry
class AttentionCloserScopeTests(test_hub_attention.AttentionTests):
    """Reuse the attention fixtures; the inherited tests are switched off below."""

    def test_sibling_subagent_lifecycle_does_not_close_a_child_wait(self):
        self.add('approval.wait', agent_id='child-1')
        self.add('subagent.start', agent_id='child-2')
        self.add('subagent.stop', agent_id='child-2')
        self.assertEqual(self.snap()['attention_closers'], [])

    def test_child_tool_end_does_not_close_the_parent_wait(self):
        self.add('approval.wait')
        self.add('tool.end', agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'], [])

    def test_parent_closer_is_the_newest_lifecycle_event(self):
        wait = self.add('approval.wait')
        self.add('subagent.start', agent_id='child-1')
        newest = self.add('subagent.stop', agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=newest, closer_ts=99999)])

    def test_newer_parent_closer_replaces_an_older_actor_closer(self):
        wait = self.add('approval.wait')
        self.add('tool.start')
        newer = self.add('subagent.stop', agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=newer, closer_ts=99999)])

    def test_older_parent_closer_does_not_replace_a_newer_actor_closer(self):
        wait = self.add('approval.wait')
        self.add('subagent.start', agent_id='child-1')
        newer = self.add('tool.start')
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=newer, closer_ts=99999)])


@isolated_registry
class FingerprintHelperTests(unittest.TestCase):
    def helper(self):
        spec = importlib.util.spec_from_file_location("deploy_code_hz", SCRIPTS / "deploy_code.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_folder_is_opened_as_a_directory_with_close_on_exec(self):
        module = self.helper()
        real_open = os.open
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "a.py").write_bytes(b"invented")
            with mock.patch.object(os, "open", wraps=real_open) as opened:
                module.collector_code(folder, ("a.py",))
        folder_calls = [call for call in opened.call_args_list if "dir_fd" not in call.kwargs]
        self.assertEqual(len(folder_calls), 1)
        flags = folder_calls[0].args[1]
        for flag in (os.O_DIRECTORY, os.O_CLOEXEC):
            self.assertTrue(flags & flag)
        self.assertFalse(flags & os.O_NONBLOCK, "the folder open is a plain directory open")

    def test_fifo_as_folder_is_unknown_without_blocking(self):
        with tempfile.TemporaryDirectory() as folder:
            fifo = Path(folder) / "folder"
            os.mkfifo(fifo)
            script = ("import importlib.util, sys; "
                      "s=importlib.util.spec_from_file_location('d', sys.argv[1]); "
                      "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
                      "print(m.collector_code(sys.argv[2], ('probe.py',)))")
            done = subprocess.run([sys.executable, "-I", "-c", script,
                                   str(SCRIPTS / "deploy_code.py"), str(fifo)],
                                  capture_output=True, text=True, timeout=10)
        self.assertEqual(done.stdout.strip(), "unknown")

    def test_file_that_grows_after_fstat_is_unknown(self):
        module = self.helper()
        real_fstat = os.fstat
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "a.py"
            path.write_bytes(b"invented")

            def grow(fd):
                info = real_fstat(fd)
                with open(path, "ab") as handle:
                    handle.write(b"-grown")
                return info

            with mock.patch.object(os, "fstat", side_effect=grow):
                self.assertEqual(module.collector_code(folder, ("a.py",)), "unknown")
            # The same file, not growing, is fingerprinted.
            self.assertNotEqual(module.collector_code(folder, ("a.py",)), "unknown")

    def test_non_string_names_are_unknown_not_an_exception(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "a.py").write_bytes(b"invented")
            for name in (["a.py"], 7, None, b"a.py", ("a.py",)):
                with self.subTest(name=name):
                    self.assertEqual(module.collector_code(folder, (name,)), "unknown")


@isolated_registry
class PullFixture(unittest.TestCase):
    """Borrow the Puller fixtures without rerunning that suite's tests."""
    setUp = test_hub_pull.PullTests.setUp
    store = test_hub_pull.PullTests.store
    target = test_hub_pull.PullTests.target
    header = test_hub_pull.PullTests.header
    event = test_hub_pull.PullTests.event
    reply = test_hub_pull.PullTests.reply
    host = test_hub_pull.PullTests.host


@isolated_registry
class EpochResetThroughPullerTests(PullFixture):
    def test_epoch_reset_discards_reply_then_repull_records_one_reset(self):
        store = self.store()
        other = "b" * 32
        calls = []
        replies = [
            self.reply([self.event(seq) for seq in (1, 2, 3)], self.header(last=3)),
            self.reply([self.event(seq, epoch=other) for seq in (1, 2)],
                       self.header(last=2, epoch=other)),
            self.reply([self.event(seq, epoch=other) for seq in (1, 2)],
                       self.header(last=2, epoch=other)),
        ]

        def runner(argv, timeout):
            calls.append(argv[argv.index("read") + 1])
            return 0, replies[len(calls) - 1], False

        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 100.0)
        self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertEqual(self.host(store)["last_seq"], 3)
        # New epoch while the cursor is above zero: the reply is discarded, a re-pull is asked for.
        self.assertTrue(puller.pull_once(self.target(), 100.0))
        self.assertEqual(self.host(store)["last_seq"], 0)
        self.assertEqual(self.host(store)["epoch"], other)
        kinds = [e["kind"] for e in store.events_since(0, 50)]
        self.assertEqual(kinds, ["heartbeat"] * 3 + ["collector.reset"])
        # The re-pull reads from zero and ingests the new epoch with no second reset.
        self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertEqual(calls, ["0", "3", "0"])
        self.assertEqual(self.host(store)["last_seq"], 2)
        kinds = [e["kind"] for e in store.events_since(0, 50)]
        self.assertEqual(kinds.count("collector.reset"), 1)
        self.assertEqual(kinds.count("heartbeat"), 5)


@isolated_registry
class DetachedCloneAtMainTests(test_hub_chains.ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_a_detached_clone_at_mains_commit_is_not_a_review_of_a_lane_at_main(self):
        # A lane head equal to a commit the trunk already holds has nothing of its own, whether the
        # lane reads "new" or (a stale reading) "ahead"; a clone sitting at that commit is no review.
        for work in ("new", "ahead"):
            with self.subTest(work=work):
                self.hub = self.open_store(self.temp / work / "hub.sqlite")
                self.report("alpha", self.tree(code=test_hub_chains.BASE, work=work, active=True))
                self.report("gamma", self.copy(test_hub_chains.BASE, kind="clone"))
                self.assertEqual([x[2] for x in self.links()], ["build-lane-1"] if work == "new" else [])
                self.assertFalse([x for x in self.links() if x[2].startswith("review")])


@isolated_registry
class HomeRuleTests(test_hub_chains.ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_a_home_that_speaks_again_starts_the_silent_hour_afresh(self):
        self.report("alpha", self.tree())
        self.report("alpha", now=101)
        self.report("beta", self.tree(active=True, kind="clone"), now=200)  # waits for the silent home
        self.report("beta", self.tree(active=False, kind="clone"), now=1999)
        self.report("alpha", self.tree(), now=2000)  # the home speaks: the wait is forgotten
        self.report("alpha", now=2001)
        # Silent only since 2001: the builder at 3900 is still waited for, though 3700 s have passed since 200.
        self.report("beta", self.tree(active=True, kind="clone"), now=3900)
        self.assertEqual(self.links(now=3900), [])
        self.report("beta", self.tree(active=False, kind="clone"), now=3900 + 3599)
        self.report("beta", self.tree(active=True, kind="clone"), now=3900 + 3600)
        self.assertEqual(self.links(now=3900 + 3600), [("beta", "beta", "build-lane-1")])

    def test_a_home_that_speaks_again_forgets_the_wait_even_when_no_move_was_pending(self):
        W, B = test_hub_chains.WORK, test_hub_chains.BASE
        self.report("alpha", self.tree(kind="clone", active=True), now=100)
        self.report("alpha", now=101)
        self.report("beta", self.tree(), now=200)  # a proper worktree would take the home, but the home is silent
        self.report("beta", now=250)
        self.report("alpha", self.tree(kind="clone", active=True), now=300)  # speaks; nothing to move to
        self.report("alpha", now=301)
        self.report("beta", self.tree(), now=3900)  # silent only since 301: still waited for
        self.report("beta", self.tree(work="in"), trunk=(B,), now=3901)
        self.assertEqual([x[2] for x in self.links(now=3901)], ["build-lane-1"])

    def merge_targets(self, now=100):
        return [x for x in self.links(now=now) if x[2].startswith("merge")]

    def test_a_home_drawn_from_a_mere_clone_moves_to_a_proper_worktree(self):
        W, B = test_hub_chains.WORK, test_hub_chains.BASE
        self.report("alpha", self.tree(kind="clone", active=True))
        self.report("beta", self.tree())
        # The home is now beta's linked worktree: its work coming in is the merge, and it ends at beta.
        self.report("beta", self.tree(work="in"), trunk=(B,))
        self.assertEqual(self.merge_targets(), [("alpha", "beta", "merge-lane-1")])

    def test_a_clone_home_is_kept_when_no_proper_worktree_holds_the_job(self):
        B = test_hub_chains.BASE
        self.report("alpha", self.tree(kind="clone"))
        self.report("alpha", now=101)
        self.report("beta", self.tree(kind="clone", active=True), now=200)
        self.report("beta", self.tree(kind="clone"), now=200 + 3600)
        self.report("beta", self.tree(kind="clone", active=True), now=200 + 3600)
        self.assertEqual(self.links(now=200 + 3600), [("beta", "beta", "build-lane-1")])
        # The first machine speaks again, still only a clone: the home does not flip back to it.
        self.report("alpha", self.tree(kind="clone"), now=200 + 3601)
        self.report("beta", self.tree(kind="clone", work="in"), trunk=(B,), now=200 + 3602)
        self.assertEqual(self.merge_targets(200 + 3602), [("beta", "beta", "merge-lane-1")])

    def test_a_home_stays_a_clone_once_the_work_is_merged_or_reviewed(self):
        W, B = test_hub_chains.WORK, test_hub_chains.BASE
        self.report("alpha", self.tree(kind="clone", active=True))
        self.report("gamma", self.copy(W, kind="clone"))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "review-lane-1"])
        self.report("beta", self.tree())
        # Reviewed: the clone is kept as home, so a merge seen at alpha ends at alpha.
        self.report("alpha", self.tree(kind="clone", active=True, work="in"), trunk=(B,))
        self.assertEqual(self.merge_targets(), [("gamma", "alpha", "merge-lane-1")])

    def test_a_borrowed_start_is_remembered_after_the_other_lane_moves_on(self):
        W = test_hub_chains.WORK
        self.report("alpha", self.tree("mn/one", code=W, active=True))
        self.report("beta", self.tree("mn/two", code=W, active=True))
        self.assertEqual([x[2] for x in self.links()], ["build-one"])
        # The first lane keeps its last sixteen changes; the start lane two borrowed falls out of them.
        for number in range(17):
            self.report("alpha", self.tree("mn/one", code="c%09d" % number, active=True))
        self.assertEqual([x[2] for x in self.links() if x[2].endswith("two")], [])

    def test_only_lanes_of_the_same_project_lend_a_start(self):
        W = test_hub_chains.WORK
        self.report("alpha", self.tree("mn/one", code=W, active=True), project="p")
        self.report("beta", self.tree("mn/two", code=W, active=True), project="q")
        self.assertEqual(sorted(x[2] for x in self.links()), ["build-one", "build-two"])


@isolated_registry
class LauncherControlTests(test_fix_fs_launcher.LauncherTests):
    """Launcher controls: our_pid, the pid recheck after the HTTP probe, the key pattern in open_page."""

    def test_our_pid_names_only_this_skills_server_for_this_folder(self):
        cases = (
            ("same", 'printf "python3 -I %s/live.py %s --lan" "$SCRIPTS" "$DIR"', 0, "424242"),
            ("other-scripts", 'printf "python3 -I /elsewhere/scripts/live.py %s --lan" "$DIR"', 1, ""),
            ("other-folder", 'printf "python3 -I %s/live.py /elsewhere/other --lan" "$SCRIPTS"', 1, ""),
            ("other-program", 'printf "python3 -I /bin/other.py %s" "$DIR"', 1, ""),
            ("gone", "return 1", 1, ""),
        )
        for name, ps_body, code, out in cases:
            with self.subTest(name):
                result, _ = self.run_functions("ps() { %s; }; our_pid" % ps_body)
                self.assertEqual((result.returncode, result.stdout.strip()), (code, out), result.stderr)

    def test_our_pid_refuses_a_pid_file_that_is_not_a_number(self):
        for text in ("", "42x", "42 43", "-1", "$(echo 7)"):
            with self.subTest(text=text):
                body = ('printf %%s %s > "$PIDFILE"; ps() { printf "python3 -I %%s/live.py %%s" "$SCRIPTS" "$DIR"; }; our_pid'
                        % shlex.quote(text))
                result, _ = self.run_functions(body)
                self.assertEqual((result.returncode, result.stdout.strip()), (1, ""), result.stderr)

    def test_answering_rechecks_the_pid_after_the_http_probe(self):
        # The first read of the pid file names the server; by the time the probe returns it names another
        # process (or none), so the server that answered cannot be taken for ours.
        for second in ("echo 999999", "return 1"):
            with self.subTest(second=second):
                body = (
                    'dash_pids() { echo 424242; }\n'
                    'our_pid() { local n; n=$(cat "$RUN/n" 2>/dev/null || echo 0); echo $((n+1)) >"$RUN/n"; '
                    'if [ "$n" = 0 ]; then echo 424242; else %s; fi; }\n'
                    'answering' % second)
                result, _ = self.run_functions(body)
                self.assertNotEqual(result.returncode, 0, "a pid that changed during the probe was accepted")

    def test_answering_succeeds_when_the_pid_is_unchanged_through_the_probe(self):
        body = 'dash_pids() { echo 424242; }\nour_pid() { echo 424242; }\nanswering'
        result, _ = self.run_functions(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_open_page_refuses_a_malformed_key_and_writes_nothing_for_the_browser(self):
        keys = {"space": "a b", "quote": 'a"b', "angle": "a><b", "slash": "a/b", "dot": "a.b",
                "newline": "a\nb", "empty": "", "percent": "a%41"}
        for name, key in keys.items():
            with self.subTest(name):
                body = ('printf %%s %s >"$DIR/.live-key"; uname() { printf Darwin; }; '
                        'open() { echo opened; }; open_page' % shlex.quote(key))
                result, files = self.run_functions(body)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("opened", result.stdout)
                self.assertNotIn("open.html", files)


# The inherited launcher tests belong to their own module; run only the ones defined here.
for _name in [n for n in dir(test_fix_fs_launcher.LauncherTests) if n.startswith("test_")]:
    if _name not in LauncherControlTests.__dict__:
        setattr(LauncherControlTests, _name, None)


EXPECTED_POLICY = ("default-src 'self'; script-src 'nonce-%s'; style-src 'self' 'unsafe-inline'; "
                   "font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; "
                   "base-uri 'none'; frame-ancestors 'none'; form-action 'none'")


@isolated_registry
class ClassicPolicyFullTests(unittest.TestCase):
    response = test_fix_fs_security.ClassicPolicyTests.response

    def test_the_whole_policy_is_pinned_with_a_fixed_length_url_safe_nonce(self):
        for path in ("/", "/index.html"):
            with self.subTest(path):
                headers, page = self.response(path)
                policy = headers["Content-Security-Policy"]
                nonce = policy.split("script-src 'nonce-", 1)[1].split("'", 1)[0]
                # token_urlsafe(18): 18 random bytes, 24 characters of the URL-safe alphabet.
                self.assertRegex(nonce, r"\A[A-Za-z0-9_-]{24}\Z")
                self.assertEqual(policy, EXPECTED_POLICY % nonce)
                self.assertEqual(page.count('nonce="' + nonce + '"'), page.count("<script"))
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
                self.assertEqual(headers["Referrer-Policy"], "no-referrer")


@isolated_registry
class ConnectionDefaultTests(unittest.TestCase):
    def test_header_deadline_and_connection_limit_defaults_are_pinned(self):
        self.assertEqual(live.Handler.header_timeout, 10)
        self.assertEqual(live.QuietServer.max_connections, 32)

    def test_a_default_server_admits_exactly_the_default_number_of_connections(self):
        server = live.QuietServer(("127.0.0.1", 0), live.Handler, bind_and_activate=False)
        try:
            taken = sum(server._connection_slots.acquire(blocking=False) for _ in range(40))
        finally:
            server.server_close()
        self.assertEqual(taken, 32)


PREFIX = "The user sent a new message while you were working:"


def reminder(body, opening="<system-reminder>", closing="</system-reminder>"):
    return opening + body + closing


@isolated_registry
class MidturnReaderTests(unittest.TestCase):
    def test_a_plain_reminder_yields_the_message(self):
        self.assertEqual(chat._midturn(reminder(PREFIX + " Please continue.")), ["Please continue."])

    def test_a_tag_fragment_inside_the_body_suppresses_the_message(self):
        for name, body in (("close", PREFIX + " a </system-reminder> b"),
                           ("open-with-attribute", PREFIX + " a <system-reminder x> b"),
                           ("open-bare", PREFIX + " a <system-reminder-x> b"),
                           ("nested-open", PREFIX + " a <system-reminder> b")):
            with self.subTest(name):
                self.assertEqual(chat._midturn(reminder(body)), [])

    def test_text_that_is_not_the_persons_own_is_dropped(self):
        for name, text in (("empty", ""), ("blank", " \n\t "), ("tag", "<note>x</note>"),
                           ("system", "[SYSTEM] x"), ("other-session", "Another Claude session sent a message x"),
                           ("continued", "This session is being continued from a previous conversation x")):
            with self.subTest(name):
                self.assertEqual(chat._midturn(reminder(PREFIX + " " + text)), [])

    def test_long_message_is_cut_to_the_text_limit(self):
        out = chat._midturn(reminder(PREFIX + " " + "x" * (chat.MAX_TEXT + 50)))
        self.assertEqual(out, ["x" * chat.MAX_TEXT])

    def test_case_changed_tags_and_phrase_are_not_a_midturn_message(self):
        upper = "<SYSTEM-REMINDER>", "</SYSTEM-REMINDER>"
        cases = {
            "upper-tags": reminder(PREFIX + " x", *upper),
            "upper-open-only": reminder(PREFIX + " x", upper[0], "</system-reminder>"),
            "upper-close-only": reminder(PREFIX + " x", "<system-reminder>", upper[1]),
            "upper-phrase": reminder(PREFIX.upper() + " x"),
            "lower-phrase": reminder(PREFIX.replace("The", "the") + " x"),
        }
        for name, raw in cases.items():
            with self.subTest(name):
                self.assertEqual(chat._midturn(raw), [])

    def test_a_case_changed_footer_is_not_cut(self):
        footer = "THIS IS HOW CLAUDE CODE SURFACES queued input."
        self.assertEqual(chat._midturn(reminder(PREFIX + " A\n" + footer)), ["A\n" + footer])

    def test_a_malformed_trailing_close_is_not_a_midturn_message(self):
        for name, closing in (("no-bracket", "</system-reminder"), ("space", "</system-reminder >"),
                              ("extra", "</system-reminder-extra>"), ("text-after", "</system-reminder>x")):
            with self.subTest(name):
                self.assertEqual(chat._midturn(reminder(PREFIX + " x", closing=closing)), [])
        # Whitespace after a proper close is allowed.
        self.assertEqual(chat._midturn(reminder(PREFIX + " x") + " \n"), ["x"])

    def test_the_first_footer_marker_ends_the_message(self):
        text = (" First\nThis is how Claude Code surfaces queued input.\nSecond\n"
                "This is how Claude Code surfaces more.")
        self.assertEqual(chat._midturn(reminder(PREFIX + text)), ["First"])

    def test_a_footer_at_the_start_leaves_nothing(self):
        self.assertEqual(chat._midturn(reminder(PREFIX + " This is how Claude Code surfaces x")), [])


@isolated_registry
class FeedShapeTests(unittest.TestCase):
    def feed(self, lines):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "feed.jsonl"
            path.write_text("\n".join(json.dumps(x) for x in lines))
            chat._CACHE.clear()
            return chat.read_feed(path)

    def user(self, content):
        return {"type": "user", "message": {"content": content}}

    def ask(self, **fields):
        block = {"type": "tool_use", "name": "AskUserQuestion",
                 "input": {"questions": [{"question": "Which?", "options": [{"label": "A"}]}]}}
        block.update(fields)
        return {"type": "assistant", "message": {"content": [block]}}

    def roles(self, items):
        return [(item["role"], item["text"]) for item in items]

    GOOD = {"type": "text", "text": "Kept."}

    def test_a_message_that_is_not_an_object_skips_only_that_line(self):
        for value in ("x", ["x"], 7, True):
            with self.subTest(value=value):
                items = self.feed([self.user([self.GOOD]), {"type": "user", "message": value},
                                   {"type": "assistant", "message": value}, self.user([self.GOOD])])
                self.assertEqual(self.roles(items), [("owner", "Kept."), ("owner", "Kept.")])

    def test_an_ask_without_an_id_does_not_turn_a_stray_result_into_an_answer(self):
        items = self.feed([self.ask(),
                           self.user([{"type": "tool_result", "content": "stray"}]),
                           self.user([{"type": "tool_result", "tool_use_id": None, "content": "stray2"}])])
        self.assertEqual(self.roles(items), [("question", "Which?\nChoices: A")])
        items = self.feed([self.ask(id=""), self.user([{"type": "tool_result", "tool_use_id": "", "content": "s"}])])
        self.assertEqual(self.roles(items), [("question", "Which?\nChoices: A")])

    def test_an_unhashable_id_skips_the_block_not_the_feed(self):
        items = self.feed([self.user([self.GOOD]), self.ask(id=[1]),
                           self.user([{"type": "tool_result", "tool_use_id": [1], "content": "x"}]),
                           self.user([{"type": "tool_result", "tool_use_id": {"a": 1}, "content": "x"}]),
                           self.user([self.GOOD])])
        self.assertEqual(self.roles(items), [("owner", "Kept."), ("question", "Which?\nChoices: A"),
                                             ("owner", "Kept.")])

    def test_an_input_that_is_not_an_object_gives_no_question_and_no_failure(self):
        for value in ("x", ["x"], 7, None):
            with self.subTest(value=value):
                items = self.feed([self.user([self.GOOD]), self.ask(id="q1", input=value), self.user([self.GOOD])])
                self.assertEqual(self.roles(items), [("owner", "Kept."), ("owner", "Kept.")])

    def test_a_real_answer_to_a_real_question_still_shows(self):
        items = self.feed([self.ask(id="q1"),
                           self.user([{"type": "tool_result", "tool_use_id": "q1", "content": "A"}]),
                           self.user([{"type": "tool_result", "tool_use_id": "other", "content": "no"}])])
        self.assertEqual(self.roles(items), [("question", "Which?\nChoices: A"), ("answer", "A")])



@isolated_registry
class HandoffParentStartTests(unittest.TestCase):
    """LG3-210-F5b: a parent that started after its child is a recycled pid."""

    def setUp(self):
        import io
        spec = importlib.util.spec_from_file_location("hz_handoff", SCRIPTS / "lab_handoff.py")
        self.cmd = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.cmd)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        self.calls = []

    def fake_ps(self, table):
        calls = self.calls

        def run(argv, **kw):
            calls.append(argv)
            pid = int(argv[2])
            ppid, start, comm = table[pid]
            columns = {"ppid=": str(ppid), "lstart=": start, "comm=": comm}
            out = " ".join(columns[a] for a in argv[3:] if a in columns)
            return subprocess.CompletedProcess(argv, 0, (out + "\n").encode())
        return run

    def walk(self, table, start=90):
        with mock.patch.object(self.cmd.os, "getppid", return_value=start), \
                mock.patch.object(self.cmd.subprocess, "run", side_effect=self.fake_ps(table)):
            return self.cmd._ancestor(self.cmd.time.monotonic() + 5)

    T0 = "Mon Dec  7 09:00:00 2026"
    T1 = "Mon Dec  7 10:00:00 2026"
    T2 = "Tue Dec  8 08:30:00 2026"

    def test_parent_started_after_its_child_stops_the_walk(self):
        table = {90: (80, self.T1, "bash"), 80: (70, self.T0, "codex"),
                 70: (60, self.T2, "claude"), 60: (0, self.T0, "init")}
        # 70 started after its child 80: the topmost claim is unknown.
        self.assertIsNone(self.walk(table))

    def test_recycled_agent_parent_is_never_reported(self):
        table = {90: (80, self.T0, "bash"), 80: (0, self.T1, "claude")}
        self.assertIsNone(self.walk(table))

    def test_consistent_start_times_still_find_the_topmost_agent(self):
        table = {90: (80, self.T2, "bash"), 80: (70, self.T1, "codex"),
                 70: (60, self.T1, "sh"), 60: (50, self.T0, "claude"), 50: (0, self.T0, "init")}
        self.assertEqual(self.walk(table), (60, "claude"))

    def test_each_hop_is_one_ps_call_asking_for_the_start_time(self):
        table = {90: (80, self.T1, "bash"), 80: (0, self.T0, "claude")}
        self.assertEqual(self.walk(table), (80, "claude"))
        self.assertEqual(self.calls, [["ps", "-p", "90", "-o", "ppid=", "-o", "lstart=", "-o", "comm="],
                                      ["ps", "-p", "80", "-o", "ppid=", "-o", "lstart=", "-o", "comm="]])

    def test_garbled_start_time_fails_closed(self):
        for bad in ("Mon Foo  7 09:00:00 2026", "Mon Dec  x 09:00:00 2026",
                    "Mon Dec  7 9am 2026", "Mon Dec  7 09:00:00 20x6",
                    "Mon Dec  \u0667 09:00:00 2026", "Mon Dec  7 09:00:00 \u0662\u0660\u0662\u0666"):
            with self.subTest(bad=bad):
                table = {90: (80, bad, "bash"), 80: (0, self.T0, "claude")}
                with self.assertRaises(ValueError):
                    self.walk(table)

    def test_command_names_with_spaces_survive_the_longer_line(self):
        table = {90: (80, self.T1, "Editor Helper"), 80: (0, self.T0, "claude")}
        self.assertEqual(self.walk(table), (80, "claude"))

# Inherited tests belong to their own modules; run only the ones defined here.
for _name in [n for n in dir(test_hub_attention.AttentionTests) if n.startswith("test_")]:
    setattr(AttentionCloserScopeTests, _name, None)
