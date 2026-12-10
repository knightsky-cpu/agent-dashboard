import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBoard, layoutBoard, drawBoard } from '../../skill/assets/ops/js/board.js';
import { recording } from './pipeline-views-fixture.mjs';

// Invented agents; both active statuses contribute to the phone fallback count.
const state = () => ({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff',
  agents: ['busy', 'wait', 'idle', 'off'].map((status, i) => ({ name: 'lane-' + i, kind: 'codex', status, procs: [] })),
  unrecorded: [] }], hosts: { alpha: {} }, log: [], pulses: [] });

// Catch unconditional full/short forms, viewport-only decisions, a wrong font,
// and truncation at the exact measured fit boundary.
for (const { name, width, glyph, fullWidth, expected } of [
  { name: 'wide', width: 1440, glyph: 6.6, expected: '2 · 2 idle/off' },
  { name: 'phone', width: 382, glyph: 6.6, expected: '2 active' },
  { name: 'phone with narrower glyphs', width: 382, glyph: 5, expected: '2 · 2 idle/off' },
  { name: 'wide with wider glyphs', width: 1440, glyph: 14, expected: '2 active' },
  { name: 'exact fit', width: 382, glyph: 6.6, fullWidth: 76, expected: '2 · 2 idle/off' },
  { name: 'just over budget', width: 382, glyph: 6.6, fullWidth: 76.01, expected: '2 active' },
]) test(`IO1b ${name} draws the complete measured row count without an ellipsis`, () => {
  const model = buildBoard(state(), 3600000), geometry = layoutBoard(model, width, 562), rec = recording();
  rec.g.measureText = value => {
    const size = Number(/(\d+)px/.exec(rec.g.font)[1]);
    const measured = value === '2 · 2 idle/off' && fullWidth !== undefined ? fullWidth : String(value).length * glyph;
    return { width: measured * size / 12 };
  };
  drawBoard(rec.g, model, geometry, 3600000, true);
  const row = geometry.rows[0], x = row.x + 8, y = row.y + row.h / 2 + 6;
  const counts = rec.calls.filter(c => c.op === 'text' && c.x === x && c.y === y);
  assert.deepEqual(counts.map(c => c.text), [expected]);
  assert.equal(counts[0].text.includes('…'), false);
  assert.equal(counts[0].font, '12px ui-monospace, monospace');
});
