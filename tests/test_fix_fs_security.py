"""FS1 regressions with synthetic samples and in-memory HTTP requests only."""
import copy
import contextlib
import io
import json
from html.parser import HTMLParser
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'skill/scripts'))
import build
import hub_store
import live
import snapshot
from tests.registry_isolation import isolated_registry


class Tags(HTMLParser):
    def __init__(self, page):
        super().__init__()
        self.tags = []
        self.feed(page)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


@isolated_registry
class ProcessBoundaryTests(unittest.TestCase):
    def sample(self, procs, ok=True):
        return dict(ok=ok, load=[1, 1, 1], cores=4, mem_total=8192, procs=procs)

    def boundaries(self, procs, ok=True):
        sample = self.sample(procs, ok)
        return (hub_store._data('host.sample', copy.deepcopy(sample), adapter='sampler'),
                snapshot.sane(copy.deepcopy(sample)))

    def test_string_count_cannot_cross_either_sample_boundary_even_when_not_ok(self):
        for ok in (True, False):
            for cleaned in self.boundaries([dict(tool='codex', label='lane-1',
                                                 n='<img src=x onerror=alert(1)>')], ok):
                self.assertEqual(cleaned['procs'], [])

    def test_invalid_process_fields_drop_only_that_group(self):
        good = dict(tool='claude', label='lane-1', state='working', n=2, procs=3,
                    up=30, rss=4096, pids=[7, 8], cpu=12.5, quiet=0.5,
                    act='busy', act_basis='observed', wt='a' * 12)
        bad_fields = {'tool': ['other', [], None], 'label': [7, 'x' * 201],
                      'state': [[], 'x' * 201], 'n': [True, 1.5, '2', -1],
                      'procs': ['3'], 'up': ['30'], 'rss': ['4096'],
                      'pids': [[True], ['7'], 7], 'cpu': ['1'],
                      'quiet': [False], 'act': ['unknown', []],
                      'act_basis': ['unknown', {}]}
        for field, values in bad_fields.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    for cleaned in self.boundaries([dict(good, **{field: value}), good]):
                        self.assertEqual(cleaned['procs'], [good])
        for cleaned in self.boundaries([None, 'legacy', {}, good]):
            self.assertEqual(cleaned['procs'], [good])

    def test_nonfinite_process_numbers_are_refused(self):
        for value in (float('inf'), float('nan'), 10 ** 400):
            sample = self.sample([dict(tool='codex', cpu=value)])
            with self.assertRaises(ValueError):
                hub_store._data('host.sample', copy.deepcopy(sample), adapter='sampler')
            self.assertEqual(snapshot.sane(sample)['procs'], [])

    def test_optional_legacy_fields_and_unavailable_activity_remain_usable(self):
        groups = [dict(tool='codex', label='lane-1'),
                  dict(tool='agy', label='lane-2', act=None, act_basis=None, quiet=None,
                       wt=None, pids=[7])]
        for cleaned in self.boundaries(groups):
            self.assertEqual(cleaned['procs'], groups)
        for value in (None, {}, 'legacy'):
            for cleaned in self.boundaries(value):
                self.assertIsNone(cleaned['procs'])


@isolated_registry
class ClassicPolicyTests(unittest.TestCase):
    def response(self, path):
        handler = live.Handler.__new__(live.Handler)
        handler.path = path + '?k=invented-key'
        handler.headers = {'Host': 'alpha'}
        handler.client_address = ('127.0.0.1', 0)
        handler.rfile, handler.wfile = io.BytesIO(), io.BytesIO()
        handler.send_response = mock.Mock()
        handler.send_error = mock.Mock()
        headers = {}
        handler.send_header = lambda name, value: headers.update({name: value})
        handler.end_headers = lambda: None
        page = build.render({'machines': [], 'metrics': {}}, 'Synthetic')
        with mock.patch.dict(live.STATE, dict(hosts={'alpha'}, key='invented-key', page=page.encode())):
            handler.do_GET()
        handler.send_response.assert_called_once_with(200)
        return headers, handler.wfile.getvalue().decode()

    def test_classic_html_has_fresh_nonce_policy_for_every_script_and_response(self):
        nonces = []
        for path in ('/', '/index.html', '/'):
            headers, page = self.response(path)
            policy = headers.get('Content-Security-Policy', '')
            self.assertIn("default-src 'self'", policy)
            self.assertIn("object-src 'none'", policy)
            self.assertIn("base-uri 'none'", policy)
            self.assertIn("form-action 'none'", policy)
            scripts = [attrs for tag, attrs in Tags(page).tags if tag == 'script']
            self.assertTrue(scripts)
            nonce = scripts[0].get('nonce')
            self.assertTrue(nonce)
            self.assertIn("script-src 'nonce-" + nonce + "'", policy)
            self.assertNotIn('https:', policy)
            self.assertNotIn("'unsafe-inline'", policy.split('script-src', 1)[1].split(';', 1)[0])
            self.assertTrue(all(attrs.get('nonce') == nonce for attrs in scripts))
            self.assertEqual(int(headers['Content-Length']), len(page.encode()))
            nonces.append(nonce)
        self.assertEqual(len(set(nonces)), 3)

    def test_rendered_template_has_only_local_font_resources(self):
        page = build.render({'machines': []}, 'Synthetic')
        links = [attrs for tag, attrs in Tags(page).tags if tag == 'link']
        self.assertFalse([a for a in links if a.get('href', '').startswith(('https:', 'http:', '//'))])
        self.assertNotIn('@import', page)
        self.assertNotIn('@font-face', page)

    def test_lan_startup_does_not_advertise_removed_phone_control(self):
        with contextlib.ExitStack() as stack:
            folder = stack.enter_context(tempfile.TemporaryDirectory())
            stack.enter_context(mock.patch.dict(live.STATE, clear=False))
            stack.enter_context(mock.patch.object(live, 'EVERY', [15.0]))
            stack.enter_context(mock.patch.object(live, 'ACCOUNTS'))
            stack.enter_context(mock.patch.object(sys, 'argv', ['live.py', folder, '--lan']))
            for helper, value in (('lan_ip', ''), ('tailnet_ip', ''), ('tailnet_name', ''),
                                  ('access_key', 'invented-key')):
                stack.enter_context(mock.patch.object(live, helper, return_value=value))
            for helper in ('initialize_hub', 'refresh', 'QuietServer'):
                stack.enter_context(mock.patch.object(live, helper))
            stack.enter_context(mock.patch.object(live.threading, 'Thread'))
            stack.enter_context(mock.patch.object(live.accounts_feed, 'Feed'))
            stack.enter_context(mock.patch('subprocess.run', side_effect=AssertionError('real command')))
            stack.enter_context(mock.patch('subprocess.Popen', side_effect=AssertionError('real command')))
            output = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            self.assertEqual(live.main(), 0)
            self.assertIn('on this computer open http://127.0.0.1:', output.getvalue())
            self.assertNotIn('Open on phone', output.getvalue())
