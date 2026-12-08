"""FS1b rendered classic pages contain no removed phone controls."""
from html.parser import HTMLParser
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skill/scripts'))
import build


class PageTags(HTMLParser):
    def __init__(self, page):
        super().__init__()
        self.tags = []
        self.feed(page)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


class ClassicPhoneRemovalTests(unittest.TestCase):
    def test_rendered_static_and_live_pages_have_no_phone_button_or_qr_box(self):
        for live in (False, True):
            with self.subTest(live=live):
                page = build.render({'machines': [], 'metrics': {}, 'live': live}, 'Synthetic')
                tags = PageTags(page).tags
                self.assertFalse([attrs for _, attrs in tags
                                  if attrs.get('id') in ('phoneBtn', 'qr', 'qrImg')],
                                 'rendered classic page still contains phone or QR controls')
                self.assertNotIn('Open on phone', page)
                for tag, attrs in tags:
                    if tag in ('script', 'link', 'img', 'iframe'):
                        url = attrs.get('src', attrs.get('href', ''))
                        self.assertFalse(url.startswith(('http:', 'https:', '//')), url)
