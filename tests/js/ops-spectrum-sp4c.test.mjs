// Invented events, clocks and machines only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { initial, reduce, ACTIVITY_KINDS } from '../../skill/assets/ops/js/store.js';
import { recording } from './pipeline-views-fixture.mjs';
const NOW = 3600000;
const state = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
  hostMap: { wire: 'alpha', other: 'alpha', unknown: null }, hosts: { alpha: { offset: 2 } } });
const event = (id, kind = 'tool.start', ts = 3595, ingest = 3599, wire = 'wire') => ({ id, kind, host_id: wire, ts, ts_ingest: ingest, data: {} });
const history = (s, events, now = NOW) => reduce(s, { type: 'history', body: { events }, now });
const scene = (s, now = NOW, reduced = false) => sp.layoutSpectrum(sp.buildLiveSpectrum(s, now), 1440, 900, now, reduced);
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-10, `${a} != ${b}`);

test('SP4c timestamps use snapshot offset, clamp both ends and fall back for missing values', () => {
  const s = history(state(), [event(1), event(2, 'tool.end', 3500), event(3, 'turn.start', 4000), event(4, 'turn.end', null)]);
  assert.deepEqual(s.streamActivity.wire, [[3589,'tool.end',2], [3597,'tool.start',1], [3599,'turn.start',3], [3599,'turn.end',4]]);
  const missing = state(); missing.hosts.alpha.offset = null;
  assert.deepEqual(history(missing, [event(1)]).streamActivity.wire, [[3599,'tool.start',1]]);
  assert.equal(history(state(), [event(1,'tool.start',3595,null)]).streamActivity.wire, undefined);
});
test('SP4c retains 100 seconds by corrected hub time, dedupes beyond log and caps newest 600 per wire', () => {
  let s = state(); s.hosts.alpha.offset = 0;
  const events = Array.from({ length: 650 }, (_,i) => event(i+1, 'tool.start', 3590+i/1000,3599));
  s = history(s, [event(0,'tool.end',3499,3500), ...events]);
  assert.equal(s.streamActivity.wire.length,600); assert.equal(s.streamActivity.wire[0][2],51);
  assert.deepEqual(history(s, events).streamActivity, s.streamActivity);
  assert.ok(s.log.length <= 400);
  s = history(s, [event(651,'session.start',3500,3500,'other'),event(652,'tool.start',3599,3599,'unknown')]);
  assert.deepEqual(s.streamActivity.other,[[3500,'session.start',651]]);
  assert.equal(s.streamActivity.unknown, undefined, 'unmapped machines do not feed live channels');
  assert.equal(reduce(s,{ type:'error',what:'history',now:NOW+1 }).streamActivity.other,undefined);
  s.hubOffset = -100000;
  assert.equal(reduce(s,{type:'error',what:'history',now:NOW+100000}).streamActivity.wire.length,600);
  assert.deepEqual(reduce(s,{type:'reset',now:NOW}).streamActivity,{});
  assert.deepEqual(reduce(s,{type:'error',what:'history',now:NOW+201000}).streamActivity,{});
  const phone = reduce(s,{type:'live',now:NOW,body:{machines:[{id:'alpha',presence:{}}]}});
  assert.deepEqual(phone.streamActivity,{});
});
test('SP4c raised cosine is smooth, six seconds wide and additive; shared height floor is four', () => {
  assert.equal(sp.LIVE_WAVE_FLOOR,4);
  for (const t of [-4,-3,3,4]) close(sp.waveKernel(t),0);
  close(sp.waveKernel(0),1); close(sp.waveKernel(1.5),.5);
  close(sp.waveValue([[10,'tool.start',1],[11,'tool.end',2]],10.5),2*sp.waveKernel(.5));
  close(sp.liveWaveHeight(0,1),.075); close(sp.liveWaveHeight(1,1),.30625);
  close(sp.liveWaveHeight(2,4),.5375); close(sp.liveWaveHeight(40,40),1);
  close(sp.ridgeHeight(3,3),1);
  const s=state(); s.streamActivity.wire=[[3590,'tool.start',1],[3591,'tool.end',2]];
  close(sp.buildLiveSpectrum(s,NOW).peak,2*sp.waveKernel(.5));
});
test('SP4c sampled continuous curve uses at least quarter seconds, distinct crests and quiet valleys', () => {
  const s=state(); s.streamActivity.wire=[[3580,'tool.start',1],[3590,'tool.end',2]];
  const ridge=scene(s).ridges[0]; assert.ok(ridge.crest.length>=361);
  for(let i=1;i<ridge.crest.length;i++) assert.ok(ridge.crest[i].at-ridge.crest[i-1].at<=.25000001);
  const nearest=t=>ridge.crest.reduce((a,b)=>Math.abs(a.at-t)<Math.abs(b.at-t)?a:b);
  close(nearest(3580).events,.30625); close(nearest(3590).events,.30625); close(nearest(3585).events,.075);
  const quiet=scene(state()).ridges[0]; assert.ok(quiet.crest.every(p=>p.events===.075));
});
test('SP4c every activity kind feeds the wave; only starts plot once, at their own time and wave height', () => {
  const s=state(); s.streamActivity.wire=ACTIVITY_KINDS.map((k,i)=>[3590+i/100,k,i+1]);
  s.streamActivity.other=[[3590.5,'session.start',99]];
  const m=sp.buildLiveSpectrum(s,NOW), r=scene(s).ridges[0];
  assert.equal(m.rows[0].events.length,ACTIVITY_KINDS.length+1);
  assert.deepEqual(r.points.map(p=>p.id),[99,12,6]);
  for(const p of r.points) {
    close(p.events,sp.liveWaveHeight(sp.waveValue(m.rows[0].events,p.at),m.peak));
    assert.ok(p.x>r.crest[0].x && p.x<r.crest.at(-1).x);
    const only=state(); only.streamActivity.wire=[[p.at,'session.start',p.id]];
    const point=scene(only).ridges[0].points[0];
    const crest=scene(only).ridges[0].crest;
    assert.ok(point.y<point.baseY);
    assert.equal(crest.length,r.crest.length);
  }
  s.streamActivity.wire=Array.from({length:50},(_,i)=>[3550+i/2,'session.start',i]); s.streamActivity.other=[];
  assert.deepEqual(scene(s).ridges[0].points.map(p=>p.id),Array.from({length:40},(_,i)=>49-i));
  s.streamActivity.wire=[]; s.streamBusy={wire:[[3599,8,3599]]};
  assert.equal(scene(s).ridges[0].points.length,0); assert.ok(scene(s).ridges[0].crest.every(p=>p.events===.075));
  assert.equal(scene(s).sparks,undefined);
});
test('SP4c one start enters at TIME and moves once across the full width, continuously through rollover', () => {
  const s=state(); s.streamActivity.wire=[[3599,'session.start',7]];
  const at=t=>scene(s,t).ridges[0];
  const a=at(NOW), b=at(NOW+1), halfway=at(NOW+44000), end=at(NOW+89000);
  assert.equal(a.points.length,1); assert.equal(b.points.length,1);
  assert.ok(a.points[0].x>a.crest.at(-9).x,'TIME is the right edge');
  assert.ok(b.points[0].x<a.points[0].x && a.points[0].x-b.points[0].x<1);
  assert.ok(halfway.points[0].x<a.points[0].x && end.points[0].x<halfway.points[0].x);
  close(end.points[0].x,end.crest[0].x); assert.equal(at(NOW+89001).points.length,0);
  const before=at(NOW+999).points[0], after=at(NOW+1000).points[0];
  assert.equal(before.phase,after.phase); assert.ok(before.x-after.x>0 && before.x-after.x<1);
});
test('SP4c stale wave and plots stop exactly at staleSince and retain dimming', () => {
  const s=state(); s.streamActivity.wire=[[3594,'session.start',1],[3598,'subagent.start',2]];
  s.hosts.alpha={stale:true,staleSince:3596};
  const r=scene(s).ridges[0]; assert.equal(r.opacity,.3); assert.deepEqual(r.points.map(p=>p.id),[1]);
  assert.ok(r.crest.filter(p=>p.at>3596).every(p=>p.events===null && p.y===p.baseY));
  s.hosts.alpha.staleSince=null; assert.ok(scene(s).ridges[0].crest.every(p=>p.events===null));
});
test('SP4c live arrivals fade over 300ms; plots twinkle independently in 1.6s and reduced frames do not', () => {
  const s=reduce(state(),{type:'event',id:1,kind:'session.start',now:NOW,env:event(1,'session.start',3597,3600)});
  const m=sp.buildLiveSpectrum(s,NOW);
  const at=(t,reduced=false)=>sp.layoutSpectrum(m,1440,900,NOW+t,reduced,NOW+t);
  close(at(0).ridges[0].points[0].fade,0); close(at(150).ridges[0].points[0].fade,.5); close(at(300).ridges[0].points[0].fade,1);
  assert.ok(at(0).ridges[0].crest.every(p=>p.events===.075));
  const r=at(1000).ridges[0]; assert.ok(r.crest.some(p=>p.events>.075));
  for(const t of [1000,1200,1400,1800,2600]) { const p=at(t).ridges[0].points[0]; assert.ok(p.strength>=.55 && p.strength<=1); }
  close(at(1000).ridges[0].points[0].strength,at(2600).ridges[0].points[0].strength);
  const still=at(1000,true); assert.equal(still.ridges[0].points[0].strength,1); assert.equal(still.ridges[0].points[0].fade,1);
  const rec=recording(); sp.drawSpectrum(rec.g,m,still,NOW+1000,true,null);
  assert.ok(rec.calls.some(c=>c.op==='arc' && c.alpha===1));
  const two=state(); two.streamActivity.wire=[[3590,'session.start',1],[3590,'subagent.start',2]];
  const ps=scene(two).ridges[0].points; assert.notEqual(ps[0].phase,ps[1].phase); assert.notEqual(ps[0].strength,ps[1].strength);
});

// Two wire clocks can map to the same machine; neither may borrow the other's offset.
test('SP4c uses each wire snapshot offset independently, and drops a removed offset', () => {
  let s=reduce(state(),{type:'snapshot',now:NOW,body:{store_id:'store-a',last_id:0,hosts:{
    wire:{machine_id:'alpha',offset_s:2},other:{machine_id:'alpha',offset_s:-2}}}});
  s=history(s,[event(1,'tool.start',3595,3599),event(2,'tool.end',3595,3599,'other')]);
  assert.deepEqual(s.streamActivity.wire,[[3597,'tool.start',1]]);
  assert.deepEqual(s.streamActivity.other,[[3593,'tool.end',2]]);
  s=reduce(s,{type:'snapshot',now:NOW,body:{store_id:'store-a',last_id:2,hosts:{wire:{machine_id:'alpha'}}}});
  s=history(s,[event(3,'turn.end',3595,3599)]);
  assert.deepEqual(s.streamActivity.wire.at(-1),[3599,'turn.end',3]);
});

test('SP4c reduced still frames put the TIME edge at exact hub now, including fractional starts', () => {
  const s = state(); s.streamActivity.wire = [[3600.25,'session.start',1]];
  const r = scene(s,3600500,true).ridges[0];
  assert.equal(r.crest.at(-1).at,3600.5);
  assert.equal(r.points.length,1);
  assert.equal(r.points[0].at,3600.25); assert.equal(r.points[0].strength,1);
});
