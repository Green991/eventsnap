/**
 * Firestore access through the REST API with a service-account token.
 *
 * This implements exactly the small Admin-SDK-shaped surface the handlers
 * and jobs use (collections, collectionGroup, where/orderBy/limit/cursors,
 * count/sum aggregations, batches and transactions) so the business logic
 * ported from Cloud Functions keeps its shape and its tests, while the
 * transport is plain HTTPS fetch from a free-plan Worker. Firestore
 * security rules do not apply to service-account REST calls, which is why
 * every handler re-verifies auth/claims before touching this client.
 */

export const DOCUMENT_ID_FIELD = '__name__';

export class ServerTimestamp {
  constructor() {
    this.__serverTimestamp = true;
  }
}

export class Increment {
  constructor(amount) {
    this.__increment = amount;
  }
}

export const serverTimestamp = () => new ServerTimestamp();
export const increment = (amount) => new Increment(amount);
export const timestampFromMillis = (ms) => new Date(ms);
export const aggregateSum = (field) => ({ field });

// ---------------------------------------------------------------------------
// Value codec: JS <-> Firestore REST typed values.
// Dates become timestamps; integers stay integers; nested plain objects and
// arrays are supported for audit details.
// ---------------------------------------------------------------------------

export function encodeValue(value, resourcePrefix = '') {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Cannot encode non-finite number');
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (value && typeof value.toMillis === 'function') {
    return { timestampValue: new Date(value.toMillis()).toISOString() };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => encodeValue(item, resourcePrefix)) } };
  }
  if (typeof value === 'object') {
    if (value.__referencePath) {
      return { referenceValue: `${resourcePrefix}/${value.__referencePath}` };
    }
    return { mapValue: { fields: encodeFields(value, resourcePrefix) } };
  }
  throw new Error(`Cannot encode value of type ${typeof value}`);
}

export function encodeFields(data, resourcePrefix = '') {
  const fields = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined) continue;
    fields[key] = encodeValue(value, resourcePrefix);
  }
  return fields;
}

export function decodeValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue === true;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('stringValue' in value) return value.stringValue;
  if ('timestampValue' in value) return new Date(value.timestampValue);
  if ('referenceValue' in value) return value.referenceValue;
  if ('arrayValue' in value) {
    return (value.arrayValue.values || []).map((item) => decodeValue(item));
  }
  if ('mapValue' in value) return decodeFields(value.mapValue.fields || {});
  return null;
}

export function decodeFields(fields = {}) {
  const data = {};
  for (const [key, value] of Object.entries(fields)) {
    data[key] = decodeValue(value);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const OPERATOR_MAP = {
  '==': 'EQUAL',
  '>=': 'GREATER_THAN_OR_EQUAL',
  '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN',
  '<': 'LESS_THAN',
};

function restError(status) {
  const code = status === 404
    ? 'not-found'
    : status === 409
      ? 'aborted'
      : status === 403
        ? 'permission-denied'
        : status === 400
          ? 'invalid-argument'
          : status === 429
            ? 'resource-exhausted'
            : 'internal';
  const error = new Error(`Firestore REST request failed (${status})`);
  error.code = code;
  error.status = status;
  return error;
}

export class FirestoreRestClient {
  constructor({ projectId, getAccessToken, fetchImpl, databaseId = '(default)' }) {
    this.projectId = projectId;
    this.getAccessToken = getAccessToken;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.resourcePrefix =
      `projects/${projectId}/databases/${databaseId}/documents`;
    this.baseUrl = `https://firestore.googleapis.com/v1/${this.resourcePrefix}`;
  }

  async request(path, { method = 'GET', body = null, query = null } = {}) {
    const token = await this.getAccessToken();
    const url = query ? `${this.baseUrl}${path}?${query}` : `${this.baseUrl}${path}`;
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body === null ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw restError(response.status);
    return response.json().catch(() => ({}));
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

  /**
   * Read-write transaction over REST: begin, buffered writes, commit.
   * The callback may run more than once on contention (ABORTED), so it
   * must only buffer writes through `tx` — exactly how handlers use it.
   */
  async runTransaction(fn, { maxAttempts = 3 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { transaction } = await this.request(':beginTransaction', {
        method: 'POST',
        body: { options: { readWrite: {} } },
      });
      const buffer = new WriteBuffer(this);
      const tx = {
        get: (ref) => ref.get({ transaction }),
        set: (ref, data, options) => buffer.set(ref, data, options),
        update: (ref, data) => buffer.update(ref, data),
        delete: (ref) => buffer.delete(ref),
      };
      try {
        const result = await fn(tx);
        await this.request(':commit', {
          method: 'POST',
          body: { transaction, writes: buffer.toRestWrites() },
        });
        return result;
      } catch (error) {
        lastError = error;
        await this.request(':rollback', {
          method: 'POST',
          body: { transaction },
        }).catch(() => {});
        if (!error || error.code !== 'aborted') throw error;
      }
    }
    throw lastError;
  }

  async commitWrites(writes) {
    if (!writes.length) return;
    await this.request(':commit', { method: 'POST', body: { writes } });
  }
}

class WriteBuffer {
  constructor(client) {
    this.client = client;
    this.ops = [];
  }

  set(ref, data, options = {}) {
    this.ops.push({ type: 'set', ref, data, merge: options.merge === true });
  }

  update(ref, data) {
    this.ops.push({ type: 'update', ref, data });
  }

  delete(ref) {
    this.ops.push({ type: 'delete', ref });
  }

  toRestWrites() {
    return this.ops.map((op) => {
      const name = `${this.client.resourcePrefix}/${op.ref.path}`;
      if (op.type === 'delete') return { delete: name };
      const fields = {};
      const transforms = [];
      for (const [key, value] of Object.entries(op.data || {})) {
        if (value === undefined) continue;
        if (value instanceof ServerTimestamp || value?.__serverTimestamp) {
          transforms.push({ fieldPath: key, setToServerValue: 'REQUEST_TIME' });
        } else if (value instanceof Increment || typeof value?.__increment === 'number') {
          transforms.push({
            fieldPath: key,
            increment: encodeValue(value.__increment),
          });
        } else {
          fields[key] = encodeValue(value, this.client.resourcePrefix);
        }
      }
      const write = { update: { name, fields } };
      if (transforms.length) write.updateTransforms = transforms;
      if (op.type === 'update' || op.merge) {
        write.updateMask = {
          fieldPaths: Object.keys(op.data || {}).filter(
            (key) => op.data[key] !== undefined
          ),
        };
      }
      if (op.type === 'update') {
        write.currentDocument = { exists: true };
      }
      return write;
    });
  }

  async commit() {
    await this.client.commitWrites(this.toRestWrites());
  }
}

class DocSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
  }

  data() {
    return this._data === undefined ? undefined : structuredCloneSafe(this._data);
  }
}

function structuredCloneSafe(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(structuredCloneSafe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, structuredCloneSafe(item)])
    );
  }
  return value;
}

class DocRef {
  constructor(client, path) {
    this.client = client;
    this.path = path;
    this.id = path.split('/').pop();
  }

  get parent() {
    return new CollectionRef(this.client, this.path.split('/').slice(0, -1).join('/'));
  }

  collection(name) {
    return new CollectionRef(this.client, `${this.path}/${name}`);
  }

  async get({ transaction = null } = {}) {
    const query = transaction
      ? new URLSearchParams({ transaction }).toString()
      : null;
    try {
      const document = await this.client.request(
        `/${this.path.split('/').map(encodeURIComponent).join('/')}`,
        { query }
      );
      return new DocSnapshot(this, decodeFields(document.fields || {}));
    } catch (error) {
      if (error && error.code === 'not-found') return new DocSnapshot(this, undefined);
      throw error;
    }
  }

  async set(data, options = {}) {
    const buffer = new WriteBuffer(this.client);
    buffer.set(this, data, options);
    await buffer.commit();
  }

  async update(data) {
    const buffer = new WriteBuffer(this.client);
    buffer.update(this, data);
    await buffer.commit();
  }

  async delete() {
    const buffer = new WriteBuffer(this.client);
    buffer.delete(this);
    await buffer.commit();
  }
}

class Query {
  constructor(client, source, state = {}) {
    this.client = client;
    this.source = source; // {kind:'collection', path} | {kind:'group', name}
    this.filters = state.filters || [];
    this.orders = state.orders || [];
    this.limitCount = state.limitCount ?? null;
    this.afterSnapshot = state.afterSnapshot || null;
    this.startAtValue = state.startAtValue;
    this.endAtValue = state.endAtValue;
  }

  _next(patch) {
    return new Query(this.client, this.source, {
      filters: this.filters,
      orders: this.orders,
      limitCount: this.limitCount,
      afterSnapshot: this.afterSnapshot,
      startAtValue: this.startAtValue,
      endAtValue: this.endAtValue,
      ...patch,
    });
  }

  where(field, op, value) {
    if (!OPERATOR_MAP[op]) throw new Error(`Unsupported operator ${op}`);
    return this._next({ filters: [...this.filters, { field, op, value }] });
  }

  orderBy(field, direction = 'asc') {
    return this._next({ orders: [...this.orders, { field, direction }] });
  }

  limit(count) {
    return this._next({ limitCount: count });
  }

  startAfter(snapshot) {
    return this._next({ afterSnapshot: snapshot });
  }

  startAt(value) {
    return this._next({ startAtValue: value });
  }

  endAt(value) {
    return this._next({ endAtValue: value });
  }

  _collectionId() {
    return this.source.kind === 'group'
      ? this.source.name
      : this.source.path.split('/').pop();
  }

  _parentPath() {
    if (this.source.kind === 'group') return '';
    const segments = this.source.path.split('/');
    return segments.length > 1 ? `/${segments.slice(0, -1).join('/')}` : '';
  }

  _referenceValue(path) {
    return { referenceValue: `${this.client.resourcePrefix}/${path}` };
  }

  _fieldFilter(field, op, value) {
    const encoded = field === DOCUMENT_ID_FIELD
      ? this._referenceValue(
          this.source.kind === 'collection'
            ? `${this.source.path}/${value}`
            : String(value)
        )
      : encodeValue(value, this.client.resourcePrefix);
    return {
      fieldFilter: {
        field: { fieldPath: field },
        op: OPERATOR_MAP[op],
        value: encoded,
      },
    };
  }

  _structuredQuery({ forAggregation = false } = {}) {
    const filters = this.filters.map(({ field, op, value }) =>
      this._fieldFilter(field, op, value)
    );
    // startAt/endAt are only used for document-id prefix resolution
    // (invitation hash prefixes); translate them to __name__ bounds.
    if (this.startAtValue !== undefined) {
      filters.push(this._fieldFilter(DOCUMENT_ID_FIELD, '>=', this.startAtValue));
    }
    if (this.endAtValue !== undefined) {
      filters.push(this._fieldFilter(DOCUMENT_ID_FIELD, '<=', this.endAtValue));
    }

    const orders = this.orders.length
      ? [...this.orders]
      : [{ field: DOCUMENT_ID_FIELD, direction: 'asc' }];
    if (!orders.some((order) => order.field === DOCUMENT_ID_FIELD)) {
      orders.push({
        field: DOCUMENT_ID_FIELD,
        direction: orders[orders.length - 1].direction,
      });
    }

    const structuredQuery = {
      from: [{
        collectionId: this._collectionId(),
        allDescendants: this.source.kind === 'group',
      }],
      orderBy: orders.map(({ field, direction }) => ({
        field: { fieldPath: field },
        direction: direction === 'desc' ? 'DESCENDING' : 'ASCENDING',
      })),
    };
    if (filters.length === 1) structuredQuery.where = filters[0];
    else if (filters.length > 1) {
      structuredQuery.where = { compositeFilter: { op: 'AND', filters } };
    }
    if (!forAggregation) {
      if (this.limitCount != null) structuredQuery.limit = this.limitCount;
      if (this.afterSnapshot) {
        const data = this.afterSnapshot.data() || {};
        const values = orders.map(({ field }) =>
          field === DOCUMENT_ID_FIELD
            ? this._referenceValue(this.afterSnapshot.ref.path)
            : encodeValue(data[field], this.client.resourcePrefix)
        );
        structuredQuery.startAt = { values, before: false };
      }
    }
    return structuredQuery;
  }

  async get() {
    const rows = await this.client.request(`${this._parentPath()}:runQuery`, {
      method: 'POST',
      body: { structuredQuery: this._structuredQuery() },
    });
    const docs = (Array.isArray(rows) ? rows : [])
      .filter((row) => row && row.document)
      .map((row) => {
        const path = row.document.name.slice(
          this.client.resourcePrefix.length + 1
        );
        return new DocSnapshot(
          new DocRef(this.client, path),
          decodeFields(row.document.fields || {})
        );
      });
    return { docs, empty: docs.length === 0, size: docs.length };
  }

  count() {
    const query = this;
    return {
      async get() {
        const result = await query._aggregate([{ alias: 'count', count: {} }]);
        return { data: () => ({ count: result.count || 0 }) };
      },
    };
  }

  aggregate(spec) {
    const query = this;
    return {
      async get() {
        const aggregations = Object.entries(spec).map(([alias, agg]) => ({
          alias,
          sum: { field: { fieldPath: agg.field } },
        }));
        const result = await query._aggregate(aggregations);
        return { data: () => result };
      },
    };
  }

  async _aggregate(aggregations) {
    const rows = await this.client.request(
      `${this._parentPath()}:runAggregationQuery`,
      {
        method: 'POST',
        body: {
          structuredAggregationQuery: {
            structuredQuery: this._structuredQuery({ forAggregation: true }),
            aggregations,
          },
        },
      }
    );
    const fields = (Array.isArray(rows) && rows[0]?.result?.aggregateFields) || {};
    return decodeFields(fields);
  }
}

class CollectionRef extends Query {
  constructor(client, path) {
    super(client, { kind: 'collection', path });
    this.path = path;
    this.id = path.split('/').pop();
  }

  get parent() {
    const segments = this.path.split('/');
    return segments.length >= 2
      ? new DocRef(this.client, segments.slice(0, -1).join('/'))
      : null;
  }

  doc(id) {
    const docId = id || randomDocumentId();
    return new DocRef(this.client, `${this.path}/${docId}`);
  }

  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

function randomDocumentId() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('');
}
