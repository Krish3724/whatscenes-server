// Date maths in the company's time zone. India has no daylight saving, so a
// fixed offset is exact. Days are 'YYYY-MM-DD' strings; weeks run Monday to Sunday.
export const OFFSET_MIN = 330;
const OFF = OFFSET_MIN * 60000;
export const DAY = 86400000;
export const HOUR = 3600000;

export const dayOf = ms => new Date(ms + OFF).toISOString().slice(0, 10);
export const dayStart = day => Date.parse(day + 'T00:00:00Z') - OFF;
export const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
export const weekday = day => new Date(day + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
export const weekStart = day => addDays(day, -((weekday(day) + 6) % 7));
export const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

export function periodOf(view, day) {
  if (view === 'week') { const from = weekStart(day); return { from, to: addDays(from, 7) }; }
  if (view === 'month') {
    const [y, m] = day.split('-').map(Number);
    return { from: iso(y, m), to: m === 12 ? iso(y + 1, 1) : iso(y, m + 1) };
  }
  const y = Number(day.slice(0, 4));
  return { from: iso(y, 1), to: iso(y + 1, 1) };
}
const iso = (y, m) => `${y}-${String(m).padStart(2, '0')}-01`;

const fmt = (day, o) => new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', ...o });
export const fDay = day => fmt(day, { weekday: 'long', day: 'numeric', month: 'long' });
export const fShort = day => fmt(day, { weekday: 'short', day: 'numeric', month: 'short' });
export const fDate = day => fmt(day, { day: 'numeric', month: 'short', year: 'numeric' });
export const fWd = day => fmt(day, { weekday: 'short' });
export const fMonth = day => fmt(day, { month: 'long', year: 'numeric' });
export const fMon = day => fmt(day, { month: 'short' });
export function fRange(from, toExclusive) {
  const to = addDays(toExclusive, -1);
  const same = from.slice(0, 7) === to.slice(0, 7);
  return `${fmt(from, same ? { day: 'numeric' } : { day: 'numeric', month: 'short' })} to ${fDate(to)}`;
}
export function fClock(ms) {
  const d = new Date(ms + OFF); const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}
export const toInput = ms => new Date(ms + OFF).toISOString().slice(0, 16);
export const fromInput = s => Date.parse(s + ':00Z') - OFF;
export function hms(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
export function hm(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000); // round down, so totals never overstate
  if (m === 0) return ms >= 1000 ? 'under 1m' : '0m';
  const h = Math.floor(m / 60);
  return h ? (m % 60 ? `${h}h ${m % 60}m` : `${h}h`) : `${m}m`;
}
