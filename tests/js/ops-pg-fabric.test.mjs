import test from 'node:test';
import assert from 'node:assert/strict';
import { fabricGrid, sceneWells } from '../../skill/assets/ops/js/telemetry-draw.js';

const nodes = count => Array.from({ length: count }, (_, i) => ({ id: 'node-' + i }));
const projection = (width, height, sceneWidth, count = 5, letterbox = 0) => sceneWells(nodes(count), {
  left: 24, top: 180, width: sceneWidth, height: sceneWidth * 420 / 800 + letterbox,
}, width, height);
const flatGrid = (w, h) => fabricGrid(w, h, [], 0, true);

test('PG1d wells carry the block projection scale, including letterboxing and fallback', () => {
  for (const [w, h, sw] of [[382, 562, 334], [669, 951, 605], [786, 669, 722], [1440, 900, 946]]) {
    for (const letterbox of [0, 60]) {
      assert.ok(projection(w, h, sw, 5, letterbox).every(well => Math.abs(well.scale - sw / 800) < 1e-12));
    }
  }
  assert.ok(sceneWells(nodes(3), null, 382, 562).every(well => well.scale === 1));
});

test('PG1d narrow router and machine pull never passes the well centre or 80% of the distance', () => {
  const w = 382, h = 562, flat = flatGrid(w, h);
  for (const well of projection(w, h, 334)) for (const machine of [false, true]) {
    // Isolate the machine's smaller mass without adding a nearby router's pull.
    const wells = machine ? [{ x: -1e8, y: -1e8, scale: 1 }, well] : [well];
    const grid = fabricGrid(w, h, wells, 0, true);
    grid.slice(0, 35).forEach((line, row) => line.forEach((p, col) => {
      const dx = well.x * w - flat[row][col].x;
      const moved = p.x - flat[row][col].x;
      assert.ok(Math.abs(moved) <= .8 * Math.abs(dx) + 1e-7, 'in-plane pull stays short of centre');
      assert.ok(dx * (well.x * w - p.x) >= -1e-7, 'point remains on its side of centre');
      const dy = well.y * h - flat[row][col].y, mass = machine ? .45 : 1;
      const sag = mass * 46 / (1 + (dx * dx + dy * dy) / 5200) * well.scale;
      const movedY = p.y - sag - flat[row][col].y;
      assert.ok(Math.hypot(moved, movedY) <= .8 * Math.hypot(dx, dy) + 1e-7, 'radial in-plane displacement is bounded');
      assert.ok(dy * (well.y * h - (p.y - sag)) >= -1e-7, 'in-plane vertical position stays on its side');
    }));
  }
});

test('PG1d narrow fabric keeps adjacent row and column points in order at every animation phase', () => {
  for (const count of [0, 1, 3, 5]) for (const letterbox of [0, 60]) {
    const wells = projection(382, 562, 334, count, letterbox);
    for (const reduced of [true, false]) for (const time of [0, .2, 1, 2, 3, 10, 3600]) {
      const grid = fabricGrid(382, 562, wells, time, reduced);
      grid.forEach((line, i) => line.slice(1).forEach((p, j) => {
        const axis = i < 35 ? 'x' : 'y';
        assert.ok(p[axis] > line[j][axis], `${count} machines, line ${i}, point ${j}, time ${time}, reduced ${reduced}`);
      }));
      // Both triangles in each mesh cell keep their winding: adjoining rows
      // and columns must not fold through one another between sample points.
      const area = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      for (let row = 0; row < 34; row++) for (let col = 0; col < 44; col++) {
        const a = grid[row][col], b = grid[row][col + 1], c = grid[row + 1][col + 1], d = grid[row + 1][col];
        assert.ok(area(a, b, c) > 0 && area(a, c, d) > 0, 'cell keeps its winding');
      }
    }
  }
});

test('PG1d pull, sag and animated ripple amplitudes follow each well projection scale', () => {
  const w = 786, h = 669, base = flatGrid(w, h)[17][15];
  for (const machine of [false, true]) {
    const sample = (scale, time, reduced) => fabricGrid(w, h,
      [...(machine ? [{ x: -1e8, y: -1e8, scale: 1 }] : []), { x: .5, y: .5, scale }], time, reduced)[17][15];
    const full = sample(1, 0, true), half = sample(.5, 0, true);
    for (const axis of ['x', 'y']) assert.ok(Math.abs((half[axis] - base[axis]) * 2 - (full[axis] - base[axis])) < 1e-7, axis);
    const ripple = scale => sample(scale, 1, false).y - sample(scale, 2, false).y;
    assert.ok(Math.abs(ripple(.5) * 2 - ripple(1)) < 1e-7);
    assert.notEqual(ripple(1), 0);
  }
});

// Frozen PG1c equations: compare larger-screen appearance against the unfixed
// deformation, allowing the centre clamp while keeping overall movement close.
function previousGrid(w, h, wells, time, reduced) {
  return flatGrid(w, h).map(line => line.map(p => {
    let { x, y } = p, sag = 0, ripple = 0;
    wells.forEach((well, i) => {
      const mass = i === 0 ? 1 : .45, dx = well.x * w - x, dy = well.y * h - y;
      const d2 = dx * dx + dy * dy, d = Math.sqrt(d2) + .001;
      const pull = mass * 2400 / (d2 / 900 + 40);
      x += dx / d * pull * .9; y += dy / d * pull * .9;
      sag += mass * 46 / (1 + d2 / 5200);
      if (!reduced) ripple += mass * Math.sin(d / 26 - time * 2.4) * Math.exp(-d / 260) * 3.2;
    });
    return { x, y: y + sag + ripple };
  }));
}

test('PG1d larger-screen displacement stays within 6 CSS pixels RMS of PG1c', () => {
  for (const [w, h, sw] of [[786, 669, 722], [1440, 900, 946]]) for (const count of [3, 5]) {
    const wells = projection(w, h, sw, count);
    for (const reduced of [true, false]) for (const time of [0, 1, 10]) {
      const before = previousGrid(w, h, wells, time, reduced).flat();
      const after = fabricGrid(w, h, wells, time, reduced).flat();
      const rms = Math.sqrt(after.reduce((sum, p, i) => sum + (p.x - before[i].x) ** 2 + (p.y - before[i].y) ** 2, 0) / after.length);
      assert.ok(rms < 6, `${w}, ${count} machines: ${rms} CSS px RMS`);
      const errors = after.map((p, i) => Math.hypot(p.x - before[i].x, p.y - before[i].y)).sort((a, b) => a - b);
      assert.ok(errors[Math.floor(errors.length * .95)] < 10, '95% of points stay within 10 CSS pixels');
    }
  }
});
