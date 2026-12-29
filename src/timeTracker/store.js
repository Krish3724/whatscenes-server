// The tracker's data in MongoDB, in the same database as the rest of WhatScenes.
// Collections: time_users, time_sessions, time_categories, time_types, time_days,
// time_entries, time_segments, time_leaves, time_reports, time_log.
// None of them are shared with the customer-facing app.
import { AsyncLocalStorage } from 'node:async_hooks';

const PREFIX = 'time_';
const OPEN = { ended_at: { $type: 'null' } };
const INDEXES = {
  users: [[{ login: 1 }, { unique: true }]],
  sessions: [[{ user_id: 1 }], [{ expires_at: 1 }]],
  categories: [],
  types: [[{ category_id: 1 }]],
  days: [[{ user_id: 1, started_at: 1 }], [{ user_id: 1 }, { unique: true, name: 'one_open_day', partialFilterExpression: OPEN }]],
  entries: [[{ user_id: 1, status: 1 }], [{ user_id: 1, created_at: -1 }]],
  segments: [[{ user_id: 1, started_at: 1 }], [{ entry_id: 1 }, { name: 'by_entry' }], [{ entry_id: 1, ended_at: 1 }, { unique: true, name: 'one_open_segment', partialFilterExpression: OPEN }]],
  leaves: [[{ user_id: 1, day: 1 }], [{ day: 1 }]],
  reports: [[{ user_id: 1, week_start: 1 }, { unique: true }]],
  log: [[{ at: -1 }], [{ user_id: 1, at: -1 }]],
};

// `connection` is a mongoose connection. It may still be connecting when this is called.
export function mongoStore(connection) {
  const current = new AsyncLocalStorage(); // the transaction the running action belongs to
  const col = t => connection.db.collection(PREFIX + t);
  const opt = o => ({ ...o, session: current.getStore() });
  // Values are always compared as plain values, never as query operators.
  const where = w => Object.fromEntries(Object.entries(w).map(([k, v]) => {
    if (v !== null && typeof v === 'object') throw new TypeError('Only plain values can be looked up');
    return [k === 'id' ? '_id' : k, { $eq: v }];
  }));
  const row = d => { if (!d) return undefined; const { _id, ...r } = d; return { id: _id, ...r }; };
  const list = async (t, filter, o) => (await col(t).find(filter, opt(o)).toArray()).map(row);
  const guard = t => { if (t === 'log') throw new Error('the activity log cannot be changed'); };

  return {
    async prepare() { // safe to repeat
      for (const [t, all] of Object.entries(INDEXES)) {
        if (!all.length) { await connection.db.createCollection(PREFIX + t).catch(e => { if (e.codeName !== 'NamespaceExists') throw e; }); continue; }
        for (const [keys, o] of all) await col(t).createIndex(keys, o);
      }
    },
    all: (t, w = {}) => list(t, where(w)),
    get: async (t, w) => row(await col(t).findOne(where(w), opt())),
    insert: async (t, { id, ...r }) => { await col(t).insertOne({ _id: id, ...r }, opt()); },
    update: async (t, id, p) => { guard(t); if (Object.keys(p).length) await col(t).updateOne(where({ id }), { $set: p }, opt()); },
    remove: async (t, w) => { guard(t); await col(t).deleteMany(where(w), opt()); },
    // Two transactions that lock the same person cannot both commit: the later one starts again.
    lock: async userId => { await col('users').updateOne(where({ id: userId }), { $inc: { rev: 1 } }, opt()); },
    segmentsFor: async ids => (ids.length ? list('segments', { entry_id: { $in: ids } }) : []),
    openEntries: userId => list('entries', { user_id: { $eq: userId }, status: { $in: ['running', 'paused'] } }),
    async entriesBetween(userId, a, b) {
      const hits = await col('segments').find({ ...(userId ? { user_id: { $eq: userId } } : {}), started_at: { $lt: b }, $or: [{ ended_at: null }, { ended_at: { $gt: a } }] },
        opt({ projection: { entry_id: 1 } })).toArray();
      return hits.length ? list('entries', { _id: { $in: [...new Set(hits.map(s => s.entry_id))] } }) : [];
    },
    recentEntries: (userId, n) => list('entries', { user_id: { $eq: userId } }, { sort: { created_at: -1 }, limit: n }),
    recentLog: (userId, before, n) => list('log', { ...(userId ? { user_id: { $eq: userId } } : {}), at: { $lt: before } }, { sort: { at: -1 }, limit: n }),
    async activeWeeks(userId, f) {
      const s = await col('segments').find({ user_id: { $eq: userId } }, opt({ projection: { started_at: 1 } })).toArray();
      return [...new Set(s.map(x => f(x.started_at)))];
    },
    removeExpiredSessions: async now => { await col('sessions').deleteMany({ expires_at: { $lt: now } }, opt()); },
    // All or nothing. Runs again from the top if it collides with another change.
    async tx(fn) {
      if (current.getStore()) return fn();
      const session = await connection.getClient().startSession();
      try {
        let out;
        await session.withTransaction(async () => { out = await current.run(session, fn); },
          { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
        return out;
      } finally { await session.endSession(); }
    },
  };
}
