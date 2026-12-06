import test from 'node:test';
import assert from 'node:assert/strict';
import * as math from '../../skill/assets/ops/js/holo-math.js';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const vector = (a, b) => a.forEach((v, i) => close(v, b[i]));

test('vector and matrix helpers preserve axes and handle a zero direction', () => {
  assert.equal(typeof math.add, 'function', 'vector helpers are available');
  assert.deepEqual(math.add([1, 2, 3], [4, 5, 6]), [5, 7, 9]);
  assert.deepEqual(math.sub([4, 5, 6], [1, 2, 3]), [3, 3, 3]);
  assert.deepEqual(math.scale([1, 2, 3], 2), [2, 4, 6]);
  assert.equal(math.dot([1, 2, 3], [4, 5, 6]), 32);
  assert.deepEqual(math.cross([1, 0, 0], [0, 1, 0]), [0, 0, 1]);
  vector(math.unit([0, 3, 4]), [0, 0.6, 0.8]);
  assert.deepEqual(math.unit([0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(math.transform([1, 0, 0, 0, 1, 0, 0, 0, 1], [2, 3, 4]), [2, 3, 4]);
});

test('orbit clamps poles and radius, wraps azimuth and copies pan without mutation', () => {
  assert.equal(typeof math.camera, 'function');
  const input = Object.freeze({ azimuth: 0, elevation: 0, radius: 1000, pan: Object.freeze([1, 2, 3]) });
  const c = math.orbit(input, { azimuth: 2 * Math.PI + 0.5, elevation: 100, radius: -2000, pan: [2, 3, 4] });
  close(c.azimuth, 0.5);
  assert.ok(c.elevation < Math.PI / 2 && c.elevation > 1.4);
  assert.ok(c.radius > 0 && c.radius < 1000);
  assert.deepEqual(c.pan, [3, 5, 7]);
  const far = math.camera({ elevation: -100, radius: 1e10 });
  assert.ok(far.elevation > -Math.PI / 2 && far.elevation < -1.4);
  assert.ok(far.radius < 1e10 && far.radius > 1000);
  assert.deepEqual(math.camera({ azimuth: NaN, elevation: Infinity, radius: -Infinity, pan: [NaN, 2, 3] }),
    { ...math.camera(), pan: [0, 2, 3] });
  assert.deepEqual(input.pan, [1, 2, 3]);
});

test('camera rotation projects the target centrally, world up upward, and front points larger', () => {
  assert.equal(typeof math.project, 'function');
  const c = math.camera({ azimuth: 0, elevation: 0, radius: 1000, pan: [0, 0, 0] });
  const view = { width: 800, height: 600, fov: Math.PI / 2, near: 1 };
  vector(math.cameraMatrix(c), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const p = math.project([100, 100, 0], c, view);
  close(p.x, 430); close(p.y, 270); close(p.depth, 1000); close(p.scale, 0.3);
  const front = math.project([100, 0, 500], c, view);
  close(front.x, 460); close(front.depth, 500);
  const turned = math.camera({ azimuth: Math.PI / 2, elevation: 0, radius: 1000, pan: [10, 20, 30] });
  const target = math.project([10, 20, 30], turned, view);
  close(target.x, 400); close(target.y, 300);
  close(math.project([510, 20, 30], turned, view).depth, 500);
  assert.ok(math.project([10, 20, -70], turned, view).x > 400);
  const elevated = math.camera({ azimuth: 0.7, elevation: 0.8 });
  const rows = math.cameraMatrix(elevated);
  rows.forEach(Number.isFinite);
  close(math.dot(rows.slice(0, 3), rows.slice(3, 6)), 0);
  close(Math.hypot(...rows.slice(6, 9)), 1);
});

test('projection rejects points behind the near plane and invalid viewport or point data', () => {
  assert.equal(typeof math.project, 'function');
  const c = { azimuth: 0, elevation: 0, radius: 1000 };
  const view = { width: 800, height: 600, near: 10 };
  for (const p of [[0, 0, 1000], [0, 0, 2000], [0, 0, 995], [NaN, 0, 0]]) assert.equal(math.project(p, c, view), null);
  assert.ok(math.project([0, 0, 990], c, view));
  for (const width of [0, -1, NaN, Infinity]) assert.equal(math.project([0, 0, 0], c, { ...view, width }), null);
});

test('inertia decays with elapsed time independently of frame count, eventually resting', () => {
  assert.equal(typeof math.inertia, 'function');
  const c = math.camera({ azimuth: 0, elevation: 0 });
  const v = Object.freeze({ azimuth: 0.001, elevation: 0.0001 });
  const single = math.inertia(c, v, 32);
  const half = math.inertia(c, v, 16);
  const split = math.inertia(half.camera, half.velocity, 16);
  close(single.camera.azimuth, split.camera.azimuth);
  close(single.camera.elevation, split.camera.elevation);
  close(single.velocity.azimuth, split.velocity.azimuth);
  assert.ok(single.camera.azimuth > 0 && single.camera.azimuth < 0.032);
  assert.ok(single.velocity.azimuth > 0 && single.velocity.azimuth < v.azimuth);
  assert.deepEqual(math.inertia(c, v, -10), { camera: c, velocity: v });
  assert.deepEqual(math.inertia(c, v, NaN), { camera: c, velocity: v });
  const rest = math.inertia(c, v, 100000);
  assert.deepEqual(rest.velocity, { azimuth: 0, elevation: 0 });
  const pole = math.inertia(math.camera({ elevation: 1.45 }), v, 16);
  assert.equal(pole.velocity.elevation, 0, 'do not keep pushing against the pole');
});

test('fly-to eases in and out, takes the short orbit and reaches the exact clamped end state', () => {
  assert.equal(typeof math.flyTo, 'function');
  const a = math.camera({ azimuth: 3, elevation: 0, radius: 1000, pan: [0, 0, 0] });
  const b = math.camera({ azimuth: -3, elevation: 1, radius: 500, pan: [100, 20, -50] });
  assert.deepEqual(math.flyTo(a, b, -1), a);
  assert.deepEqual(math.flyTo(a, b, 1), b);
  assert.deepEqual(math.flyTo(a, b, 2), b);
  assert.deepEqual(math.flyTo(a, b, NaN), a);
  const early = math.flyTo(a, b, 0.1), mid = math.flyTo(a, b, 0.5), late = math.flyTo(a, b, 0.9);
  assert.ok(Math.abs(mid.azimuth) > 3.1, 'cross the wrap boundary, not the whole scene');
  close(mid.radius, 750); vector(mid.pan, [50, 10, -25]);
  assert.ok(1000 - early.radius < 50);
  assert.ok(late.radius - 500 < 50);
  assert.equal(a.radius, 1000);
});

test('hit testing chooses front-most within the target radius, then nearest on equal depth', () => {
  assert.equal(typeof math.hitTest, 'function');
  const nodes = [
    { id: 'back', x: 0, y: 0, depth: 100 },
    { id: 'front', x: 5, y: 0, depth: 10 },
    { id: 'outside', x: 30, y: 0, depth: 1 },
    { id: 'behind', x: 0, y: 0, depth: -1 },
    { id: 'invalid', x: 0, y: NaN, depth: 1 },
  ];
  const before = structuredClone(nodes);
  assert.equal(math.hitTest(nodes, { x: 0, y: 0 }, 10), nodes[1]);
  assert.equal(math.hitTest(nodes.toReversed(), { x: 0, y: 0 }, 10), nodes[1]);
  assert.equal(math.hitTest([{ ...nodes[0], depth: 10 }, nodes[1]], { x: 0, y: 0 }, 10).id, 'back');
  assert.equal(math.hitTest(nodes, { x: 15, y: 0 }, 10), nodes[1], 'radius includes its boundary');
  assert.equal(math.hitTest(nodes, { x: 200, y: 0 }, 10), null);
  assert.equal(math.hitTest([], { x: 0, y: 0 }, 10), null);
  assert.equal(math.hitTest(nodes, { x: NaN, y: 0 }, 10), null);
  assert.equal(math.hitTest(nodes, { x: 0, y: 0 }, -1), null);
  assert.deepEqual(nodes, before);
});

test('LH1b infinite fly-to progress reaches the end while NaN stays at the start', () => {
  const a = { radius: 1000 }, b = { radius: 500 };
  assert.deepEqual(math.flyTo(a, b, Infinity), math.camera(b));
  assert.deepEqual(math.flyTo(a, b, NaN), math.camera(a));
  assert.deepEqual(math.flyTo(a, b, -Infinity), math.camera(a));
});

test('LH1b infinite glide time finishes the integrated movement', () => {
  const c = { azimuth: 0, elevation: 0 }, v = { azimuth: 0.001, elevation: 0.0001 };
  const result = math.inertia(c, v, Infinity);
  assert.deepEqual(result.velocity, { azimuth: 0, elevation: 0 });
  close(result.camera.azimuth, 1 / 6);
  close(result.camera.elevation, 1 / 60);
});

test('LH1b projection clips arithmetic overflow in transformed depth and screen coordinates', () => {
  const max = Number.MAX_VALUE, view = { width: 800, height: 600, fov: 0.01 };
  assert.equal(math.project([-max, -max, -max], { azimuth: Math.PI / 4, elevation: Math.PI / 4 }, view), null);
  assert.equal(math.project([max, 0, 0], { azimuth: 0, elevation: 0, radius: 150 }, view), null);
});

test('LH1b infinite vector components never produce a NaN unit vector', () => {
  assert.deepEqual(math.unit([Infinity, 1, 0]), [0, 0, 0]);
  assert.deepEqual(math.unit([-Infinity, 0, 0]), [0, 0, 0]);
});

for (const absent of [null, undefined]) {
  test(`LH1b camera accepts ${absent}`, () => assert.deepEqual(math.camera(absent), math.camera()));
  test(`LH1b orbit accepts ${absent} delta`, () => assert.deepEqual(math.orbit({}, absent), math.camera()));
  test(`LH1b inertia accepts ${absent} velocity`, () => {
    assert.deepEqual(math.inertia({}, absent, 16), { camera: math.camera(), velocity: { azimuth: 0, elevation: 0 } });
  });
  test(`LH1b project accepts ${absent} camera and viewport`, () => {
    assert.ok(math.project([0, 0, 0], absent, { width: 800, height: 600 }));
    assert.equal(math.project([0, 0, 0], {}, absent), null);
  });
  test(`LH1b hit test accepts ${absent} point and list`, () => {
    assert.equal(math.hitTest([], absent), null);
    assert.equal(math.hitTest(absent, { x: 0, y: 0 }), null);
  });
}

test('LH1b hit test ignores null list entries while keeping a valid target', () => {
  const node = { x: 0, y: 0, depth: 10 };
  assert.equal(math.hitTest([null, undefined, node], { x: 0, y: 0 }), node);
});

test('LH1b pan has finite world limits through camera, orbit and fly-to', () => {
  const c = math.camera({ pan: [1e100, -1e100, 2] });
  assert.deepEqual(c.pan, [2600, -2600, 2]);
  assert.deepEqual(math.orbit(c, { pan: [100, -100, 0] }).pan, c.pan);
  assert.deepEqual(math.flyTo({}, { pan: [1e100, -1e100, 2] }, 1).pan, c.pan);
});

test('LH1b vector helpers accept absent operands as zero without throwing', () => {
  for (const absent of [null, undefined]) {
    for (const fn of [math.add, math.sub, math.cross]) assert.deepEqual(fn(absent, absent), [0, 0, 0]);
    assert.deepEqual(math.scale(absent, absent), [0, 0, 0]);
    assert.deepEqual(math.unit(absent), [0, 0, 0]);
    assert.equal(math.dot(absent, absent), 0);
    assert.deepEqual(math.transform(absent, absent), [0, 0, 0]);
  }
});

test('LH1c unit returns a safe zero vector for non-list operands', () => {
  for (const value of [1, 0, true, false, '3', '123', {}, { 0: 3, length: 1 }, new Set([3])]) {
    assert.deepEqual(math.unit(value), [0, 0, 0]);
  }
});
