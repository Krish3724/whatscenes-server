// Every number shown anywhere (Today, Insights, Reports) comes from here.
//
//   clocked  = real time on the clock doing work. Two tasks running side by side
//              for one hour count as ONE hour.
//   taskTime = the sum of time on each task. The same hour counts as TWO.
//   overlap  = taskTime - clocked.
//   day      = from Start day to End day.
//   afk      = inside a day, with no task and no personal time running.
//   off      = from End day to the next Start day, except time marked as leave.
//   leave    = marked days. A full day replaces all of that day's off work, a half day 12 hours of it.
// Every moment has exactly one of these marks. Saturday and Sunday are ordinary days.
// AFK and off work are never stored. They are whatever is left over, so adding a
// forgotten task shrinks AFK by itself.
import { dayOf, dayStart, addDays, DAY } from './time.js';

export const NONSTOP = 6 * 3600000;    // one stretch this long without a pause gets pointed out
export const STALE_DAY = 14 * 3600000; // a day open this long was probably never ended

export const segEnd = (s, now) => (s.ended_at == null ? now : s.ended_at);
export const entryMs = (e, now, from = -Infinity, to = Infinity) => e.segments.reduce((sum, s) =>
  sum + Math.max(0, Math.min(segEnd(s, now), to) - Math.max(s.started_at, from)), 0);

// What an entry's status was at a moment in time (reports for a past week must
// describe that week, not today).
export function statusAt(e, at) {
  if (e.status === 'finished' && e.finished_at <= at) return 'finished';
  return e.segments.some(s => s.started_at < at && (s.ended_at == null || s.ended_at >= at)) ? 'running' : 'paused';
}


export function merge(list) {
  const out = [];
  for (const [s, e] of list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const l = out.at(-1); if (l && s <= l[1]) l[1] = Math.max(l[1], e); else out.push([s, e]);
  }
  return out;
}
export function subtract(list, cut) { // both merged
  const out = [];
  for (let [s, e] of list) {
    for (const [a, b] of cut) { if (b <= s || a >= e) continue; if (a > s) out.push([s, a]); s = Math.max(s, b); if (s >= e) break; }
    if (s < e) out.push([s, e]);
  }
  return out;
}
const clip = (list, a, b) => list.map(([s, e]) => [Math.max(s, a), Math.min(e, b)]).filter(([s, e]) => e > s);
const total = list => list.reduce((x, [s, e]) => x + e - s, 0);
const segs = (entries, now) => entries.flatMap(e => e.segments.map(s => [s.started_at, segEnd(s, now)]));
const spans = (days, now) => merge(days.map(d => [d.started_at, d.ended_at ?? now]));

export const afkIn = (entries, days, now) => subtract(spans(days, now), merge(segs(entries, now)));
export function offIn(days, now) {
  const m = spans(days, now), out = m.slice(1).map((x, i) => [m[i][1], x[0]]);
  if (m.length && days.every(d => d.ended_at != null)) out.push([m.at(-1)[1], now]);
  return out.filter(([s, e]) => e > s);
}

// What someone is on right now: 'task', 'personal', 'afk' or 'off', and since when.
export function presence({ entries, days, kindOf, now }) {
  const open = days.find(d => d.ended_at == null);
  if (!open) return { state: 'off', since: days.length ? Math.max(...days.map(d => d.ended_at)) : null, running: [] };
  const running = entries.filter(e => e.status === 'running'), away = running.filter(e => kindOf(e) !== 'work');
  if (away.length) return { state: 'personal', since: away[0].segments.at(-1).started_at, running: away };
  if (running.length) {
    const m = merge(segs(entries.filter(e => kindOf(e) === 'work'), now + 1));
    return { state: 'task', since: m.at(-1)[0], running };
  }
  return { state: 'afk', since: Math.max(open.started_at, ...segs(entries, now).map(x => x[1])), running: [] };
}

// A category marked own_type ("Others") has no list of types: people type theirs, and it is kept on the entry.
export const typeOf = (e, type) => type || (e.type_text ? { id: 'own:' + e.type_text.toLowerCase(), name: e.type_text } : undefined);
export const taskName = (e, cat, type) => e.title || type?.name || cat?.name || 'Task';

export function summarise({ entries, categories, types = [], leaves, days: spansIn = [], from, to, now }) {
  const a = dayStart(from), b = Math.min(dayStart(to), now);
  const cat = Object.fromEntries(categories.map(c => [c.id, c])), typ = Object.fromEntries(types.map(t => [t.id, t]));
  const dates = []; for (let d = from; d < to; d = addDays(d, 1)) dates.push(d);
  const users = {}, person = id => (users[id] ||= { work: [], away: [], days: [] });
  const checks = { manual: 0, offline: 0, nonstop: 0, restarts: 0, corrected: 0, offlineDays: 0 };
  const tasks = new Map(), byCat = new Map();
  for (const d of spansIn) person(d.user_id).days.push(d);

  for (const e of entries) {
    const c = cat[e.category_id], t = typeOf(e, typ[e.type_id]); if (!c) continue;
    const ms = entryMs(e, now, a, b); if (ms <= 0) continue;
    const isWork = c.kind === 'work';
    person(e.user_id)[isWork ? 'work' : 'away'].push(...clip(segs([e], now), a, b));
    const g = byCat.get(c.id) || { id: c.id, name: c.name, kind: c.kind, ms: 0, types: new Map() };
    g.ms += ms; byCat.set(c.id, g);
    if (!isWork) continue;
    if (t) { const x = g.types.get(t.id) || { id: t.id, name: t.name, ms: 0 }; x.ms += ms; g.types.set(t.id, x); }
    const title = taskName(e, c, t), key = `${e.user_id}|${c.id}|${t?.id}|${title.trim().toLowerCase()}`;
    const last = Math.max(...e.segments.filter(s => s.started_at < b).map(s => s.started_at)), st = statusAt(e, b);
    const k = tasks.get(key) || { title, category: c.name, type: t?.name || '', user_id: e.user_id, ms: 0, last: -1, marks: [] };
    k.ms += ms;
    const flag = m => { if (!k.marks.includes(m)) k.marks.push(m); };
    if (e.mark) { flag(e.mark); checks[e.mark] += ms; }
    const long = e.segments.filter(x => segEnd(x, now) - x.started_at >= NONSTOP && x.started_at < b && segEnd(x, now) > a).length;
    if (long) { flag('nonstop'); checks.nonstop += long; }
    if (last > k.last) { k.last = last; k.status = st; k.title = title; }
    if (st === 'running') k.running = true;
    tasks.set(key, k);
  }

  const byDay = dates.map(day => ({ day, work: 0, away: 0, afk: 0, off: 0, leave: leaves.filter(l => l.day === day && cat[l.category_id]).reduce((x, l) => x + l.portion, 0), started: null, ended: null, starts: 0, marks: [] }));
  const clockedBy = {};
  for (const [id, u] of Object.entries(users)) {
    const work = merge(u.work), busy = merge([...u.work, ...u.away]), away = subtract(busy, work);
    const on = merge([...clip(spans(u.days, now), a, b), ...busy]), afk = subtract(on, busy), off = clip(offIn(u.days, now), a, b);
    if (total(work)) clockedBy[id] = total(work);
    for (const d of byDay) {
      const x = dayStart(d.day), y = dayStart(addDays(d.day, 1));
      d.work += total(clip(work, x, y)); d.away += total(clip(away, x, y)); d.afk += total(clip(afk, x, y)); 
      const marked = leaves.filter(l => l.day === d.day && (l.user_id ?? id) === id && cat[l.category_id]).reduce((q, l) => q + l.portion, 0);
      d.off += Math.max(0, total(clip(off, x, y)) - marked * DAY);
      for (const s of u.days) if (dayOf(s.started_at) === d.day && s.started_at < b) {
        d.started = Math.min(d.started ?? Infinity, s.started_at); d.starts++; if (s.mark && !d.marks.includes(s.mark)) d.marks.push(s.mark);
        if (s.mark === 'corrected') checks.corrected++; if (s.mark === 'offline') checks.offlineDays++;
        d.ended = s.ended_at == null || d.ended === 'open' ? 'open' : Math.max(d.ended ?? 0, s.ended_at);
      }
    }
  }
  for (const u of Object.values(users)) for (const d of dates) checks.restarts += Math.max(0, u.days.filter(s => dayOf(s.started_at) === d && s.started_at < b).length - 1);
  const sum = k => byDay.reduce((x, d) => x + d[k], 0), clocked = sum('work');
  const list = [...byCat.values()].map(c => ({ ...c, types: [...c.types.values()].sort((x, y) => y.ms - x.ms) })).sort((x, y) => y.ms - x.ms);
  const taskTime = list.filter(t => t.kind === 'work').reduce((x, t) => x + t.ms, 0);
  const taskList = [...tasks.values()].map(({ running, last, ...t }) => ({ ...t, status: running ? 'running' : t.status })).sort((x, y) => y.ms - x.ms);
  const leave = new Map();
  for (const l of leaves) {
    if (l.day < from || l.day >= to || !cat[l.category_id]) continue;
    const g = leave.get(l.category_id) || { name: cat[l.category_id].name, days: 0 };
    g.days += l.portion; leave.set(l.category_id, g);
  }
  const count = s => taskList.filter(t => t.status === s).length;
  return {
    from, to, clocked, clockedBy, taskTime, overlap: taskTime - clocked, away: sum('away'), afk: sum('afk'), off: sum('off'),
    onDay: clocked + sum('away') + sum('afk'), daysWorked: byDay.filter(d => d.started != null).length,
    byType: list.filter(t => t.kind === 'work'), byAway: list.filter(t => t.kind !== 'work'), byDay,
    leave: [...leave.values()], leaveDays: [...leave.values()].reduce((x, l) => x + l.days, 0),
    checks, tasks: taskList, counts: { worked: taskList.length, finished: count('finished'), paused: count('paused'), running: count('running') },
  };
}
