'use strict';

// An in-memory `updates` container, plus `evaluate` and two query fakes for other tests, that run the
// SQL a repository sends: a dropped clause stops being enforced. `evaluate` throws on unknown terms.

const cosmos = require('../../src/db/cosmos-nosql');

const precondition = () => Object.assign(new Error('precondition failed'), { code: 412 });

/** Split `text` on `separator` where no parenthesis or string is open. */
function splitTop(text, separator) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(text.slice(start, i));
      start = i + separator.length;
      i += separator.length - 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim());
}

/** `(x)` whose outer parentheses enclose the whole of it. */
function wrapped(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    if (depth === 0 && i < text.length - 1) return false;
  }
  return true;
}

function valueOf(token, params) {
  if (token.startsWith('@')) {
    if (!(token in params)) throw new Error(`updates-store: unbound parameter ${token}`);
    return params[token];
  }
  if (/^"[^"]*"$/.test(token) || /^'[^']*'$/.test(token)) return token.slice(1, -1);
  if (token === 'true' || token === 'false') return token === 'true';
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token);
  throw new Error(`updates-store: unknown value ${token}`);
}

const COMPARE = {
  '=': (a, b) => a === b,
  '!=': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b
};

const isNull = (value) => value === undefined || value === null;

/** `a.b` or `vis["f"]` read off `row`, undefined where any step is missing. */
const pathOf = (row, path) => path.replace(/\["(\w+)"\]/g, '.$1').split('.')
  .reduce((value, key) => (isNull(value) ? undefined : value[key]), row);

const PATH = String.raw`c\.([\w.]+(?:\["\w+"\])?)`;

/** `left <op> right` as Cosmos answers it: across types, or with an undefined side, not true. */
function compare(left, op, right) {
  if (isNull(left) || typeof left !== typeof right) return false;
  return COMPARE[op](left, right);
}

const IS_TYPE = {
  STRING: value => typeof value === 'string',
  NUMBER: value => typeof value === 'number',
  BOOL: value => typeof value === 'boolean',
  DEFINED: value => value !== undefined,
  ARRAY: value => Array.isArray(value),
  NULL: value => value === null
};

/** The values of an `IN (...)` list. */
const listOf = (tokens, params) => tokens.split(',').map(token => valueOf(token.trim(), params));

/** Each term `evaluate` knows: its pattern, and what it answers for the match. */
const TERMS = [
  [/^(true|false)$/, ([, word]) => word === 'true'],
  [new RegExp(`^IS_(STRING|NUMBER|BOOL|DEFINED|NULL|ARRAY)\\(${PATH}\\)$`),
    ([, type, path], row) => IS_TYPE[type](pathOf(row, path))],
  [/^STARTSWITH\(c\.([\w.]+), ('[^']*'|@\w+)\)$/, ([, path, prefix], row, params) => {
    const value = pathOf(row, path);
    return typeof value === 'string' && value.startsWith(valueOf(prefix, params));
  }],
  [/^ARRAY_LENGTH\(c\.([\w.]+)\) (=|!=|<=|>=|<|>) (\S+)$/, ([, path, op, right], row, params) => {
    const value = pathOf(row, path);
    return compare(Array.isArray(value) ? value.length : undefined, op, valueOf(right, params));
  }],
  [/^ARRAY_CONTAINS\(c\.([\w.]+), ('[^']*'|@\w+)\)$/, ([, path, wanted], row, params) => {
    const array = pathOf(row, path);
    return Array.isArray(array) && array.includes(valueOf(wanted, params));
  }],
  [/^EXISTS\(SELECT VALUE (\w+) FROM \1 IN c\.([\w.]+) WHERE \1\.(\w+) = (@\w+)\)$/, ([, , path, key, wanted], row, params) => {
    const array = pathOf(row, path);
    return Array.isArray(array) && array.some(item => item && item[key] === valueOf(wanted, params));
  }],
  [/^EXISTS\(SELECT VALUE (\w+) FROM \1 IN c\.([\w.]+) WHERE \1 IN \(([^)]*)\)\)$/, ([, , path, tokens], row, params) => {
    const array = pathOf(row, path);
    const wanted = listOf(tokens, params);
    return Array.isArray(array) && array.some(item => wanted.includes(item));
  }],
  [new RegExp(`^${PATH} IN \\(([^)]*)\\)$`),
    ([, path, tokens], row, params) => listOf(tokens, params).includes(pathOf(row, path))],
  [new RegExp(`^${PATH} (=|!=|<=|>=|<|>) (\\S+)$`), ([, path, op, right], row, params) =>
    compare(pathOf(row, path), op, right.startsWith('c.') ? pathOf(row, right.slice(2)) : valueOf(right, params))]
];

function evaluate(text, row, params) {
  const expr = text.trim();
  if (wrapped(expr)) return evaluate(expr.slice(1, -1), row, params);
  const ors = splitTop(expr, ' OR ');
  if (ors.length > 1) return ors.some(part => evaluate(part, row, params));
  const ands = splitTop(expr, ' AND ');
  if (ands.length > 1) return ands.every(part => evaluate(part, row, params));
  if (expr.startsWith('NOT ')) return !evaluate(expr.slice(4), row, params);

  for (const [pattern, answers] of TERMS) {
    const match = pattern.exec(expr);
    if (match) return answers(match, row, params);
  }
  throw new Error(`updates-store: cannot evaluate "${expr}"`);
}

/** Evaluate a patch condition, `FROM c WHERE <predicate>`. */
function conditionHolds(row, condition) {
  const m = /^FROM c WHERE (.+)$/s.exec(condition);
  if (!m) throw new Error(`updates-store: unknown condition ${condition}`);
  return evaluate(m[1], row, {});
}

/** Rows a query answers, in its ORDER BY. A row without the ORDER BY field drops out, as in Cosmos. */
function answer(rows, spec) {
  const m = /^SELECT .+? FROM c WHERE (.+?)(?: ORDER BY c\.(\w+) (ASC|DESC))?$/s.exec(spec.query);
  if (!m) throw new Error(`updates-store: unknown query ${spec.query}`);
  const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  let matched = rows.filter(row => evaluate(m[1], row, params));
  if (m[2]) {
    const field = m[2];
    const sign = m[3] === 'DESC' ? -1 : 1;
    matched = matched.filter(row => !isNull(row[field]))
      .sort((a, b) => (a[field] < b[field] ? -sign : a[field] > b[field] ? sign : 0));
  }
  return matched;
}

/** Mock `cosmos.query` to answer each `SELECT * FROM c WHERE` from `rows` by evaluating its SQL and parameters. */
function fakeWhereQuery(t, rows) {
  return t.mock.method(cosmos, 'query', async (container, spec) => {
    cosmos.assertQuerySpec(spec, container);
    return { items: answer(rows, spec) };
  });
}

/**
 * Mock the Cosmos queries to answer from `rowsByContainer` by evaluating the SQL. Returns the filtered
 * reads as `{container, spec, options}`; a query with no WHERE, the parent gate's, answers every row.
 */
function fakeAclReads(t, rowsByContainer) {
  const calls = [];
  const read = (container, spec, options = {}) => {
    cosmos.assertQuerySpec(spec, container);
    const rows = rowsByContainer[container] || [];
    if (!spec.query.includes(' WHERE ')) return rows;
    calls.push({ container, spec, options });
    // `NOT ARRAY_CONTAINS(c.read, x)` is undefined, not true, on a row with no `read[]`: Cosmos drops it.
    return answer(spec.query.includes('c.read') ? rows.filter(row => Array.isArray(row.read)) : rows, spec);
  };
  t.mock.method(cosmos, 'query', async (...args) => ({ items: read(...args) }));
  t.mock.method(cosmos, 'queryFirst', async (...args) => read(...args)[0] ?? null);
  t.mock.method(cosmos, 'queryValue', async (container, spec, options) => {
    if (!spec.query.startsWith('SELECT VALUE COUNT(1) ')) throw new Error(`updates-store: not a count ${spec.query}`);
    return read(container, spec, options).length;
  });
  return calls;
}

function apply(row, operations) {
  const next = { ...row };
  for (const op of operations) {
    const field = op.path.slice(1);
    if (op.op === 'incr') next[field] = (next[field] || 0) + op.value;
    else next[field] = op.value;
  }
  return next;
}

/**
 * Mock the Cosmos calls the updates repository makes, over `rows`. `onQuery(store, items)` runs between
 * match and answer, where a row can change between listing and claiming; `pageSize` caps a page.
 */
function updatesStore(t, rows, { onQuery = null, pageSize = Infinity } = {}) {
  const store = new Map(rows.map(row => [String(row.id), { ...row }]));
  const patches = [];
  const queries = [];

  t.mock.method(cosmos, 'patch', async (container, id, pk, operations, condition) => {
    patches.push({ container, id: String(id), operations, condition });
    const row = store.get(String(id));
    if (!row) throw Object.assign(new Error('not found'), { code: 404 });
    if (condition && !conditionHolds(row, condition)) throw precondition();
    const next = apply(row, operations);
    store.set(String(id), next);
    return { ...next };
  });
  t.mock.method(cosmos, 'query', async (container, spec, options = {}) => {
    cosmos.assertQuerySpec(spec, container);
    queries.push({ spec, options });
    const matched = answer([...store.values()].map(row => ({ ...row })), spec);
    const offset = Number(options.continuationToken || 0);
    const size = Math.min(options.maxItemCount || matched.length, pageSize);
    const end = offset + size;
    const items = matched.slice(offset, end);
    if (onQuery) onQuery(store, items);
    return {
      items,
      continuationToken: end < matched.length ? String(end) : undefined,
      requestCharge: 0
    };
  });
  t.mock.method(cosmos, 'readItem', async (container, id) => {
    const row = store.get(String(id));
    return row ? { ...row } : null;
  });
  // Whole-item writes as Cosmos answers them: a create over a stored id is a 409, a replace off an
  // old etag a 412. `writes` records each attempt, landed or not.
  const writes = [];
  let etags = 0;
  const stamp = (item) => ({ ...item, _etag: `"w${++etags}"` });
  t.mock.method(cosmos, 'create', async (container, item) => {
    writes.push({ op: 'create', id: String(item.id) });
    if (store.has(String(item.id))) throw Object.assign(new Error('conflict'), { code: 409 });
    const row = stamp(item);
    store.set(String(item.id), row);
    return { ...row };
  });
  t.mock.method(cosmos, 'replace', async (container, id, pk, item, etag) => {
    writes.push({ op: 'replace', id: String(id), etag });
    const row = store.get(String(id));
    if (!row) throw Object.assign(new Error('not found'), { code: 404 });
    if (row._etag !== etag) throw precondition();
    const next = stamp(item);
    store.set(String(id), next);
    return { ...next };
  });

  return { store, patches, queries, writes, row: (id) => store.get(String(id)) };
}

module.exports = { updatesStore, evaluate, fakeWhereQuery, fakeAclReads };
