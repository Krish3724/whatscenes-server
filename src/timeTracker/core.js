// All the rules of the time tracker live here: who may do what, how timers
// behave, when reports can be generated. It knows nothing about HTTP or SQL.
import { dayOf, dayStart, addDays, weekStart, weekday, isDay, periodOf, fDate, fClock, hm, DAY } from './shared/time.js';
import { summarise, presence, taskName, typeOf, STALE_DAY } from './shared/stats.js';

export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (m, s) => { throw new AppError(m, s); };
// Actions that change nothing.
export const READS = new Set(['state', 'live', 'insights', 'reports.list', 'reports.get', 'team.list', 'log.list']);
const SESSION_DAYS = 30;
const BACKDATE_LIMIT = 3 * DAY; // how old an offline action may be when it finally syncs
const LATE = 20000;              // anything newer than this simply counts as now, by the server's clock
const LEAVE_BACK = 7;            // days back that leave can be marked

const text = (v, label, max = 120) => {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!s) fail(`Enter ${label}.`);
  if (s.length > max) fail(`Keep ${label} under ${max} characters.`);
  return s;
};
const loginId = v => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(s)) fail('User IDs are 3 to 30 characters: letters, numbers, dots, dashes or underscores.');
  return s;
};
const pub = u => ({ id: u.id, login: u.login, name: u.name, title: u.title, role: u.role, active: !!u.active, mustChange: u.must_change === 1, givenPassword: u.must_change === 2 });

export function createCore({ store, crypto, clock = () => Date.now() }) {
  const need = async (table, id, label) => await store.get(table, { id: String(id ?? '') }) || fail(`That ${label} no longer exists.`, 404);
  const admin = u => { if (u.role !== 'admin') fail('Only admins can do that.', 403); };
  const withSegments = async list => {
    const segs = {}; for (const s of await store.segmentsFor(list.map(e => e.id))) (segs[s.entry_id] ||= []).push(s);
    return list.map(e => ({ ...e, segments: (segs[e.id] || []).sort((a, b) => a.started_at - b.started_at) }));
  };
  const entriesBetween = async (userId, from, to) => await withSegments((await store.entriesBetween(userId, dayStart(from), dayStart(to))));
  const own = async (u, id) => {
    const e = await need('entries', id, 'task');
    if (e.user_id !== u.id) fail('That task belongs to someone else.', 403);
    return (await withSegments([e]))[0];
  };
  const note = async (uid, message) => await store.insert('log', { id: crypto.uuid(), user_id: uid, at: clock(), text: message });
  const nameOf = async e => taskName(e, await store.get('categories', { id: e.category_id }), typeOf(e, e.type_id && await store.get('types', { id: e.type_id })));
  // When did this action really happen? Always now, by the server's clock, so a changed
  // device clock does nothing. Only an action that arrives late (pressed offline) may use
  // the time it was pressed. It is kept inside bounds and marked "Recorded offline".
  const isLate = at => Number.isFinite(at) && clock() - at > LATE;
  const late = at => (isLate(at) ? 'offline' : '');
  const lateNote = (at, t) => (isLate(at) ? ` (recorded offline, for ${fDate(dayOf(t))} ${fClock(t)})` : '');
  const moment = (at, notBefore = 0) => {
    const now = clock();
    if (!isLate(at)) return now;
    return Math.max(Math.min(at, now), notBefore, now - BACKDATE_LIMIT);
  };
  const lastEvent = e => Math.max(e.created_at, ...e.segments.map(s => s.ended_at ?? s.started_at));
  const closeOpen = async (e, at) => {
    for (const s of e.segments) if (s.ended_at == null) {
      if (at <= s.started_at) await store.remove('segments', { id: s.id });
      else await store.update('segments', s.id, { ended_at: at });
    }
  };
  const summary = async (userId, from, to) => summarise({
    entries: await entriesBetween(userId, from, to), categories: await store.all('categories'),
    types: await store.all('types'), days: await store.all('days', userId ? { user_id: userId } : {}),
    leaves: await store.all('leaves', userId ? { user_id: userId } : {}), from, to, now: clock(),
  });
  const category = async (id, kinds) => {
    const c = await need('categories', id, 'task category');
    if (!c.active || !kinds.includes(c.kind)) fail('That category is no longer available. Pick another.');
    return c;
  };
  const typeFor = async (c, id, keep) => {
    const list = await store.all('types', { category_id: c.id }), t = id && list.find(x => x.id === id);
    if (t && (t.active || t.id === keep)) return t.id;
    if (list.some(x => x.active)) fail('Choose a task type.');
    return null;
  };
  // Either one of the category's types, or, for "Others", whatever was typed.
  const typing = async (c, typeId, typeText, keep) => (c.own_type
    ? { type_id: null, type_text: text(typeText, 'the task type', 60) }
    : { type_id: await typeFor(c, typeId, keep), type_text: '' });
  const label = v => (typeof v === 'string' && v.trim() ? text(v, 'the description', 200) : '');

  // ---- the working day. Invariant: tracked time always sits inside a day.
  const daysOf = async uid => (await store.all('days', { user_id: uid })).sort((a, b) => a.started_at - b.started_at);
  const openDay = async uid => (await daysOf(uid)).find(d => d.ended_at == null);
  // Leave is exclusive: a full day of leave and tracked time cannot share a date.
  const fullLeave = async (uid, day) => { const l = await store.all('leaves', { user_id: uid, day }); return l.reduce((x, y) => x + y.portion, 0) >= 1 ? l : []; };
  const clearLeave = async (uid, at) => { for (const l of await fullLeave(uid, dayOf(at))) await store.remove('leaves', { id: l.id }); }; // starting work ends the leave
  const cover = async (uid, start, end, mark = '') => { // widen, join or create days so [start, end] is inside one
    const hits = (await daysOf(uid)).filter(d => d.started_at <= (end ?? Infinity) && (d.ended_at ?? Infinity) >= start);
    if (!hits.length) {
      if (end == null) await clearLeave(uid, start);
      else if ((await fullLeave(uid, dayOf(start))).length) fail(`${fDate(dayOf(start))} is marked as leave. Remove the leave first.`);
      await store.insert('days', { id: crypto.uuid(), user_id: uid, started_at: start, ended_at: end, mark }); return; }
    const s = Math.min(start, ...hits.map(d => d.started_at));
    const e = end == null || hits.some(d => d.ended_at == null) ? null : Math.max(end, ...hits.map(d => d.ended_at));
    if (hits.length === 1 && hits[0].started_at === s && hits[0].ended_at === e) return;
    for (const d of hits.slice(1)) await store.remove('days', { id: d.id });
    await store.update('days', hits[0].id, { started_at: s, ended_at: e, mark: hits.find(d => d.mark)?.mark || mark });
  };
  // An offline start can never reach back past the current day's start or the last day's end.
  const dayFloor = async uid => { const d = (await daysOf(uid)).at(-1); return !d ? 0 : d.ended_at == null ? d.started_at : d.ended_at + 1; };
  const runningOf = async uid => await withSegments((await store.all('entries', { user_id: uid, status: 'running' })));
  const kindOf = async e => (await store.get('categories', { id: e.category_id }))?.kind;
  const halt = async (e, at) => { // work pauses, personal time ends
    await closeOpen(e, Math.max(at, lastEvent(e)));
    await store.update('entries', e.id, await kindOf(e) === 'work' ? { status: 'paused' } : { status: 'finished', finished_at: Math.max(at, lastEvent(e)) });
  };
  // You are either working (any number of tasks) or away, never both.
  const makeRoom = async (uid, kind, at) => { for (const e of await runningOf(uid)) if (kind !== 'work' || await kindOf(e) !== 'work') await halt(e, at); };
  const activeAdmins = async () => (await store.all('users', { role: 'admin', active: 1 })).length;
  const uniqueName = async (kindGroup, name, exceptId) => {
    if ((await store.all('categories')).some(c => c.id !== exceptId && c.active && (c.kind === 'work') === kindGroup
      && c.name.toLowerCase() === name.toLowerCase())) fail(`"${name}" already exists.`);
  };
  const nextSort = async t => Math.max(0, ...(await store.all(t)).map(c => c.sort)) + 1;
  const range = (e, start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end)) fail('Enter a start and end time.');
    if (end <= start) fail('The end time must be after the start time.');
    if (end > clock() + 1000) fail('Times cannot be in the future.');
  };

  const actions = {
    async 'password.change'(u, { current, next }) {
      if (!await crypto.verify(String(current ?? ''), u.pass)) fail('Your current password is not right.');
      if (typeof next !== 'string' || next.length < 8) fail('Use at least 8 characters for the new password.');
      if (next.length > 200) fail('Use a shorter password.');
      if (next === current) fail('Choose a password different from the current one.');
      if (next.toLowerCase() === u.login) fail('Your password cannot be your user ID.');
      await store.update('users', u.id, { pass: await crypto.hash(next), must_change: 0 });
      for (const s of await store.all('sessions', { user_id: u.id })) if (s.id !== u.sessionId) await store.remove('sessions', { id: s.id });
      await note(u.id, 'Changed their password');
      return {};
    },

    async state(u) {
      const now = clock(), today = dayOf(now), from = weekStart(today);
      if (u.must_change === 1) return { now, user: pub(u), categories: [], types: [], days: [], entries: [], leaves: [], recent: [] };
      const open = await store.openEntries(u.id);
      const week = await store.entriesBetween(u.id, dayStart(from), dayStart(addDays(from, 7)));
      const ids = new Set(week.map(e => e.id));
      const recent = [], seen = new Set();
      for (const e of await store.recentEntries(u.id, 200)) {
        const k = e.type_id + '|' + (e.type_text || '') + '|' + e.category_id + '|' + e.title.toLowerCase();
        if (e.title && !seen.has(k)) { seen.add(k); recent.push({ category_id: e.category_id, type_id: e.type_id, type_text: e.type_text || '', title: e.title }); }
      }
      return {
        now, user: pub(u),
        categories: (await store.all('categories')).map(c => ({ ...c, active: !!c.active })).sort((a, b) => a.sort - b.sort),
        types: (await store.all('types')).map(c => ({ ...c, active: !!c.active })).sort((a, b) => a.sort - b.sort),
        days: (await daysOf(u.id)).filter((d, i, l) => d.ended_at == null || d.ended_at > dayStart(from) || i === l.length - 1 || l[i + 1].started_at > dayStart(from)),
        entries: await withSegments([...week, ...open.filter(e => !ids.has(e.id))]),
        leaves: (await store.all('leaves', { user_id: u.id })).filter(l => l.day >= from).sort((a, b) => (a.day < b.day ? -1 : 1)),
        recent: recent.slice(0, 60),
      };
    },

    // ---- the day ----------------------------------------------------------
    async 'day.start'(u, { at }) {
      if (await openDay(u.id)) return {};
      const last = (await daysOf(u.id)).at(-1);
      const t = moment(at, last ? last.ended_at + 1 : 0); await clearLeave(u.id, t);
      await store.insert('days', { id: crypto.uuid(), user_id: u.id, started_at: t, ended_at: null, mark: late(at) });
      await note(u.id, `Started the day${lateNote(at, t)}`); return {};
    },
    async 'day.end'(u, { at }) {
      const d = await openDay(u.id); if (!d) return {};
      const recent = await withSegments((await store.entriesBetween(u.id, d.started_at, clock() + 1)));
      const t = moment(at, Math.max(d.started_at + 1, ...recent.flatMap(e => e.segments).map(s => s.ended_at ?? s.started_at + 1)));
      for (const e of await runningOf(u.id)) await halt(e, t);
      await store.update('days', d.id, { ended_at: Math.max(t, d.started_at + 1), mark: d.mark || late(at) });
      await note(u.id, `Ended the day${lateNote(at, t)}`); return {};
    },
    // A day that was never ended. Nobody picks a time: it closes at the last recorded activity.
    async 'day.close'(u) {
      const d = await openDay(u.id); if (!d) return {};
      if (clock() - d.started_at < STALE_DAY) fail('This is only for a day that was never ended. Use End day instead.');
      if ((await runningOf(u.id)).length) fail('A task is still running. End the day instead.');
      const seen = (await withSegments((await store.entriesBetween(u.id, d.started_at, clock() + 1)))).flatMap(e => e.segments).map(s => s.ended_at);
      const end = Math.max(d.started_at + 60000, ...seen);
      await store.update('days', d.id, { ended_at: end, mark: 'corrected' });
      await note(u.id, `Closed a day that was never ended, at last activity: ${fDate(dayOf(end))} ${fClock(end)}`); return {};
    },

    // ---- timers ---------------------------------------------------------
    // Tracked time is never editable: no action here, or anywhere, changes or removes it.
    // Safe to repeat: replaying the same action after a dropped connection
    // changes nothing the second time.
    async 'entry.start'(u, { id, categoryId, typeId, typeText, title, at }) {
      if (id != null && !(typeof id === 'string' && /^[\w-]{8,64}$/.test(id))) fail('Could not start that task. Try again.');
      const existing = id && await store.get('entries', { id });
      if (existing) { await own(u, id); return { id }; }
      const c = await category(categoryId, ['work', 'timed']);
      const t = moment(at, await dayFloor(u.id)), eid = id || crypto.uuid();
      const kind = await typing(c, typeId, typeText), name = label(title);
      await makeRoom(u.id, c.kind, t); await cover(u.id, t, null, late(at));
      await store.insert('entries', { id: eid, user_id: u.id, category_id: c.id, ...kind, title: name, status: 'running', created_at: t, finished_at: null, mark: late(at) });
      await store.insert('segments', { id: crypto.uuid(), entry_id: eid, user_id: u.id, started_at: t, ended_at: null });
      await note(u.id, `Started ${await nameOf({ category_id: c.id, ...kind, title: name })}${lateNote(at, t)}`); return { id: eid };
    },
    async 'entry.pause'(u, { id, at }) {
      const e = await own(u, id); if (e.status !== 'running') return {};
      const t = moment(at, lastEvent(e)); await closeOpen(e, t);
      await store.update('entries', id, { status: 'paused', mark: e.mark || late(at) }); await note(u.id, `Paused ${await nameOf(e)}${lateNote(at, t)}`); return {};
    },
    async 'entry.resume'(u, { id, at }) {
      const e = await own(u, id); if (e.status !== 'paused') return {};
      const t = moment(at, Math.max(lastEvent(e), await dayFloor(u.id))); await makeRoom(u.id, await kindOf(e), t); await cover(u.id, t, null, late(at));
      await store.insert('segments', { id: crypto.uuid(), entry_id: id, user_id: u.id, started_at: t, ended_at: null });
      await store.update('entries', id, { status: 'running', mark: e.mark || late(at) }); await note(u.id, `Resumed ${await nameOf(e)}${lateNote(at, t)}`); return {};
    },
    async 'entry.finish'(u, { id, at }) {
      const e = await own(u, id); if (e.status === 'finished') return {};
      const t = moment(at, lastEvent(e)); await closeOpen(e, t);
      await store.update('entries', id, { status: 'finished', finished_at: t, mark: e.mark || (e.status === 'running' ? late(at) : '') });
      await note(u.id, `Finished ${await nameOf(e)}${lateNote(at, t)}`); return {};
    },
    async 'entry.reopen'(u, { id }) {
      const e = await own(u, id); if (e.status !== 'finished') return {};
      await store.update('entries', id, { status: 'paused', finished_at: null }); await note(u.id, `Reopened ${await nameOf(e)}`); return {};
    },
    async 'entry.update'(u, { id, title, categoryId, typeId, typeText }) { // wording and category only, never time
      const e = await own(u, id), patch = {};
      if (title !== undefined) patch.title = label(title);
      if (categoryId !== undefined) {
        const was = await need('categories', e.category_id, 'task category');
        const c = categoryId === was.id ? was : await category(categoryId, [was.kind]);
        patch.category_id = c.id;
        if (c.own_type || c.id !== was.id || (typeId || null) !== e.type_id) Object.assign(patch, await typing(c, typeId, typeText, e.type_id));
      }
      await store.update('entries', id, patch);
      const was = await nameOf(e), path = async x => [(await store.get('categories', { id: x.category_id }))?.name, typeOf(x, x.type_id && await store.get('types', { id: x.type_id }))?.name].filter(Boolean).join(' / '), next = { ...e, ...patch };
      if (was !== await nameOf(next) || await path(e) !== await path(next)) await note(u.id, `Relabelled ${was} (${await path(e)}) as ${await nameOf(next)} (${await path(next)})`);
      return {};
    },
    // A task someone forgot to start. Always marked "Added by hand", cannot overlap tracked
    // time, cannot be changed afterwards, and only covers today and yesterday.
    async 'entry.add'(u, { categoryId, typeId, typeText, title, start, end }) {
      const c = await category(categoryId, ['work', 'timed']); range(null, start, end);
      if (start < dayStart(addDays(dayOf(clock()), -1))) fail('You can only add time for today and yesterday.');
      if (end - start > 12 * 3600000) fail('Add up to 12 hours at a time.');
      let s = Math.floor(start), e = Math.floor(end);
      const near = (await withSegments((await store.entriesBetween(u.id, s, e)))).flatMap(x => x.segments.map(g => ({ x, from: g.started_at, to: g.ended_at ?? Infinity })));
      for (const g of near) if (g.to > s && g.to - s <= 60000) s = g.to; // times are typed to the minute
      for (const g of near) if (g.from < e && e - g.from <= 60000) e = g.from;
      const clash = near.find(g => g.from < e && g.to > s);
      if (clash) fail(`"${await nameOf(clash.x)}" was already being tracked in that time. Choose a time when nothing was running.`);
      if (e - s < 1000) fail('Enter a longer time.');
      const id = crypto.uuid(), kind = await typing(c, typeId, typeText); await cover(u.id, s, e, 'manual');
      await store.insert('entries', { id, user_id: u.id, category_id: c.id, ...kind, title: label(title), status: 'finished', created_at: s, finished_at: e, mark: 'manual' });
      await store.insert('segments', { id: crypto.uuid(), entry_id: id, user_id: u.id, started_at: s, ended_at: e });
      await note(u.id, `Added by hand: ${await nameOf({ category_id: c.id, ...kind, title: label(title) })}, ${hm(e - s)}, ${fDate(dayOf(s))} ${fClock(s)} to ${fClock(e)}`);
      return { id };
    },

    // ---- leave ----------------------------------------------------------
    async 'leave.add'(u, { categoryId, from, to, half }) {
      const c = await category(categoryId, ['leave']);
      if (!isDay(from) || !isDay(to)) fail('Choose the dates for your leave.');
      if (from < addDays(dayOf(clock()), -LEAVE_BACK)) fail(`Leave can be marked up to ${LEAVE_BACK} days back.`);
      if (to < from) fail('The last day must be on or after the first day.');
      if (dayStart(to) - dayStart(from) > 60 * DAY) fail('Mark up to 60 days at a time.');
      const portion = half ? 0.5 : 1, taken = await store.all('leaves', { user_id: u.id });
      let days = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const used = taken.filter(l => l.day === d).reduce((x, l) => x + l.portion, 0);
        if (used + portion > 1) fail(`${fDate(d)} is already marked as leave.`);
        if (used + portion >= 1 && (await daysOf(u.id)).some(x => dayOf(x.started_at) === d)) fail(`You tracked time on ${fDate(d)}, so it cannot be a full day of leave. Mark a half day instead.`);
        await store.insert('leaves', { id: crypto.uuid(), user_id: u.id, category_id: c.id, day: d, portion, created_at: clock() }); days += portion;
      }
      await note(u.id, `Marked ${c.name}: ${fDate(from)}${to === from ? '' : ' to ' + fDate(to)}${half ? ', half day' : ''}`); return { days };
    },
    async 'leave.remove'(u, { id }) {
      const l = await need('leaves', id, 'leave day'); if (l.user_id !== u.id) fail('That leave belongs to someone else.', 403);
      if (l.day < dayOf(clock())) fail('Past leave cannot be removed.');
      await store.remove('leaves', { id: l.id }); await note(u.id, `Removed leave: ${fDate(l.day)}`); return {};
    },

    // ---- insights ---------------------------------------------------------
    async insights(u, { view, day, userId }) {
      if (!['week', 'month', 'year'].includes(view) || !isDay(day)) fail('Choose a week, month or year.');
      let who = u.id;
      if (userId && userId !== u.id) { admin(u); who = userId === 'all' ? null : (await need('users', userId, 'person')).id; }
      const { from, to } = periodOf(view, day);
      const out = await summary(who, from, to);
      out.people = u.role === 'admin' ? (await store.all('users')).map(pub).sort((a, b) => a.name.localeCompare(b.name)) : [];
      out.entries = who === u.id && view !== 'year' ? await entriesBetween(who, from, to) : [];
      return out;
    },

    // ---- weekly reports -----------------------------------------------------
    async 'reports.list'(u) {
      const users = Object.fromEntries((await store.all('users')).map(x => [x.id, x]));
      const rows = await store.all('reports', u.role === 'admin' ? {} : { user_id: u.id });
      const now = clock(), today = dayOf(now), thisWeek = weekStart(today);
      const people = u.role === 'admin' ? Object.values(users).filter(x => x.active || rows.some(r => r.user_id === x.id)) : [u];
      // Weeks someone tracked time (or already has a report for), newest first, plus the current week.
      const weeks = new Map([[thisWeek, []]]);
      for (const p of people) for (const w of await store.activeWeeks(p.id, x => weekStart(dayOf(x)))) if (!weeks.has(w)) weeks.set(w, []);
      for (const r of rows) if (!weeks.has(r.week_start)) weeks.set(r.week_start, []);
      const list = [...weeks.keys()].filter(w => w <= thisWeek).sort().reverse().slice(0, 60).map(w => ({
        week: w, to: addDays(w, 7),
        people: people.map(p => {
          const r = rows.find(x => x.week_start === w && x.user_id === p.id);
          const d = r && JSON.parse(r.data);
          return { userId: p.id, name: p.name, title: p.title, active: !!p.active, reportId: r?.id ?? null, generatedAt: r?.generated_at ?? null, clocked: d?.clocked ?? null, finished: d?.counts.finished ?? null };
        }).filter(p => p.reportId || p.active),
      }));
      return { canGenerate: weekday(today) === 0, thisWeek, nextSunday: addDays(thisWeek, 6), weeks: list };
    },
    async 'reports.generate'(u, { week, userId }) {
      const now = clock(), today = dayOf(now), thisWeek = weekStart(today);
      if (weekday(today) !== 0) fail(`Reports can only be generated on a Sunday. The next one is ${fDate(addDays(thisWeek, 6))}.`);
      if (!isDay(week) || weekStart(week) !== week || week > thisWeek) fail('Choose a week that has already started.');
      let who = [u.id];
      if (userId && userId !== u.id) { admin(u); who = userId === 'all' ? (await store.all('users', { active: 1 })).map(x => x.id) : [(await need('users', userId, 'person')).id]; }
      const ids = [];
      for (const id of who) {
        const p = await store.get('users', { id }), data = await summary(id, week, addDays(week, 7));
        delete data.clockedBy;
        data.person = { name: p.name, title: p.title };
        const old = await store.get('reports', { user_id: id, week_start: week }), rid = old?.id || crypto.uuid();
        const row = { generated_at: now, generated_by: u.name, data: JSON.stringify(data) };
        if (old) await store.update('reports', rid, row); else await store.insert('reports', { id: rid, user_id: id, week_start: week, ...row });
        ids.push(rid);
      }
      await note(u.id, `Generated ${ids.length === 1 ? 'a report' : ids.length + ' reports'} for the week of ${fDate(week)}`); return { ids };
    },
    async 'reports.get'(u, { id }) {
      const r = await need('reports', id, 'report'); if (r.user_id !== u.id) admin(u);
      return { id: r.id, week: r.week_start, generatedAt: r.generated_at, generatedBy: r.generated_by, ...JSON.parse(r.data) };
    },

    // ---- admin ----------------------------------------------------------------
    async live() { // what everyone is on right now. Visible to the whole team, without hours.
      const now = clock(), today = dayOf(now), byId = list => Object.fromEntries(list.map(x => [x.id, x]));
      const cats = byId(await store.all('categories')), types = byId(await store.all('types'));
      const people = await store.all('users', { active: 1 }), allDays = await store.all('days'), leaves = await store.all('leaves', { day: today });
      const openAt = Object.fromEntries(allDays.filter(d => d.ended_at == null).map(d => [d.user_id, d.started_at]));
      const starts = Object.values(openAt);
      const entries = starts.length ? await withSegments(await store.entriesBetween(null, Math.min(...starts), now + 1)) : [];
      return {
        now, people: people.sort((a, b) => a.name.localeCompare(b.name)).map(p => {
          const days = allDays.filter(d => d.user_id === p.id).sort((a, b) => a.started_at - b.started_at), from = openAt[p.id] ?? now;
          const mine = entries.filter(e => e.user_id === p.id && e.segments.some(s => s.ended_at == null || s.ended_at > from));
          const s = presence({ entries: mine, days, kindOf: e => cats[e.category_id]?.kind, now });
          const off = leaves.filter(l => l.user_id === p.id), leave = off.reduce((x, l) => x + l.portion, 0) >= 1 ? off[0] : null;
          return { id: p.id, name: p.name, title: p.title, state: s.state, since: s.since, leave: leave ? cats[leave.category_id]?.name : null,
            running: s.running.map(e => ({ title: taskName(e, cats[e.category_id], typeOf(e, types[e.type_id])), category: cats[e.category_id]?.name })) };
        }),
      };
    },
    async 'team.list'(u) {
      admin(u);
      const now = clock(), today = dayOf(now), wk = weekStart(today), end = addDays(wk, 7);
      const entries = await entriesBetween(null, wk, end), days = await store.all('days'), leaves = await store.all('leaves');
      const categories = await store.all('categories'), types = await store.all('types'), people = await store.all('users');
      return { people: people.sort((a, b) => b.active - a.active || a.name.localeCompare(b.name)).map(p => {
        const own = l => l.filter(x => x.user_id === p.id);
        const total = (from, to) => summarise({ entries: own(entries), categories, types, days: own(days), leaves: own(leaves), from, to, now });
        const d = total(today, addDays(today, 1));
        return { ...pub(p), today: d.clocked, afk: d.afk, week: total(wk, end).clocked };
      }) };
    },
    async 'users.create'(u, { login, name, title, role }) {
      admin(u);
      const row = { login: loginId(login), name: text(name, 'a name', 60), title: title && title.trim() ? text(title, 'a job title', 60) : '', role: role === 'admin' ? 'admin' : 'user' };
      if (await store.get('users', { login: row.login })) fail(`The user ID "${row.login}" is taken. Try another.`);
      const password = crypto.tempPassword();
      await store.insert('users', { id: crypto.uuid(), ...row, active: 1, pass: await crypto.hash(password), must_change: 1, created_at: clock() });
      await note(u.id, `Added ${row.name} (${row.login}) as ${row.role}`); return { login: row.login, name: row.name, password };
    },
    async 'users.update'(u, { id, name, title, role, active }) {
      admin(u); const p = await need('users', id, 'person'), patch = {};
      if (name !== undefined) patch.name = text(name, 'a name', 60);
      if (title !== undefined) patch.title = String(title).trim().slice(0, 60);
      if (role !== undefined) patch.role = role === 'admin' ? 'admin' : 'user';
      if (active !== undefined) patch.active = active ? 1 : 0;
      const losesAdmin = p.role === 'admin' && p.active && (patch.role === 'user' || patch.active === 0);
      if (losesAdmin) for (const a of await store.all('users', { role: 'admin', active: 1 })) await store.lock(a.id); // two admins cannot step down at once
      if (losesAdmin && await activeAdmins() <= 1) fail('This is the only admin. Make someone else an admin first.');
      if (patch.active === 0 && p.id === u.id) fail('You cannot deactivate your own account.');
      await store.update('users', p.id, patch);
      const said = ['name', 'title', 'role', 'active'].filter(k => patch[k] !== undefined && patch[k] !== p[k]).map(k => (k === 'active' ? (patch.active ? 'reactivated' : 'deactivated') : `${k} is now ${patch[k] || 'empty'}`));
      if (said.length) await note(u.id, `Changed ${p.name}: ${said.join(', ')}`);
      if (patch.active === 0) {
        await actions['day.end']({ id: p.id }, {});
        await store.remove('sessions', { user_id: p.id });
      }
      return {};
    },
    async 'users.resetPassword'(u, { id }) {
      admin(u); const p = await need('users', id, 'person'), password = crypto.tempPassword();
      await store.update('users', p.id, { pass: await crypto.hash(password), must_change: 1 });
      await store.remove('sessions', { user_id: p.id }); await note(u.id, `Reset the password of ${p.name}`);
      return { login: p.login, name: p.name, password };
    },
    // Deleting hides it everywhere it could be picked. Time already tracked under it keeps
    // its name, and adding the same name again brings it back.
    async 'categories.create'(u, { kind, name }) {
      admin(u); if (!['work', 'timed', 'leave'].includes(kind)) fail('Choose how this is tracked.');
      const n = text(name, 'a name', 40); await uniqueName(kind === 'work', n);
      const old = (await store.all('categories', { kind, active: 0 })).find(c => c.name.toLowerCase() === n.toLowerCase());
      if (old) { await store.update('categories', old.id, { active: 1, name: n }); await note(u.id, `Added category or tag ${n}`); return { id: old.id }; }
      await note(u.id, `Added category or tag ${n}`);
      const id = crypto.uuid(); await store.insert('categories', { id, kind, name: n, active: 1, sort: await nextSort('categories') });
      return { id };
    },
    async 'categories.rename'(u, { id, name }) {
      admin(u); const c = await need('categories', id, 'category'), n = text(name, 'a name', 40); await uniqueName(c.kind === 'work', n, c.id);
      await store.update('categories', c.id, { name: n }); await note(u.id, `Renamed ${c.name} to ${n}`); return {};
    },
    async 'categories.delete'(u, { id }) { admin(u); const c = await need('categories', id, 'category'); await store.update('categories', c.id, { active: 0 }); await note(u.id, `Deleted ${c.name}`); return {}; },
    async 'types.create'(u, { categoryId, name }) {
      admin(u); const c = await category(categoryId, ['work']), n = text(name, 'a name', 60), all = await store.all('types', { category_id: c.id });
      const old = all.find(t => t.name.toLowerCase() === n.toLowerCase());
      if (old?.active) fail(`"${n}" is already under ${c.name}.`);
      if (old) { await store.update('types', old.id, { active: 1, name: n }); return { id: old.id }; }
      await note(u.id, `Added task type ${n} under ${c.name}`);
      const id = crypto.uuid(); await store.insert('types', { id, category_id: c.id, name: n, active: 1, sort: await nextSort('types') });
      return { id };
    },
    async 'types.delete'(u, { id }) { admin(u); const t = await need('types', id, 'task type'); await store.update('types', t.id, { active: 0 }); await note(u.id, `Deleted task type ${t.name}`); return {}; },
    // Who did what, when. Nothing in the app can change or remove a line of it.
    async 'log.list'(u, { userId, before }) {
      admin(u); const names = Object.fromEntries((await store.all('users')).map(x => [x.id, x.name]));
      return { people: Object.entries(names).map(([id, name]) => ({ id, name })), rows: (await store.recentLog(userId ? String(userId) : null, Number.isFinite(before) ? before : clock() + 1, 100)).map(l => ({ id: l.id, at: l.at, name: names[l.user_id], text: l.text })) };
    },
  };

  return {
    async login(loginRaw, password) {
      const u = await store.get('users', { login: String(loginRaw ?? '').trim().toLowerCase() });
      const ok = await crypto.verify(String(password ?? ''), u?.pass ?? null);
      if (!u || !ok) fail('That user ID and password do not match.', 401);
      if (!u.active) fail('This account has been deactivated. Ask an admin to turn it back on.', 403);
      const token = crypto.token(), now = clock();
      await store.insert('sessions', { id: crypto.fingerprint(token), user_id: u.id, created_at: now, expires_at: now + SESSION_DAYS * DAY });
      return { token, maxAge: SESSION_DAYS * DAY };
    },
    async logout(token) { if (token) await store.remove('sessions', { id: crypto.fingerprint(token) }); },
    async userFor(token) {
      const s = token && await store.get('sessions', { id: crypto.fingerprint(token) });
      if (!s || s.expires_at < clock()) return null;
      const u = await store.get('users', { id: s.user_id });
      return u && u.active ? { ...u, sessionId: s.id } : null;
    },
    async call(user, name, params) {
      if (!Object.hasOwn(actions, name)) fail('Unknown action.', 404);
      if (user.must_change === 1 && !['state', 'password.change'].includes(name)) fail('Choose a new password first.', 403);
      // A change locks the person it is made by, so two taps at the same moment are applied one after the other.
      return store.tx(async () => {
        if (!READS.has(name)) await store.lock(user.id);
        return actions[name](user, params && typeof params === 'object' ? params : {});
      });
    },
    async pruneSessions() { await store.removeExpiredSessions(clock()); },
    async seed({ users, categories }) {
      return store.tx(async () => {
        const made = [];
        if (!(await store.all('users')).length) for (const p of users) {
          const login = loginId(p.login);
          await store.insert('users', { id: crypto.uuid(), login, name: p.name, title: p.title || '', role: p.role, active: 1, pass: await crypto.hash(p.password), must_change: p.mustChange === false ? 0 : p.mustChange === 'later' ? 2 : 1, created_at: clock() });
          made.push(login);
        }
        if (!(await store.all('categories')).length) for (const [i, c] of categories.entries()) {
          const id = crypto.uuid(); await store.insert('categories', { id, kind: c.kind, name: c.name, active: 1, sort: i + 1, own_type: c.ownType ? 1 : 0 });
          for (const [j, name] of (c.types || []).entries()) await store.insert('types', { id: crypto.uuid(), category_id: id, name, active: 1, sort: i * 100 + j });
        }
        return made;
      });
    },
    // For a tracker set up before "Others" existed. Harmless to repeat.
    async addOthers() {
      return store.tx(async () => {
        const all = await store.all('categories', { kind: 'work' }), old = all.find(c => c.name.toLowerCase() === 'others');
        if (old?.own_type && old.active) return false;
        if (old) { await store.update('categories', old.id, { active: 1, own_type: 1 }); return true; }
        const last = Math.max(0, ...all.map(c => c.sort)); // after the other work categories, before personal time
        await store.insert('categories', { id: crypto.uuid(), kind: 'work', name: 'Others', active: 1, sort: last + .5, own_type: 1 });
        return true;
      });
    },
    // Emergency use, if every admin is locked out. See scripts/timeTracker.js.
    async rescue(login) {
      return store.tx(async () => {
        const u = await store.get('users', { login: String(login ?? '').trim().toLowerCase() }); if (!u) fail('No such user ID.', 404);
        const password = crypto.tempPassword();
        await store.update('users', u.id, { pass: await crypto.hash(password), must_change: 1, active: 1 });
        await store.remove('sessions', { user_id: u.id }); await note(u.id, 'Password reset from the server');
        return { login: u.login, password };
      });
    },
  };
}
