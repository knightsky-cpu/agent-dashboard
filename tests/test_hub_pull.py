"""Synthetic pull tests; external operations are guarded except runner children."""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import snapshot
import hub_store
from tests.registry_isolation import isolated_registry


@isolated_registry
class PullTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        targets = ["snapshot.probe", "snapshot.subprocess.run", "subprocess.run"]
        if self._testMethodName != "test_ssh_runner_with_only_synthetic_python_children":
            targets.append("subprocess.Popen")
        for target in targets:
            self.stack.enter_context(mock.patch(
                target, side_effect=AssertionError("external operation forbidden")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        path = ROOT / "skill" / "scripts" / "hub_pull.py"
        self.assertTrue(path.exists(), "H2 must provide the pull module")
        spec = importlib.util.spec_from_file_location("hub_pull", path)
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)

    def machine(self, name="alpha", **collector):
        return {"id": name, "collector": dict(enabled=True, ssh=name, **collector)}

    def store(self):
        store = hub_store.Store(self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        return store

    def target(self, name="alpha"):
        return {"id": name, "host_id": name, "ssh": name}

    def header(self, last=1, name="alpha", **changes):
        header = {"v": 1, "host_id": name, "epoch": "a" * 32, "boot_id": "boot-1",
                  "first_seq": 1, "last_seq": last, "now": 96.0}
        header.update(changes)
        return header

    def event(self, seq=1, name="alpha", **changes):
        event = {"v": 1, "kind": "heartbeat", "host_id": name, "epoch": "a" * 32,
                 "boot_id": "boot-1", "host_seq": seq, "ts": 96.0, "mono": 20.0,
                 "provenance": "observed", "source": {"adapter": "collector", "version": "1"},
                 "data": {}}
        event.update(changes)
        return event

    def reply(self, events=None, header=None):
        objects = [self.header() if header is None else header]
        objects += [self.event()] if events is None else events
        return ("\n".join(json.dumps(obj, allow_nan=False) for obj in objects) + "\n").encode()

    def host(self, store, name="alpha"):
        with store.lock:
            return store.db.execute("SELECT * FROM hosts WHERE host_id = ?", (name,)).fetchone()

    def finish(self, puller, name=None):
        with puller.lock:
            threads = [state.get("thread") for host_id, state in puller.states.items()
                       if name is None or host_id == name]
        for thread in threads:
            if thread is not None:
                thread.join(timeout=5)
                self.assertFalse(thread.is_alive(), "synthetic pull did not finish")

    def test_select_machines_resolves_ids_and_requires_literal_true(self):
        machines = [self.machine(), self.machine("lane-1", host_id="beta"),
                    {"id": "off", "collector": {"enabled": False}},
                    {"id": "number", "collector": {"enabled": 1}}, {"id": "missing"}]
        selected, skipped = self.module.select_machines(machines)
        self.assertEqual(selected, [{"id": "alpha", "host_id": "alpha", "ssh": "alpha"},
                                    {"id": "lane-1", "host_id": "beta", "ssh": "lane-1"}])
        self.assertEqual(skipped, [{"id": name, "kind": "disabled"}
                                   for name in ("off", "number", "missing")])

    def test_select_machines_rejects_bad_aliases_and_ids_with_fullmatch(self):
        machines = []
        for alias in ("alpha\n", "a b", None, "", "x" * 65, 3):
            machines.append({"id": "alpha", "collector": {"enabled": True, "ssh": alias}})
        machines.append({"id": "alpha", "collector": {"enabled": True}})
        for name in ("Alpha", "alpha\n", "", "x" * 33, None):
            machines.append({"id": name, "collector": {"enabled": True, "ssh": "alpha"}})
        selected, skipped = self.module.select_machines(machines)
        self.assertEqual(selected, [])
        self.assertEqual(len(skipped), len(machines))
        self.assertEqual([item["kind"] for item in skipped],
                         ["bad alias"] * 7 + ["bad host_id"] * 5)
        self.assertEqual([item["id"] for item in skipped], [item["id"] for item in machines])

    def test_select_machines_skips_and_names_duplicate_resolved_host_id(self):
        selected, skipped = self.module.select_machines(
            [self.machine(), self.machine("lane-2", host_id="alpha"), self.machine("beta")])
        self.assertEqual([item["host_id"] for item in selected], ["alpha", "beta"])
        self.assertEqual(skipped, [{"id": "lane-2", "kind": "duplicate host_id"}])

    def test_select_machines_refuses_option_like_alias(self):
        selected, skipped = self.module.select_machines([
            {"id": "alpha", "collector": {"enabled": True, "ssh": "-alpha"}}])
        self.assertEqual(selected, [])
        self.assertEqual(skipped, [{"id": "alpha", "kind": "bad alias"}])

    def test_split_reply_is_lazy_and_discards_only_capped_tail(self):
        data = b'header\nfirst\n\nlast'
        self.assertTrue(hasattr(self.module, "reply_lines"), "H3 needs a lazy reply splitter")
        lines = self.module.reply_lines(data, capped=True)
        self.assertIs(iter(lines), lines)
        self.assertEqual(list(lines), [b'header', b'first', b''])
        self.assertEqual(list(self.module.reply_lines(data, capped=False)),
                         [b'header', b'first', b'', b'last'])
        self.assertEqual(list(self.module.reply_lines(b'header\r\n', False)), [b'header\r'])
        self.assertEqual(list(self.module.reply_lines(b'', False)), [])
        self.assertEqual(list(self.module.reply_lines(b'partial', True)), [])

    def test_capped_reply_without_cursor_progress_uses_normal_interval(self):
        store = self.store()
        puller = self.module.Puller(store, [self.target()],
            lambda argv, timeout: (-9, self.reply([], self.header(last=3)) + b'partial', True),
            clock=lambda: 100.0)
        self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertEqual(self.host(store)["last_seq"], 0)
        self.assertEqual(self.host(store)["last_ok"], 100.0)

    def test_pull_reads_only_one_cursor_without_decoding_snapshot(self):
        store = self.store()
        with mock.patch.object(store, "snapshot", side_effect=AssertionError("full snapshot")):
            puller = self.module.Puller(store, [self.target()],
                lambda argv, timeout: (0, self.reply(), False), clock=lambda: 100.0)
            self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertIsNotNone(self.host(store), "snapshot decoding prevented the pull")
        self.assertEqual(self.host(store)["last_seq"], 1)

    def test_run_wakes_when_worker_finishes_with_repull_due(self):
        store = self.store()
        entered, release, caught_up = threading.Event(), threading.Event(), threading.Event()
        sleeping = threading.Event()
        stop = threading.Event()
        calls = []

        def runner(argv, timeout):
            calls.append(int(argv[-2]))
            if len(calls) == 1:
                entered.set()
                if not release.wait(5):
                    raise AssertionError("synthetic runner not released")
                return 0, self.reply([self.event()], self.header(last=2)), False
            caught_up.set()
            return 0, self.reply([self.event(2)], self.header(last=2)), False

        puller = self.module.Puller(store, [self.target()], runner, interval=30)
        real_wait = puller.wake.wait
        def wait_for_notification(delay):
            sleeping.set()
            return real_wait(30)
        self.stack.enter_context(mock.patch.object(puller.wake, "wait",
                                                  side_effect=wait_for_notification))
        thread = threading.Thread(target=puller.run, args=(stop,), daemon=True)
        thread.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assertTrue(sleeping.wait(2))
            release.set()
            self.assertTrue(caught_up.wait(1), "run slept through the immediate re-pull")
            self.assertEqual(calls, [0, 1])
        finally:
            release.set()
            stop.set()
            puller.wake.set()
            thread.join(timeout=2)
            self.finish(puller)
            self.assertFalse(thread.is_alive())

    def test_ssh_runner_with_only_synthetic_python_children(self):
        children = []
        descendant_pipes = []
        real_popen = subprocess.Popen

        def spawn(*args, **kwargs):
            self.assertIs(kwargs["stdin"], subprocess.DEVNULL)
            self.assertIs(kwargs["stdout"], subprocess.PIPE)
            self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
            self.assertTrue(kwargs.get("start_new_session"), "runner must own its process group")
            child = real_popen(*args, **kwargs)
            children.append(child)
            if "os.fork" in args[0][-1]:
                pipe = os.dup(child.stdout.fileno())
                descendant_pipes.append(pipe)
                self.addCleanup(os.close, pipe)
            return child

        with mock.patch.object(self.module.subprocess, "Popen", side_effect=spawn):
            result = self.module.ssh_runner(
                [sys.executable, "-I", "-c",
                 "import sys; assert sys.stdin.read() == ''; print('alpha'); print('hidden', file=sys.stderr)"],
                timeout=5)
            self.assertEqual(result, (0, b"alpha\n", False))
            result = self.module.ssh_runner(
                [sys.executable, "-I", "-c", "import os; os.write(1, b'x' * 1000000)"],
                timeout=5, max_bytes=1024)
            self.assertTrue(result[2])
            self.assertEqual(result[1], b"x" * 1025)
            for code in ("import time; time.sleep(60)",
                         "import os, time; os.close(1); time.sleep(60)"):
                with self.assertRaises(TimeoutError):
                    self.module.ssh_runner([sys.executable, "-I", "-c", code], timeout=0.2)
        self.assertEqual(len(children), 4)
        self.assertTrue(all(child.poll() is not None for child in children))
        self.assertTrue(all(child.stdout.closed for child in children))
        # Descendants hold stdout after the leader exits. EOF proves group cleanup.
        for capped in (False, True):
            with self.subTest(descendant_capped=capped):
                code = ("import os,time\nchild=os.fork()\nif child:\n"
                        " os.write(1, b'x'*4096)\n os._exit(0)\ntime.sleep(5)\n")
                with mock.patch.object(self.module.subprocess, "Popen", side_effect=spawn):
                    with mock.patch.object(self.module.os, "killpg", wraps=os.killpg) as killpg:
                        if capped:
                            result = self.module.ssh_runner([sys.executable, "-I", "-c", code],
                                                            timeout=2, max_bytes=1024)
                            self.assertTrue(result[2])
                        else:
                            with self.assertRaises(TimeoutError):
                                self.module.ssh_runner([sys.executable, "-I", "-c", code],
                                                       timeout=0.2)
                        killpg.assert_any_call(children[-1].pid, signal.SIGKILL)
                with selectors.DefaultSelector() as selector:
                    pipe = descendant_pipes[-1]
                    selector.register(pipe, selectors.EVENT_READ)
                    for _ in range(3):
                        self.assertTrue(selector.select(1), "descendant still holds stdout")
                        if not os.read(pipe, 65536):
                            break
                    else:
                        self.fail("descendant pipe never reached EOF")

        # Drain to EOF without wait()/poll(): the synthetic child exits before
        # the cap/deadline decision. Inject macOS's error on every platform.
        real_read = os.read
        real_selector = selectors.DefaultSelector
        for mode, kill_error in (("cap", PermissionError), ("timeout", PermissionError),
                                 ("cap", ProcessLookupError), ("timeout", ProcessLookupError),
                                 ("cap", OSError)):
            with self.subTest(exited_child=mode, kill_error=kill_error.__name__):
                def read_after_exit(fd, size):
                    chunk = real_read(fd, size)
                    while real_read(fd, 65536):
                        pass
                    return chunk

                def deadline_selector():
                    selector = real_selector()
                    def select(remaining):
                        children[-1].stdout.read()
                        return []
                    selector.select = select
                    return selector

                result, error = None, None
                try:
                    with contextlib.ExitStack() as patches:
                        patches.enter_context(mock.patch.object(self.module.subprocess, "Popen",
                                                                side_effect=spawn))
                        patches.enter_context(mock.patch.object(self.module.os, "killpg",
                                                                side_effect=kill_error("synthetic")))
                        if mode == "cap":
                            patches.enter_context(mock.patch.object(self.module.os, "read",
                                                                    side_effect=read_after_exit))
                        else:
                            patches.enter_context(mock.patch.object(self.module.selectors, "DefaultSelector",
                                                                    side_effect=deadline_selector))
                        try:
                            result = self.module.ssh_runner(
                                [sys.executable, "-I", "-c", "import os; os.write(1, b'x' * 4096)"],
                                timeout=5, max_bytes=1024)
                        except Exception as exc:
                            error = exc
                finally:
                    child = children[-1]
                    reaped, closed = child.returncode is not None, child.stdout.closed
                    # Keep even the RED run from leaking its synthetic resources.
                    child.wait(timeout=5)
                    child.stdout.close()
                self.assertTrue(reaped, "runner did not reap the exited child")
                self.assertTrue(closed, "runner did not close its pipe")
                if kill_error is OSError:
                    self.assertIsInstance(error, OSError)
                elif mode == "timeout":
                    self.assertIsInstance(error, TimeoutError)
                else:
                    self.assertIsNone(error)
                    self.assertEqual(result, (0, b'x' * 1025, True))

        real_killpg = os.killpg
        for mode in ("normal", "cap", "timeout", "closed_pipe_timeout"):
            with self.subTest(kill_order=mode):
                signals_after_reap = []
                def owned_killpg(pid, sig):
                    reaped = children[-1].returncode is not None
                    signals_after_reap.append(reaped)
                    # Record an unsafe attempt without signalling a reused id.
                    if not reaped:
                        return real_killpg(pid, sig)

                code = "import os; os.write(1, b'x' * 4096)"
                if mode in ("timeout", "closed_pipe_timeout"):
                    code = "import time; time.sleep(60)"
                    if mode == "closed_pipe_timeout":
                        code = "import os; os.close(1); " + code
                with mock.patch.object(self.module.subprocess, "Popen", side_effect=spawn):
                    with mock.patch.object(self.module.os, "killpg", side_effect=owned_killpg):
                        if mode in ("timeout", "closed_pipe_timeout"):
                            with self.assertRaises(TimeoutError):
                                self.module.ssh_runner([sys.executable, "-I", "-c", code], timeout=0.1)
                        else:
                            result = self.module.ssh_runner([sys.executable, "-I", "-c", code],
                                timeout=5, max_bytes=1024 if mode == "cap" else 8192)
                            self.assertEqual(result[2], mode == "cap")
                self.assertNotIn(True, signals_after_reap, "killpg called after wait reaped the leader")
                if mode != "normal":
                    self.assertEqual(signals_after_reap, [False])
                self.assertIsNotNone(children[-1].returncode)
                self.assertTrue(children[-1].stdout.closed)

    def test_pull_once_success_uses_exact_argv_cursor_then_marks_ok(self):
        store = self.store()
        store.ingest("alpha", self.header(), [json.dumps(self.event())], 0, 99.0)
        runner = mock.Mock(return_value=(0, self.reply([self.event(2)], self.header(last=2)), False))
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 102.0)
        order = []
        with mock.patch.object(store, "ingest", wraps=store.ingest) as ingest:
            with mock.patch.object(store, "mark_ok", wraps=store.mark_ok) as mark_ok:
                ingest.side_effect = lambda *args: (order.append("ingest"),
                                                    hub_store.Store.ingest(store, *args))[1]
                mark_ok.side_effect = lambda *args: (order.append("mark_ok"),
                                                     hub_store.Store.mark_ok(store, *args))[1]
                self.assertFalse(puller.pull_once(self.target(), 100.0))
        runner.assert_called_once_with(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ControlMaster=no",
             "-o", "ControlPath=none", "-o", "IdentitiesOnly=yes", "--", "alpha", "read", "1", "5000"],
            timeout=20)
        self.assertEqual(order, ["ingest", "mark_ok"])
        self.assertEqual([event["host_seq"] for event in store.events_since(0, 10)], [1, 2])
        self.assertEqual(self.host(store)["last_seq"], 2)
        self.assertEqual(self.host(store)["last_ok"], 102.0)
        self.assertEqual(json.loads(self.host(store)["offsets_json"]), [5.0])

    def test_pull_once_failure_kinds_never_ingest_or_mark_ok(self):
        cases = [("not initialized", (3, self.reply(), False)),
                 ("refused", (2, self.reply(), False)),
                 ("exit 255", (255, self.reply(), False)),
                 ("exit -9", (-9, self.reply(), False)),
                 ("timeout", TimeoutError()),
                 ("bad header", (0, b"broken\n", False)),
                 ("bad header", (0, b"\xff\n", False)),
                 ("bad header", (0, b"[]\n", False)),
                 ("bad header", (0, self.reply(header=self.header(host_id="beta")), False)),
                 ("bad header", (0, self.reply(header=self.header(v=2)), False))]
        for index, (kind, result) in enumerate(cases):
            with self.subTest(kind=kind, index=index):
                store = hub_store.Store(self.temp / str(index) / "hub.sqlite")
                self.addCleanup(store.db.close)
                runner = mock.Mock(side_effect=result) if isinstance(result, Exception) else mock.Mock(return_value=result)
                puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 102.0)
                with mock.patch.object(store, "mark_ok", wraps=store.mark_ok) as mark_ok:
                    self.assertFalse(puller.pull_once(self.target(), 100.0))
                    mark_ok.assert_not_called()
                self.assertEqual(self.host(store)["last_error"], kind)
                self.assertIsNone(self.host(store)["last_ok"])
                self.assertEqual(json.loads(self.host(store)["offsets_json"]), [])
                self.assertEqual(store.events_since(0, 10), [])

    def test_nonfinite_header_never_changes_previous_success_or_offsets(self):
        store = self.store()
        store.mark_ok("alpha", 90.0, 90.0, 90.0, 86.0)
        for token in (b"NaN", b"Infinity", b"-Infinity", b"1e999"):
            with self.subTest(token=token):
                data = self.reply().replace(b'"now": 96.0', b'"now": ' + token)
                puller = self.module.Puller(store, [self.target()],
                                          lambda argv, timeout: (0, data, False), clock=lambda: 102.0)
                with mock.patch.object(store, "mark_ok") as mark_ok:
                    self.assertFalse(puller.pull_once(self.target(), 100.0))
                    mark_ok.assert_not_called()
                self.assertEqual(self.host(store)["last_error"], "bad header")
                self.assertEqual(self.host(store)["last_ok"], 90.0)
                self.assertEqual(json.loads(self.host(store)["offsets_json"]), [4.0])
                self.assertEqual(store.events_since(0, 10), [])

    def test_capped_reply_ignores_killed_exit_and_discards_partial_line(self):
        store = self.store()
        data = self.reply([self.event(), self.event(2)], self.header(last=3)) + b'{"v":1'
        runner = mock.Mock(side_effect=[(-9, data, True),
                                       (0, self.reply([self.event(3)], self.header(last=3)), False)])
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 100.0)
        self.assertTrue(puller.pull_once(self.target(), 100.0))
        self.assertEqual(self.host(store)["last_seq"], 2)
        self.assertEqual(self.host(store)["last_ok"], 100.0)
        self.assertIsNone(self.host(store)["last_error"])
        self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertEqual(runner.call_args.args[0][-2:], ["2", "5000"])
        self.assertEqual([event["host_seq"] for event in store.events_since(0, 10)], [1, 2, 3])

    def test_six_thousand_event_backlog_is_fully_pulled_in_two_pulls(self):
        store = self.store()
        cursors = []

        def runner(argv, timeout):
            since = int(argv[-2])
            cursors.append(since)
            events = [self.event(seq) for seq in range(since + 1, min(since + 5000, 6000) + 1)]
            return 0, self.reply(events, self.header(last=6000)), False

        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 100.0)
        self.assertTrue(puller.pull_once(self.target(), 100.0))
        self.assertFalse(puller.pull_once(self.target(), 100.0))
        self.assertEqual(cursors, [0, 5000])
        self.assertEqual(self.host(store)["last_seq"], 6000)
        self.assertEqual(len(store.events_since(0, 10000)), 6000)

    def test_tick_backoff_sequence_and_recovery(self):
        store = self.store()
        clock = [100.0]
        runner = mock.Mock(side_effect=[(2, b"", False)] * 7 + [(0, self.reply(), False)])
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: clock[0])
        for calls, delay in enumerate((3, 6, 12, 24, 48, 60, 60, 3), 1):
            self.assertGreaterEqual(puller.tick(clock[0]), 0.5)
            self.finish(puller)
            self.assertEqual(runner.call_count, calls)
            self.assertEqual(puller.tick(clock[0]), delay)
            self.assertEqual(runner.call_count, calls)
            self.assertEqual(puller.tick(clock[0] + delay - 0.1), 0.5)
            self.assertEqual(runner.call_count, calls)
            clock[0] += delay
        self.assertEqual(self.host(store)["last_ok"], clock[0] - 3)

    def test_tick_due_time_is_based_on_completion(self):
        store = self.store()
        clock = [100.0]

        def runner(argv, timeout):
            clock[0] += 10
            return 0, self.reply(), False

        runner = mock.Mock(side_effect=runner)
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: clock[0])
        puller.tick(100.0)
        self.finish(puller)
        self.assertEqual(clock[0], 110.0)
        self.assertEqual(puller.tick(110.0), 3)
        self.assertEqual(puller.tick(112.9), 0.5)
        self.assertEqual(runner.call_count, 1)
        clock[0] = 113.0
        puller.tick(113.0)
        self.finish(puller)
        self.assertEqual(runner.call_count, 2)

    def test_tick_hung_machine_does_not_delay_another_or_start_twice(self):
        store = self.store()
        clock = [100.0]
        entered, release, beta_done = threading.Event(), threading.Event(), threading.Event()
        calls = []

        def runner(argv, timeout):
            name = argv[-4]
            calls.append(name)
            if name == "alpha":
                entered.set()
                if not release.wait(5):
                    raise AssertionError("synthetic blocked pull timed out")
            else:
                beta_done.set()
            return 0, self.reply([self.event(name=name)], self.header(name=name)), False

        puller = self.module.Puller(store, [self.target(), self.target("beta")], runner,
                                  clock=lambda: clock[0])
        try:
            self.assertGreaterEqual(puller.tick(100.0), 0.5)
            self.assertTrue(entered.wait(5))
            self.assertTrue(beta_done.wait(5), "another host waited for the blocked runner")
            self.finish(puller, "beta")
            self.assertEqual(self.host(store, "beta")["last_ok"], 100.0)
            self.assertGreaterEqual(puller.tick(100.0), 0.5)
            clock[0] = 103.0
            self.assertGreaterEqual(puller.tick(103.0), 0.5)
            self.finish(puller, "beta")
            self.assertEqual(calls.count("alpha"), 1)
            self.assertEqual(calls.count("beta"), 2)
            self.assertGreaterEqual(puller.tick(103.0), 0.5)
        finally:
            release.set()
            self.finish(puller)

    def test_tick_repull_is_due_immediately_then_returns_to_interval(self):
        store = self.store()
        runner = mock.Mock(side_effect=[(0, self.reply([self.event()], self.header(last=2)), False),
                                       (0, self.reply([self.event(2)], self.header(last=2)), False)])
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: 100.0)
        puller.tick(100.0)
        self.finish(puller)
        self.assertEqual(runner.call_count, 1)
        self.assertGreaterEqual(puller.tick(100.0), 0.5)
        self.finish(puller)
        self.assertEqual(runner.call_count, 2)
        self.assertEqual(puller.tick(100.0), 3)
        self.assertEqual(runner.call_count, 2)

    def test_unexpected_pull_exception_backs_off_and_recovers(self):
        store = self.store()
        clock = [100.0]
        runner = mock.Mock(side_effect=[RuntimeError("synthetic failure"), (0, self.reply(), False)])
        puller = self.module.Puller(store, [self.target()], runner, clock=lambda: clock[0])
        puller.tick(100.0)
        self.finish(puller)
        self.assertEqual(puller.tick(100.0), 3)
        clock[0] = 103.0
        puller.tick(103.0)
        self.finish(puller)
        self.assertEqual(self.host(store)["last_ok"], 103.0)
        self.assertEqual(puller.tick(103.0), 3)

    def test_run_rolls_up_before_pruning_every_ten_minutes(self):
        store = self.store()
        clock, calls, waits = [0.0], [], []
        puller = self.module.Puller(store, [], mock.Mock(), clock=lambda: clock[0])

        def wait(delay):
            waits.append(delay)
            clock[0] = (599.0, 600.0, 1200.0, 1200.0)[len(waits) - 1]
            return len(waits) == 4

        stop = threading.Event()
        def wake_wait(delay):
            if wait(delay):
                stop.set()
        self.stack.enter_context(mock.patch.object(puller.wake, "wait", side_effect=wake_wait))
        with mock.patch.object(puller, "tick", return_value=0.5) as tick:
            with mock.patch.object(store, "rollup", side_effect=lambda now: calls.append(("rollup", now))):
                with mock.patch.object(store, "prune", side_effect=lambda now: calls.append(("prune", now))):
                    puller.run(stop)
        self.assertEqual(calls, [("rollup", 600.0), ("prune", 600.0),
                                 ("rollup", 1200.0), ("prune", 1200.0)])
        self.assertEqual([call.args[0] for call in tick.call_args_list], [0.0, 599.0, 600.0, 1200.0])
        self.assertEqual(waits, [0.5] * 4)

    def test_run_survives_tick_and_housekeeping_exceptions(self):
        store = self.store()
        clock, waits = [0.0], []
        puller = self.module.Puller(store, [], mock.Mock(), clock=lambda: clock[0])

        def wait(delay):
            waits.append(delay)
            clock[0] += 600
            return len(waits) == 4

        stop = threading.Event()
        def wake_wait(delay):
            if wait(delay):
                stop.set()
        self.stack.enter_context(mock.patch.object(puller.wake, "wait", side_effect=wake_wait))
        with mock.patch.object(puller, "tick", side_effect=[ValueError(), 0.5, 0.5, 0.5]) as tick:
            with mock.patch.object(store, "rollup", side_effect=[RuntimeError(), None, None]) as rollup:
                with mock.patch.object(store, "prune", side_effect=[RuntimeError(), None]) as prune:
                    puller.run(stop)
        self.assertEqual(tick.call_count, 4)
        self.assertEqual(rollup.call_count, 3)
        self.assertEqual(prune.call_count, 2)
        self.assertEqual(waits, [0.5, 0.5, 0.5, 0.5])


if __name__ == "__main__":
    unittest.main()
