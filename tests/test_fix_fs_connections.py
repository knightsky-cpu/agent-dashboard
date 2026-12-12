"""FS1 pre-auth limits; only test-owned loopback sockets may be opened."""
import io
import socket
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skill/scripts'))
import live
from tests.registry_isolation import isolated_registry


@isolated_registry
class ConnectionLimitTests(unittest.TestCase):
    def server(self, handler, listen=False):
        try:
            if listen:
                server = live.QuietServer(('127.0.0.1', 0), handler)
            else:
                with mock.patch.object(socket, 'socket'):
                    server = live.QuietServer(('127.0.0.1', 0), handler, bind_and_activate=False)
        except PermissionError:
            self.skipTest('sandbox denies test-owned loopback listener; lead must rerun')
        self.addCleanup(server.server_close)
        return server

    def test_connections_are_capped_before_any_handler_starts_and_slots_recover(self):
        pending, entered, rejected = [], [], []
        class DeferredThread:
            def __init__(self, target, args):
                self.target, self.args = target, args
            def start(self):
                pending.append(self)
        server = self.server(lambda request, *args: entered.append(request))
        server.shutdown_request = lambda request: rejected.append(request)
        with mock.patch.object(threading, 'Thread', DeferredThread):
            for n in range(100):
                server.process_request(n, ('127.0.0.1', 0))
            self.assertGreater(len(rejected), 0, 'unbounded pre-auth worker creation')
            self.assertEqual(entered, [], 'admission must run before request handling')
            self.assertGreaterEqual(len(pending), 9, 'eight SSE streams need spare capacity')
            self.assertLessEqual(len(pending), 64)
            for worker in pending:
                worker.target(*worker.args)
            self.assertEqual(len(rejected), 100)
            pending.clear()
            server.process_request(101, ('127.0.0.1', 0))
            self.assertEqual(len(pending), 1)
            pending[0].target(*pending[0].args)
            self.assertEqual(entered[-1], 101)

    def test_worker_start_failure_does_not_leak_an_admission_slot(self):
        server = self.server(lambda *args: None)
        with mock.patch.object(threading.Thread, 'start', side_effect=RuntimeError('synthetic')):
            for n in range(100):
                with self.assertRaises(RuntimeError):
                    server.process_request(n, ('127.0.0.1', 0))

    def test_slow_header_bytes_cannot_extend_total_deadline(self):
        done = threading.Event()
        class ShortHeaders(live.Handler):
            header_timeout = 0.12
            timeout = 1
            def finish(self):
                try:
                    super().finish()
                finally:
                    done.set()
        server = self.server(ShortHeaders, listen=True)
        worker = threading.Thread(target=server.handle_request, daemon=True)
        worker.start()
        with socket.create_connection(server.server_address, timeout=1) as client:
            client.sendall(b'GET / HTTP/1.1\r\nX-Slow: ')
            start = time.monotonic()
            for _ in range(12):
                if done.wait(0.03):
                    break
                try:
                    client.sendall(b'x')
                except OSError:
                    break
            self.assertTrue(done.wait(0.05), 'header trickle outlived whole-header deadline')
            self.assertLess(time.monotonic() - start, 0.4)
        worker.join(2)
        self.assertFalse(worker.is_alive())

    def test_trickled_headers_hit_total_deadline_without_a_listener(self):
        clock = [0.0]
        class Trickle:
            def __init__(self):
                self.timeout = None
                self.pending = bytearray(b'GET / HTTP/1.1\r\nX-Slow: ' + b'x' * 100)
            def settimeout(self, value):
                self.timeout = value
            def recv_into(self, target):
                if not self.pending:
                    return 0
                if self.timeout is not None and self.timeout < 0.02:
                    clock[0] += self.timeout
                    raise socket.timeout()
                clock[0] += 0.02
                target[0] = self.pending.pop(0)
                return 1
            def makefile(self, *args):
                owner = self
                class Raw(io.RawIOBase):
                    def readable(self):
                        return True
                    def readinto(self, target):
                        return owner.recv_into(target)
                return io.BufferedReader(Raw())
            def sendall(self, data):
                pass
        class ShortHeaders(live.Handler):
            header_timeout = 0.12
        with mock.patch.object(live.time, 'monotonic', side_effect=lambda: clock[0]):
            ShortHeaders(Trickle(), ('127.0.0.1', 0), object())
        self.assertLessEqual(clock[0], 0.14, 'each fresh byte reset the effective header wait')

    def test_admitted_event_stream_outlives_headers_and_releases_its_sse_slot(self):
        clock = [0.0]
        class MemoryConnection:
            def __init__(self):
                self.pending = bytearray(b'GET /events HTTP/1.1\r\nHost: alpha\r\n\r\n')
                self.output = bytearray()
                self.timeout = None
            def settimeout(self, value):
                self.timeout = value
            def makefile(self, *args):
                return io.BytesIO()
            def recv_into(self, target):
                count = min(len(target), len(self.pending))
                target[:count] = self.pending[:count]
                del self.pending[:count]
                return count
            def sendall(self, data):
                self.output.extend(data)
        class StreamHandler(live.Handler):
            header_timeout = 0.12
            def hub_events(self, store, since):
                self_test.assertIsNone(self._header_reader.deadline)
                clock[0] += 30
                self_test.assertEqual(self.connection.timeout, 10)
                super().hub_events(store, since)
        self_test = self
        connection = MemoryConnection()
        store = mock.Mock()
        store.id_range.return_value = (0, 0)
        store.stream_events_since.return_value = []
        with mock.patch.dict(live.STATE, dict(hosts={'alpha'}, key=None, hub=(store, None))), \
                mock.patch.object(live, 'SSE_CLIENTS', 0), \
                mock.patch.object(live.time, 'monotonic', side_effect=lambda: clock[0]), \
                mock.patch.object(live.time, 'sleep', side_effect=BrokenPipeError):
            StreamHandler(connection, ('127.0.0.1', 0), object())
            self.assertEqual(live.SSE_CLIENTS, 0)
        self.assertIn(b'200 OK', connection.output)
        self.assertIn(b'text/event-stream', connection.output)
        self.assertIn(b'retry: 3000', connection.output)

    def test_handler_exception_releases_connection_slots(self):
        def broken(*args):
            raise ValueError('synthetic')
        server = self.server(broken)
        finished = []
        server.shutdown_request = lambda request: finished.append(request)
        server.handle_error = lambda *args: None
        class ImmediateThread:
            def __init__(self, target, args):
                self.target, self.args = target, args
            def start(self):
                self.target(*self.args)
        with mock.patch.object(threading, 'Thread', ImmediateThread):
            for n in range(100):
                server.process_request(n, ('127.0.0.1', 0))
        self.assertEqual(finished, list(range(100)))
