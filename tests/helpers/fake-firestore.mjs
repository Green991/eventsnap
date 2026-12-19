// Minimal in-memory Firestore fake covering exactly the surface the API
// Worker handlers use (the FirestoreRestClient facade): collections,
// collectionGroup, where/orderBy/limit, cursors, count/aggregate,
// transactions and batches. Increment/server-timestamp sentinels from
// cloudflare/api/firestore-rest.js are resolved on write.

export const DOCUMENT_ID = '__name__';

function resolveSentinels(data, previous = {}) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value && typeof value === 'object' && typeof value.__increment === 'number') {
      out[key] = (Number(previous[key]) || 0) + value.__increment;
    } else if (value && typeof value === 'object' && value.__serverTimestamp) {
      out[key] = new Date();
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function comparable(value) {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  return value;
}

function compareValues(a, b) {
  const left = comparable(a);
  const right = comparable(b);
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  return left < right ? -1 : 1;
}

class DocSnapshot {
  constructor(db, ref) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = db.store.has(ref.path);
    this._data = this.exists ? clone(db.store.get(ref.path)) : undefined;
  }
  data() {
    return clone(this._data);
  }
}

class DocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split('/').pop();
  }
  get parent() {
    return new CollectionRef(this.db, this.path.split('/').slice(0, -1).join('/'));
  }
  collection(name) {
    return new CollectionRef(this.db, `${this.path}/${name}`);
  }
  async get() {
    return new DocSnapshot(this.db, this);
  }
  async set(data, options = {}) {
    const previous = this.db.store.get(this.path) || {};
    const resolved = resolveSentinels(data, previous);
    const next = options.merge ? { ...previous, ...resolved } : resolved;
    this.db.store.set(this.path, next);
  }
  async update(data) {
    if (!this.db.store.has(this.path)) {
      const error = new Error(`No document to update: ${this.path}`);
      error.code = 'not-found';
      throw error;
    }
    const previous = this.db.store.get(this.path);
    this.db.store.set(this.path, {
      ...previous,
      ...resolveSentinels(data, previous),
    });
  }
  async delete() {
    this.db.store.delete(this.path);
  }
}

class Query {
  constructor(db, source, state = {}) {
    this.db = db;
    this.source = source; // {kind:'collection', path} | {kind:'group', name}
    this.filters = state.filters || [];
    this.orders = state.orders || [];
    this.limitCount = state.limitCount ?? null;
    this.afterPath = state.afterPath || null;
    this.startAtValue = state.startAtValue;
    this.endAtValue = state.endAtValue;
  }
  _next(patch) {
    return new Query(this.db, this.source, {
      filters: this.filters,
      orders: this.orders,
      limitCount: this.limitCount,
      afterPath: this.afterPath,
      startAtValue: this.startAtValue,
      endAtValue: this.endAtValue,
      ...patch,
    });
  }
  where(field, op, value) {
    return this._next({ filters: [...this.filters, { field, op, value }] });
  }
  orderBy(field, direction = 'asc') {
    return this._next({ orders: [...this.orders, { field, direction }] });
  }
  limit(count) {
    return this._next({ limitCount: count });
  }
  startAfter(snapshot) {
    return this._next({ afterPath: snapshot.ref.path });
  }
  startAt(value) {
    return this._next({ startAtValue: value });
  }
  endAt(value) {
    return this._next({ endAtValue: value });
  }
  _candidatePaths() {
    const paths = [...this.db.store.keys()];
    if (this.source.kind === 'collection') {
      const prefix = `${this.source.path}/`;
      return paths.filter((path) => {
        if (!path.startsWith(prefix)) return false;
        return !path.slice(prefix.length).includes('/');
      });
    }
    return paths.filter((path) => {
      const segments = path.split('/');
      return segments.length >= 2 && segments[segments.length - 2] === this.source.name;
    });
  }
  _fieldValue(path, data, field) {
    if (field === DOCUMENT_ID) return path.split('/').pop();
    return data ? data[field] : undefined;
  }
  _matching() {
    let rows = this._candidatePaths().map((path) => ({
      path,
      data: this.db.store.get(path),
    }));
    for (const { field, op, value } of this.filters) {
      rows = rows.filter(({ path, data }) => {
        const actual = this._fieldValue(path, data, field);
        if (actual === undefined) return false;
        const cmp = compareValues(actual, value);
        switch (op) {
          case '==': return cmp === 0;
          case '>=': return cmp >= 0;
          case '<=': return cmp <= 0;
          case '>': return cmp > 0;
          case '<': return cmp < 0;
          default: throw new Error(`Unsupported op ${op}`);
        }
      });
    }
    // orderBy excludes documents missing the ordered field (Firestore rule).
    for (const { field } of this.orders) {
      if (field === DOCUMENT_ID) continue;
      rows = rows.filter(({ data }) => data && data[field] !== undefined);
    }
    rows.sort((a, b) => {
      for (const { field, direction } of this.orders) {
        const cmp = compareValues(
          this._fieldValue(a.path, a.data, field),
          this._fieldValue(b.path, b.data, field)
        );
        if (cmp !== 0) return direction === 'desc' ? -cmp : cmp;
      }
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    if (this.startAtValue !== undefined) {
      const field = this.orders[0] ? this.orders[0].field : DOCUMENT_ID;
      rows = rows.filter(
        ({ path, data }) =>
          compareValues(this._fieldValue(path, data, field), this.startAtValue) >= 0
      );
    }
    if (this.endAtValue !== undefined) {
      const field = this.orders[0] ? this.orders[0].field : DOCUMENT_ID;
      rows = rows.filter(
        ({ path, data }) =>
          compareValues(this._fieldValue(path, data, field), this.endAtValue) <= 0
      );
    }
    if (this.afterPath) {
      const index = rows.findIndex((row) => row.path === this.afterPath);
      rows = index >= 0 ? rows.slice(index + 1) : [];
    }
    return rows;
  }
  async get() {
    let rows = this._matching();
    if (this.limitCount != null) rows = rows.slice(0, this.limitCount);
    const docs = rows.map(
      (row) => new DocSnapshot(this.db, new DocRef(this.db, row.path))
    );
    return { docs, empty: docs.length === 0, size: docs.length };
  }
  count() {
    const query = this;
    return {
      async get() {
        return { data: () => ({ count: query._matching().length }) };
      },
    };
  }
  aggregate(spec) {
    const query = this;
    return {
      async get() {
        const rows = query._matching();
        const out = {};
        for (const [alias, agg] of Object.entries(spec)) {
          out[alias] = rows.reduce((sum, row) => {
            const value = Number(row.data ? row.data[agg.field] : 0);
            return sum + (Number.isFinite(value) ? value : 0);
          }, 0);
        }
        return { data: () => out };
      },
    };
  }
}

class CollectionRef extends Query {
  constructor(db, path) {
    super(db, { kind: 'collection', path });
    this.path = path;
    this.id = path.split('/').pop();
  }
  get parent() {
    const segments = this.path.split('/');
    return segments.length >= 2
      ? new DocRef(this.db, segments.slice(0, -1).join('/'))
      : null;
  }
  doc(id) {
    const docId = id || `auto-${++this.db.autoId}`;
    return new DocRef(this.db, `${this.path}/${docId}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

class WriteBuffer {
  constructor(db) {
    this.db = db;
    this.ops = [];
  }
  set(ref, data, options) {
    this.ops.push(() => ref.set(data, options));
  }
  update(ref, data) {
    this.ops.push(() => ref.update(data));
  }
  delete(ref) {
    this.ops.push(() => ref.delete());
  }
  async commit() {
    for (const op of this.ops) await op();
  }
}

export class FakeFirestore {
  constructor(seed = {}) {
    this.store = new Map();
    this.autoId = 0;
    for (const [path, data] of Object.entries(seed)) {
      this.store.set(path, clone(data));
    }
  }
  collection(name) {
    return new CollectionRef(this, name);
  }
  collectionGroup(name) {
    return new Query(this, { kind: 'group', name });
  }
  doc(path) {
    return new DocRef(this, path);
  }
  batch() {
    return new WriteBuffer(this);
  }
  async runTransaction(fn) {
    const buffer = new WriteBuffer(this);
    const tx = {
      get: (ref) => ref.get(),
      set: (ref, data, options) => buffer.set(ref, data, options),
      update: (ref, data) => buffer.update(ref, data),
      delete: (ref) => buffer.delete(ref),
    };
    const result = await fn(tx);
    await buffer.commit();
    return result;
  }
  /** Test helper: raw stored data at a path (or undefined). */
  raw(path) {
    return clone(this.store.get(path));
  }
  paths() {
    return [...this.store.keys()].sort();
  }
}
