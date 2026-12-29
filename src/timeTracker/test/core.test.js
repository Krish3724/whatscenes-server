// The rules, run against a real MongoDB replica set. Never point this at a shared database:
//   TIME_TEST_MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0 npm run test:time
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { createCore } from '../core.js';
import { mongoStore } from '../store.js';
import { defaultCategories } from '../defaults.js';
import { crypto } from '../crypto.js';
import { fromInput, HOUR, DAY, addDays, weekStart, periodOf, dayOf } from '../shared/time.js';

const URI = process.env.TIME_TEST_MONGODB_URI || '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URI)) throw new Error('Set TIME_TEST_MONGODB_URI to a MongoDB on this computer.');
const quick = { ...crypto, hash: async p => 'x' + p, verify: async (p, s) => s === 'x' + p };
const at = s => fromInput(s);
const MIN = 60000;
let conn;
test.afterEach(async () => { if (conn) { await conn.dropDatabase(); await conn.close(); conn = null; } });

{
  const setup = async (start = '2026-12-28T09:00') => {
    conn = await mongoose.createConnection(URI, { dbName: 'time_test_' + randomUUID().slice(0, 8) }).asPromise();
    const c = { now: at(start) }, store = mongoStore(conn);
    await store.prepare();
    const core = createCore({ store, crypto: quick, clock: () => c.now });
    await core.seed({ categories: defaultCategories, users: [
      { login: 'rahul', name: 'Rahul', title: 'CEO', role: 'admin', password: 'pw', mustChange: false },
      { login: 'vamsi', name: 'Vamsi', title: 'CTO', role: 'user', password: 'pw', mustChange: false },
      { login: 'new', name: 'New', role: 'user', password: 'pw' }] });
    const as = l => async (n, p) => core.call(await core.userFor((await core.login(l, 'pw')).token), n, p);
    const cat = async n => (await store.get('categories', { name: n })).id;
    const typ = async n => (await store.get('types', { name: n })).id;
    return { c, store, core, cat, typ, as, rahul: as('rahul'), vamsi: as('vamsi') };
  };
  const T = (n, f) => test(n, f);

  T('start, pause, resume, finish adds up', async () => {
    const { c, vamsi, cat } = await setup();
    const { id } = await vamsi('entry.start', { categoryId: await cat('Internal meetings'), title: 'Standup' });
    c.now += 30 * MIN; await vamsi('entry.pause', { id });
    c.now += 60 * MIN; await vamsi('entry.resume', { id });
    c.now += 15 * MIN; await vamsi('entry.finish', { id });
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.equal(s.clocked, 45 * MIN); assert.deepEqual(s.counts, { worked: 1, finished: 1, paused: 0, running: 0 });
  });
  T('parallel tasks: clocked counts an hour once, task time twice', async () => {
    const { c, vamsi, cat, typ } = await setup();
    await vamsi('entry.start', { categoryId: await cat('Internal meetings'), title: 'A' }); await vamsi('entry.start', { categoryId: await cat('Customer'), typeId: await typ('Calls'), title: 'B' });
    c.now += HOUR;
    await vamsi('entry.start', { categoryId: await cat('Personal time') }); // stepping away pauses both
    assert.deepEqual((await vamsi('state')).entries.map(e => e.status).sort(), ['paused', 'paused', 'running']);
    c.now += HOUR;
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.equal(s.clocked, HOUR); assert.equal(s.taskTime, 2 * HOUR); assert.equal(s.overlap, HOUR); assert.equal(s.away, HOUR);
  });
  T('two people working at once are not merged', async () => {
    const { c, vamsi, rahul, cat } = await setup();
    await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); await rahul('entry.start', { categoryId: await cat('Internal meetings') }); c.now += HOUR;
    assert.equal((await rahul('insights', { view: 'week', day: '2026-12-28', userId: 'all' })).clocked, 2 * HOUR);
  });
  T('timer runs across midnight, a week boundary, and days with nobody connected', async () => {
    const { c, vamsi, cat } = await setup('2026-12-27T23:00');
    await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += 2 * HOUR;
    assert.equal((await vamsi('insights', { view: 'week', day: '2026-12-27' })).clocked, HOUR);
    assert.equal((await vamsi('insights', { view: 'week', day: '2026-12-28' })).clocked, HOUR);
    c.now += 3 * DAY; assert.equal((await vamsi('state')).entries[0].status, 'running');
  });
  T('offline actions use the time pressed, are bounded, and can be replayed', async () => {
    const { c, vamsi, cat } = await setup();
    const id = 'offline-entry-1', p = { id, categoryId: await cat('Internal meetings'), title: 'X', at: at('2026-12-28T09:10') };
    c.now = at('2026-12-28T12:00');
    for (let i = 0; i < 2; i++) { await vamsi('entry.start', p); await vamsi('entry.pause', { id, at: at('2026-12-28T10:10') }); }
    assert.equal((await vamsi('insights', { view: 'week', day: '2026-12-28' })).clocked, HOUR);
    await vamsi('entry.resume', { id, at: at('2020-01-01T00:00') }); // cannot rewrite the past
    assert.equal((await vamsi('state')).entries[0].segments[1].started_at, at('2026-12-28T10:10'));
    await vamsi('entry.finish', { id, at: at('2030-01-01T00:00') });
    assert.equal((await vamsi('state')).entries[0].finished_at, c.now);
  });
  T('reports only on Sunday, saved, and frozen', async () => {
    const { c, vamsi, rahul, cat, store } = await setup();
    const { id } = await vamsi('entry.start', { categoryId: await cat('Internal meetings'), title: 'Plan' }); c.now += HOUR; await vamsi('entry.pause', { id });
    await assert.rejects(async () => await vamsi('reports.generate', { week: '2026-12-28' }), /only be generated on a Sunday/);
    c.now = at('2027-01-02T23:59'); await assert.rejects(async () => await rahul('reports.generate', { week: '2026-12-28', userId: 'all' }), /Sunday/);
    c.now = at('2027-01-03T00:00'); assert.equal((await vamsi('reports.list')).canGenerate, true);
    const [rid] = (await vamsi('reports.generate', { week: '2026-12-28' })).ids;
    await assert.rejects(async () => await vamsi('reports.generate', { week: '2027-01-04' }), /already started/);
    await vamsi('entry.finish', { id });
    const r = await vamsi('reports.get', { id: rid });
    assert.equal(r.clocked, HOUR); assert.equal(r.counts.paused, 1); assert.equal(r.tasks[0].title, 'Plan');
    assert.equal((await rahul('reports.generate', { week: '2026-12-28', userId: 'all' })).ids.length, 3);
    assert.equal((await store.all('reports')).length, 3);
    c.now = at('2027-01-04T00:00'); await assert.rejects(async () => await vamsi('reports.generate', { week: '2026-12-28' }), /Sunday/);
  });
  T('a late report describes the week it covers', async () => {
    const { c, vamsi, cat } = await setup();
    const { id } = await vamsi('entry.start', { categoryId: await cat('Internal meetings'), title: 'P' }); c.now += HOUR; await vamsi('entry.pause', { id });
    c.now = at('2027-01-05T10:00'); await vamsi('entry.finish', { id });
    c.now = at('2027-01-10T10:00');
    const [rid] = (await vamsi('reports.generate', { week: '2026-12-28' })).ids;
    assert.equal((await vamsi('reports.get', { id: rid })).counts.paused, 1);
  });
  T('users cannot reach admin features or other people', async () => {
    const { vamsi, rahul, cat, store } = await setup();
    const rid = (await store.get('users', { login: 'rahul' })).id;
    for (const [n, p] of [['team.list'], ['users.create', { login: 'abc', name: 'x' }], ['users.update', { id: rid, role: 'user' }], ['users.resetPassword', { id: rid }],
      ['categories.create', { kind: 'work', name: 'Z' }], ['categories.delete', { id: await cat('Internal meetings') }], ['types.create', { categoryId: await cat('Customer'), name: 'z' }], ['types.delete', { id: 'x' }], ['log.list', {}], ['insights', { view: 'week', day: '2026-12-28', userId: rid }], ['insights', { view: 'week', day: '2026-12-28', userId: 'all' }]])
      await assert.rejects(async () => await vamsi(n, p), e => e.status === 403, n);
    const { id } = await rahul('entry.start', { categoryId: await cat('Internal meetings') });
    for (const n of ['entry.pause', 'entry.finish', 'entry.update', 'entry.reopen', 'entry.resume']) await assert.rejects(async () => await vamsi(n, { id }), e => e.status === 403);
    assert.equal((await vamsi('reports.list')).weeks[0].people.length, 1);
    await assert.rejects(async () => await vamsi('constructor'), e => e.status === 404);
  });
  T('admins: create, promote, reset, deactivate; last admin protected', async () => {
    const { rahul, core, store, vamsi, cat } = await setup();
    const { password } = await rahul('users.create', { login: 'Nisha', name: 'Nisha', role: 'user' });
    const u = await core.userFor((await core.login('nisha', password)).token);
    await assert.rejects(async () => await core.call(u, 'entry.start', { categoryId: await cat('Internal meetings') }), /new password/);
    await core.call(u, 'password.change', { current: password, next: 'longer-secret' });
    assert.ok(await core.login('nisha', 'longer-secret'));
    await assert.rejects(async () => await rahul('users.create', { login: 'nisha', name: 'x' }), /taken/);
    const me = (await store.get('users', { login: 'rahul' })).id, v = (await store.get('users', { login: 'vamsi' })).id;
    await assert.rejects(async () => await rahul('users.update', { id: me, role: 'user' }), /only admin/);
    await rahul('users.update', { id: v, role: 'admin' }); assert.ok(await vamsi('team.list'));
    await vamsi('entry.start', { categoryId: await cat('Internal meetings') });
    await rahul('users.update', { id: v, active: false });
    await assert.rejects(async () => await core.login('vamsi', 'pw'), /deactivated/);
    assert.equal((await store.all('entries', { user_id: v }))[0].status, 'paused');
  });
  T('tracked time is locked: no edit, no delete, no choosing when a day ended', async () => {
    const { c, vamsi, rahul, cat, store } = await setup();
    const { id } = await vamsi('entry.start', { categoryId: await cat('Internal meetings'), title: 'P' }); c.now += HOUR;
    const seg = JSON.stringify(await store.all('segments'));
    await vamsi('entry.update', { id, title: 'Q', segments: [{ start: 0, end: 9e12 }], created_at: 5, status: 'finished' });
    assert.equal(JSON.stringify(await store.all('segments')), seg); assert.equal((await store.get('entries', { id })).title, 'Q'); assert.equal((await store.get('entries', { id })).status, 'running');
    for (const n of ['entry.delete', 'day.update']) for (const who of [vamsi, rahul]) await assert.rejects(async () => await who(n, { id }), e => e.status === 404);
    await assert.rejects(async () => await rahul('entry.update', { id, title: 'x' }), e => e.status === 403); // not even admins
    assert.ok((await rahul('log.list', {})).rows.some(l => /Relabelled P .* as Q/.test(l.text)));
  });
  T('a changed device clock does nothing; late offline actions are marked', async () => {
    const { c, vamsi, cat, store } = await setup();
    await vamsi('day.start'); c.now += 3 * HOUR;
    const a = (await vamsi('entry.start', { id: 'live-start-1', categoryId: await cat('Internal meetings'), at: c.now + 5 * HOUR })).id;
    assert.equal((await store.get('entries', { id: a })).created_at, c.now); assert.equal((await store.get('entries', { id: a })).mark, '');
    await vamsi('entry.finish', { id: a });
    const b = (await vamsi('entry.start', { id: 'late-start-1', categoryId: await cat('Internal meetings'), at: c.now - 30 * DAY })).id;
    const e = await store.get('entries', { id: b }); assert.equal(e.mark, 'offline'); assert.equal(e.created_at, at('2026-12-28T09:00')); // never before the day began
    await vamsi('day.end'); const end = c.now; c.now += 10 * HOUR;
    const d = (await vamsi('entry.start', { id: 'late-start-2', categoryId: await cat('Internal meetings'), at: end - HOUR })).id;
    assert.ok((await store.get('entries', { id: d })).created_at > end); assert.equal((await store.all('days')).length, 2); // cannot reach into a closed day
  });
  T('adding by hand: marked, recent only, no overlap, locked, counted apart', async () => {
    const { c, vamsi, cat, store } = await setup(); const k = await cat('Internal meetings');
    await vamsi('entry.start', { categoryId: k, title: 'Live' }); c.now += HOUR; await vamsi('day.end'); c.now += 5 * HOUR;
    const add = async (a, b) => await vamsi('entry.add', { categoryId: k, title: 'Hand', start: at(a), end: at(b) });
    await assert.rejects(async () => await add('2026-12-28T09:30', '2026-12-28T10:30'), /already being tracked/);
    await assert.rejects(async () => await add('2026-12-26T09:00', '2026-12-26T10:00'), /today and yesterday/);
    await assert.rejects(async () => await add('2026-12-28T14:00', '2026-12-28T16:00'), /future/);
    await assert.rejects(async () => await add('2026-12-27T01:00', '2026-12-27T14:00'), /12 hours/);
    await add('2026-12-28T11:00', '2026-12-28T12:00'); await assert.rejects(async () => await add('2026-12-28T11:00', '2026-12-28T12:00'), /already/);
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.equal(s.checks.manual, HOUR); assert.equal(s.checks.restarts, 1); assert.deepEqual(s.tasks.find(t => t.title === 'Hand').marks, ['manual']); assert.deepEqual(s.tasks.find(t => t.title === 'Live').marks, []);
  });
  T('long unbroken stretches are pointed out', async () => {
    const { c, vamsi, cat } = await setup(); await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += 7 * HOUR;
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' }); assert.equal(s.checks.nonstop, 1); assert.deepEqual(s.tasks[0].marks, ['nonstop']);
  });
  T('thousands of hostile calls never change time already recorded', async () => {
    const { c, core, store, vamsi, cat, typ } = await setup(); let r = 11; const rnd = n => (r = (r * 16807) % 2147483647) % n;
    await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += HOUR; await vamsi('entry.pause', { id: (await store.all('entries'))[0].id });
    const names = ['day.start', 'day.end', 'day.close', 'day.update', 'entry.start', 'entry.pause', 'entry.resume', 'entry.finish', 'entry.reopen', 'entry.update', 'entry.add', 'entry.delete', 'leave.add', 'leave.remove', 'reports.generate', 'users.update', 'segments.update', '__proto__', 'state', 'insights'];
    const weird = [null, undefined, '', 0, -1, NaN, 1e18, [], {}, true, "' OR 1=1 --", '../../x', { $gt: '' }];
    const u = await core.userFor((await core.login('vamsi', 'pw')).token); let ran = 0;
    for (let i = 0; i < 1200; i++) {
      const frozen = (await store.all('segments')).filter(s => s.ended_at != null), es = await store.all('entries'), days = (await store.all('days')).filter(d => d.ended_at != null);
      const t = () => c.now + (rnd(200) - 150) * 20 * MIN, any = v => (rnd(6) === 0 ? weird[rnd(weird.length)] : v);
      const p = { id: any(rnd(3) ? es[rnd(es.length)].id : 'new-id-' + i), at: any(rnd(2) ? t() : undefined), start: any(t()), end: any(t()), ended_at: 1, started_at: 1, user_id: 'x', categoryId: any(rnd(3) ? await cat('Internal meetings') : await cat('Personal time')), typeId: any(null), title: any('T' + rnd(5)), segments: [], from: any('2026-12-30'), to: any('2026-12-30'), week: '2026-12-28', view: 'week', day: '2026-12-28' };
      try { await core.call(u, names[rnd(names.length)], p); ran++; } catch (e) { if (e.status === undefined && !/Only plain values/.test(e.message)) throw e; }
      for (const f of frozen) assert.deepEqual(await store.get('segments', { id: f.id }), f);
      for (const d of days) { const n = (await store.all('days')).find(x => x.started_at <= d.started_at && (x.ended_at ?? Infinity) >= d.ended_at); assert.ok(n, 'a finished day may only be widened by a marked task'); }
      c.now += rnd(40) * MIN;
    }
    assert.ok(ran > 200);
    const w = await store.all('segments'); for (const e of await store.all('entries')) { const l = w.filter(s => s.entry_id === e.id).sort((a, b) => a.started_at - b.started_at); l.forEach((s, i) => { assert.ok(s.started_at <= c.now && (s.ended_at ?? c.now) <= c.now); if (i) assert.ok(s.started_at >= l[i - 1].ended_at); }); }
  });
  T('leave: days, halves, no double marking, failed ranges leave nothing behind', async () => {
    const { vamsi, cat } = await setup();
    await vamsi('leave.add', { categoryId: await cat('Sick leave'), from: '2026-12-30', to: '2026-12-30', half: true });
    await assert.rejects(async () => await vamsi('leave.add', { categoryId: await cat('Casual leave'), from: '2026-12-29', to: '2026-12-31' }), /already/);
    assert.equal((await vamsi('state')).leaves.length, 1);
    await vamsi('leave.add', { categoryId: await cat('Casual leave'), from: '2026-12-30', to: '2026-12-30', half: true });
    assert.equal((await vamsi('insights', { view: 'month', day: '2026-12-01' })).leaveDays, 1);
  });
  T('a day adds up: task + personal + AFK, then off work until the next start', async () => {
    const { c, vamsi, cat } = await setup();
    const day = async d => await vamsi('insights', { view: 'week', day: d });
    await vamsi('day.start'); c.now += 30 * MIN;                                             // AFK 30m
    const { id } = await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += 2 * HOUR;
    await vamsi('entry.start', { categoryId: await cat('Personal time') }); c.now += HOUR;          // pauses the task
    await vamsi('entry.resume', { id }); c.now += HOUR;                                      // ends personal time
    await vamsi('entry.pause', { id }); c.now += 15 * MIN;                                   // AFK 15m
    await vamsi('day.end'); c.now += 14 * HOUR;
    let s = await day('2026-12-28');
    assert.deepEqual([s.clocked, s.away, s.afk, s.off, s.onDay].map(x => x / MIN), [180, 60, 45, 840, 285]);
    await vamsi('day.start'); c.now += HOUR; s = await day('2026-12-28');
    assert.equal(s.off, 14 * HOUR); assert.equal(s.afk, 105 * MIN); assert.equal(s.daysWorked, 2);
    assert.equal(s.byDay[0].work + s.byDay[0].away + s.byDay[0].afk + s.byDay[0].off, 15 * HOUR); // 9am to midnight
  });
  T('ending the day pauses work; ending or starting twice changes nothing', async () => {
    const { c, vamsi, cat, store } = await setup();
    await vamsi('day.start'); await vamsi('day.start'); await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += HOUR;
    await vamsi('day.end'); c.now += HOUR; await vamsi('day.end');
    assert.equal((await store.all('days')).length, 1); assert.equal((await vamsi('state')).entries[0].status, 'paused');
    assert.equal((await vamsi('insights', { view: 'week', day: '2026-12-28' })).clocked, HOUR);
  });
  T('a forgotten task turns AFK into work, and widens the day if needed', async () => {
    const { c, vamsi, cat, store } = await setup();
    await vamsi('day.start'); c.now += 3 * HOUR;
    await vamsi('entry.add', { categoryId: await cat('Internal meetings'), title: 'Forgot', start: at('2026-12-28T10:00'), end: at('2026-12-28T11:00') });
    let s = await vamsi('insights', { view: 'week', day: '2026-12-28' }); assert.equal(s.afk, 2 * HOUR); assert.equal(s.clocked, HOUR);
    await vamsi('entry.add', { categoryId: await cat('Internal meetings'), start: at('2026-12-28T08:30'), end: at('2026-12-28T09:30') });
    assert.equal((await store.all('days')).length, 1); assert.equal((await vamsi('state')).days[0].started_at, at('2026-12-28T08:30'));
    await vamsi('entry.add', { categoryId: await cat('Internal meetings'), start: at('2026-12-27T10:00'), end: at('2026-12-27T11:00') });
    assert.equal((await store.all('days')).length, 2);
  });
  T('a day never ended closes at the last activity, and only then', async () => {
    const { c, vamsi, cat } = await setup();
    await vamsi('day.start'); await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); c.now += 2 * HOUR; await vamsi('entry.pause', { id: (await vamsi('state')).entries[0].id });
    c.now += HOUR; await assert.rejects(async () => await vamsi('day.close', { end: at('2026-12-28T10:00') }), /never ended/);
    c.now = at('2026-12-29T09:00'); await vamsi('day.close', { end: at('2026-12-28T23:00') });
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.equal(s.clocked, 2 * HOUR); assert.equal(s.afk, 0); assert.equal(s.off, 22 * HOUR); assert.equal(s.checks.corrected, 1);
  });
  T('leave is only leave: not off work, never shared with tracked time', async () => {
    const { c, vamsi, cat, store } = await setup();
    await vamsi('day.start'); c.now += HOUR; await vamsi('day.end'); // Mon 10:00
    await assert.rejects(async () => await vamsi('leave.add', { categoryId: await cat('Sick leave'), from: '2026-12-28', to: '2026-12-28' }), /half day/);
    await vamsi('leave.add', { categoryId: await cat('Casual leave'), from: '2026-12-29', to: '2026-12-29' });
    await vamsi('leave.add', { categoryId: await cat('Casual leave'), from: '2026-12-30', to: '2026-12-30', half: true });
    await assert.rejects(async () => await vamsi('entry.add', { categoryId: await cat('Internal meetings'), start: at('2026-12-28T23:00'), end: at('2026-12-28T23:30') }), /future/);
    c.now = at('2026-12-30T00:30');
    await assert.rejects(async () => await vamsi('leave.remove', { id: (await store.get('leaves', { day: '2026-12-29' })).id }), /Past leave/);
    await assert.rejects(async () => await vamsi('entry.add', { categoryId: await cat('Internal meetings'), start: at('2026-12-29T10:00'), end: at('2026-12-29T11:00') }), /marked as leave/);
    c.now = at('2027-01-03T23:59'); await assert.rejects(async () => await vamsi('leave.add', { categoryId: await cat('Sick leave'), from: '2026-12-01', to: '2026-12-01' }), /days back/);
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' }), off = s.byDay.map(d => Math.round(d.off / HOUR));
    assert.deepEqual(off, [14, 0, 12, 24, 24, 24, 24]); assert.equal(s.leaveDays, 1.5); // weekend same as weekdays
    await vamsi('leave.add', { categoryId: await cat('Sick leave'), from: '2027-01-03', to: '2027-01-03' });
    await vamsi('day.start'); assert.equal((await store.all('leaves', { day: '2027-01-03' })).length, 0); // chose to work after all
  });
  T('live status', async () => {
    const { c, vamsi, rahul, cat } = await setup();
    const me = async () => { const p = (await rahul('live')).people.find(x => x.name === 'Vamsi'); return [p.state, p.since]; };
    assert.equal((await me())[0], 'off'); await vamsi('day.start'); const t0 = c.now; c.now += MIN; assert.deepEqual(await me(), ['afk', t0]);
    await vamsi('entry.start', { categoryId: await cat('Internal meetings') }); const t1 = c.now; c.now += MIN; assert.deepEqual(await me(), ['task', t1]);
    const { id } = await vamsi('entry.start', { categoryId: await cat('Personal time') }); const t2 = c.now; c.now += MIN; assert.deepEqual(await me(), ['personal', t2]);
    await vamsi('entry.finish', { id }); assert.deepEqual(await me(), ['afk', c.now]);
    await vamsi('day.end'); assert.equal((await me())[0], 'off');
  });
  T('categories and types: type required, delete keeps history, same name restores', async () => {
    const { c, vamsi, rahul, cat, typ } = await setup();
    await assert.rejects(async () => await vamsi('entry.start', { categoryId: await cat('Customer') }), /task type/);
    await assert.rejects(async () => await vamsi('entry.start', { categoryId: await cat('Customer'), typeId: await typ('Recce') }), /task type/);
    const { id } = await vamsi('entry.start', { categoryId: await cat('Customer'), typeId: await typ('Calls') }); c.now += HOUR; const t = await typ('Calls');
    await rahul('types.delete', { id: t }); await rahul('categories.delete', { id: await cat('Customer') });
    await vamsi('entry.update', { id, categoryId: await cat('Customer'), typeId: t, title: 'Kept' });
    const s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.equal(s.byType[0].name, 'Customer'); assert.equal(s.byType[0].types[0].name, 'Calls'); assert.equal(s.tasks[0].title, 'Kept');
    await assert.rejects(async () => await vamsi('entry.start', { categoryId: await cat('Customer') }), /no longer available/);
    const old = await cat('Customer'); assert.equal((await rahul('categories.create', { kind: 'work', name: 'customer' })).id, old);
  });
  T('Others: the task type is typed, required, shown and counted by what was typed', async () => {
    const { c, core, store, vamsi, rahul, cat, typ } = await setup(); const o = await cat('Others');
    await assert.rejects(async () => vamsi('entry.start', { categoryId: o }), /Enter the task type/);
    await assert.rejects(async () => vamsi('entry.start', { categoryId: o, typeText: { $ne: 1 } }), /Enter the task type/);
    const { id } = await vamsi('entry.start', { categoryId: o, typeText: '  Office   move ' }); c.now += HOUR;
    assert.equal((await rahul('live')).people.find(p => p.name === 'Vamsi').running[0].title, 'Office move');
    await vamsi('entry.finish', { id }); await vamsi('entry.start', { categoryId: o, typeText: 'office move', title: 'Boxes' }); c.now += HOUR; await vamsi('day.end');
    let s = await vamsi('insights', { view: 'week', day: '2026-12-28' });
    assert.deepEqual(s.byType.map(t => [t.name, t.types.length, t.types[0].ms]), [['Others', 1, 2 * HOUR]]); assert.equal(s.tasks[0].type.toLowerCase(), 'office move');
    await vamsi('entry.update', { id, title: '', categoryId: o, typeText: 'Repairs' }); assert.equal((await store.get('entries', { id })).type_text, 'Repairs');
    await vamsi('entry.update', { id, categoryId: await cat('Customer'), typeId: await typ('Calls') });
    const e = await store.get('entries', { id }); assert.equal(e.type_text, ''); assert.equal(e.type_id, await typ('Calls'));
    assert.ok((await rahul('log.list', {})).rows.some(l => /Relabelled Repairs \(Others \/ Repairs\) as Calls/.test(l.text)));
    assert.equal(await core.addOthers(), false);
  });
  T('two taps at the same moment are applied one after the other', async () => {
    const { vamsi, cat, store } = await setup(); const k = await cat('Internal meetings');
    await Promise.all([...Array(5)].map(() => vamsi('day.start')));
    assert.equal((await store.all('days')).length, 1);
    await Promise.all([...Array(4)].map(() => vamsi('entry.start', { id: 'same-tap-1', categoryId: k })));
    assert.equal((await store.all('entries')).length, 1); assert.equal((await store.all('segments')).length, 1);
    const away = await cat('Personal time');
    await Promise.all([vamsi('entry.start', { categoryId: k }), vamsi('entry.start', { categoryId: away }), vamsi('entry.start', { categoryId: k })]);
    const kinds = new Set((await store.all('entries', { status: 'running' })).map(e => e.category_id));
    assert.equal(kinds.size, 1); // never working and away together
  });
  T('two admins cannot both step down at once', async () => {
    const { rahul, vamsi, store } = await setup(); const id = async l => (await store.get('users', { login: l })).id, r = await id('rahul'), v = await id('vamsi');
    await rahul('users.update', { id: v, role: 'admin' });
    const out = await Promise.allSettled([rahul('users.update', { id: r, role: 'user' }), vamsi('users.update', { id: v, role: 'user' })]);
    assert.equal(out.filter(x => x.status === 'fulfilled').length, 1); assert.equal((await store.all('users', { role: 'admin' })).length, 1);
  });
  T('the activity log and lookups are guarded', async () => {
    const { store, core } = await setup();
    await assert.rejects(store.update('log', 'x', { text: 'y' }), /cannot be changed/); await assert.rejects(store.remove('log', {}), /cannot be changed/);
    await assert.rejects(core.login({ $ne: null }, 'pw'), e => e.status === 401);
    await assert.rejects(store.get('users', { login: { $ne: null } }), /plain values/);
  });
}
test('calendar maths', () => {
  assert.equal(weekStart('2027-01-03'), '2026-12-28'); assert.equal(weekStart('2026-12-28'), '2026-12-28');
  assert.deepEqual(periodOf('month', '2026-12-15'), { from: '2026-12-01', to: '2027-01-01' });
  assert.equal(addDays('2028-02-28', 1), '2028-02-29'); assert.equal(dayOf(Date.parse('2026-12-27T18:30:00Z')), '2026-12-28');
});
test('real password hashing', async () => {
  const h = await crypto.hash('abc'); assert.ok(await crypto.verify('abc', h)); assert.ok(!await crypto.verify('abd', h)); assert.ok(!await crypto.verify('abc', null));
});
