// HTTP for the time tracker: https://api.whatscenes.in/api/v1/time/<action>
// The screens are a separate static site, https://tracker.whatscenes.in
import express from 'express';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { createCore, AppError, READS } from './core.js';
import { mongoStore } from './store.js';
import { crypto } from './crypto.js';

const COOKIE = 'ws_time', COOKIE_PATH = '/api/v1/time';
const SECURE = process.env.TIME_INSECURE_COOKIES !== '1'; // browsers treat http://localhost as secure

const store = mongoStore(mongoose.connection);
const core = createCore({ store, crypto });

let prepared = null; // indexes, once per start
const ready = () => {
  if (mongoose.connection.readyState !== 1) throw new AppError('The server is starting. Try again in a moment.', 503);
  return prepared ||= store.prepare().catch(e => { prepared = null; throw e; });
};

const handle = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
const token = req => req.cookies?.[COOKIE];
const setCookie = (res, value, maxAge) => res.cookie(COOKIE, value, { httpOnly: true, sameSite: 'lax', secure: SECURE, path: COOKIE_PATH, maxAge });

// Failed sign-ins, per person and per address.
const fails = new Map(), WINDOW = 600000;
const recent = k => { const l = (fails.get(k) || []).filter(t => t > Date.now() - WINDOW); l.length ? fails.set(k, l) : fails.delete(k); return l; };
setInterval(() => { for (const k of [...fails.keys()]) recent(k); }, WINDOW).unref();
// Counted before the password is checked, and taken back if it was right, so many tries at once cannot slip through.
const attempt = keys => {
  const t = Date.now() + Math.random(); for (const k of keys) fails.set(k, [...recent(k), t]);
  return () => { for (const k of keys) { const l = recent(k).filter(x => x !== t); l.length ? fails.set(k, l) : fails.delete(k); } };
};

// Tells every open screen that something changed, so status is live. Carries no data.
// Only reaches screens connected to this process; others refresh by themselves within 45 seconds.
const screens = new Set();
const ping = () => { for (const r of screens) r.write('data: 1\n\n'); };
setInterval(() => { for (const r of screens) r.write(': still here\n\n'); }, 25000).unref();
// Open streams would otherwise keep the server from shutting down.
for (const s of ['SIGINT', 'SIGTERM', 'SIGUSR2']) process.once(s, () => { for (const r of screens) r.destroy(); });

const api = express.Router();
api.use((req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); next(); });
// The site-wide limit of 200 requests per 15 minutes would lock out a team sharing one office connection.
api.use(rateLimit({ windowMs: 60000, max: 1000, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.' } }));
api.get('/health', handle(async (req, res) => { await ready(); res.json({ ok: true }); }));
api.get('/live-stream', handle(async (req, res) => {
  await ready();
  if (!await core.userFor(token(req))) throw new AppError('Please sign in again.', 401);
  res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' }); res.write('retry: 4000\n\n');
  screens.add(res); res.on('close', () => screens.delete(res)); res.on('error', () => screens.delete(res));
}));
api.use((req, res, next) => {
  // A custom header cannot be sent from another site without permission, so this blocks forged requests.
  if (req.method !== 'POST' || req.get('x-requested-with') !== 'whatscenes-time') return next(new AppError('Not allowed.', 403));
  next();
});
api.post('/login', handle(async (req, res) => {
  await ready();
  const { login, password } = req.body || {}, who = String(login).trim().toLowerCase().slice(0, 40);
  const byUser = `u|${req.ip}|${who}`, byAddr = 'a|' + req.ip, everywhere = 'e|' + who;
  if (recent(byUser).length >= 8 || recent(byAddr).length >= 40 || recent(everywhere).length >= 60) throw new AppError('Too many tries. Wait 10 minutes, or ask an admin to reset your password.', 429);
  const undo = attempt([byUser, byAddr, everywhere]);
  try {
    const { token: t, maxAge } = await core.login(login, password);
    undo(); fails.delete(byUser); setCookie(res, t, maxAge); res.json({});
  } catch (e) { if (e.status !== 401) undo(); throw e; }
  core.pruneSessions().catch(() => {});
}));
api.post('/logout', handle(async (req, res) => { await ready(); await core.logout(token(req)); setCookie(res, '', 0); res.json({}); }));
api.post('/:action', handle(async (req, res) => {
  await ready();
  const { action } = req.params, user = await core.userFor(token(req));
  if (!user) throw new AppError('Please sign in again.', 401);
  let undo = () => {};
  if (action === 'password.change') {
    const guess = `p|${user.id}`;
    if (recent(guess).length >= 8) throw new AppError('Too many tries. Wait 10 minutes.', 429);
    undo = attempt([guess]);
  }
  res.json(await core.call(user, action, req.body)); undo();
  if (!READS.has(action)) ping();
}));
api.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const known = err instanceof AppError;
  if (!known) console.error(new Date().toISOString(), 'time tracker', req.path, err);
  res.status(known ? err.status : 500).json({ error: known ? err.message : 'Something went wrong on the server. Try again.' });
});

export default api;
