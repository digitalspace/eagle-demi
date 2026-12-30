'use strict';

/**
 * Native lists over AI Search: the index picks the matching ids, then Cosmos re-reads the rows so
 * each record's field dials still apply. See /demi/search/list-reads/.
 */

const aiSearch = require('./ai-search');
const { documentsAcl, NOT_UPDATE_IMAGE, NOT_DELETED_DOCUMENT } = require('./document-query');
const { filterFor, inClause, quote } = require('../helpers/access-odata');
const { nativeCriteria, rangeBound, cosmosKind } = require('../helpers/native-query');
const { dialAllows } = require('../helpers/dial');
const { inList, selectWhere, selectFor, fetchAll } = require('../repositories/_sql');
const { NAME_CONTAINS_FIELDS, nameContainsClause, presenceTerm } = require('./eagle-query');
const { levelOf } = require('../vis/level');
const { storedFieldsOf } = require('../vis/catalog/index-projects-renames');
const updates = require('../repositories/updates');
const { notificationCriteria } = require('../repositories/parent-gate');
const { logger } = require('../utils/logger');

/** Most ranked ids one keyword list reads: one service request, never a second. */
const ID_PAGE = aiSearch.SERVICE_MAX_TOP;

// A `<field>Tokens` column is its field again under the filename analyzer (data sources).
const TOKEN_TWINS = Object.freeze({
  nameTokens: 'name', fileNameTokens: 'documentFileName', displayNameTokens: 'displayName', descriptionTokens: 'description'
});

/** The stored fields behind an index's `searchFields` list. */
const searchedOf = searchFields => [...new Set(searchFields.split(',').map(column => TOKEN_TWINS[column] || column))];

const keywordSearched = dataset => searchedOf(aiSearch.KEYWORD_INDEXES[dataset].searchFields);

const badRequest = message => Object.assign(new Error(message), { status: 400 });

/**
 * The `activities` index filter: role ACL, project scope by the Eagle and DEMI ids an update can be stored
 * under, the parent gate, and the publish gate `updates.liveCriteria` applies to the container.
 */
async function updatesIndexAcl(access) {
  const acl = filterFor(await updates.inEagleIdSpace(access), 'projectId');
  if (acl.empty) return acl;
  const clauses = acl.filter ? [`(${acl.filter})`] : [];
  // The repository's parent gate, so the index's count cannot describe rows the page will not hold.
  const hidden = await updates.hiddenParentIds(access);
  // `inClause` quotes each id: a stored id is data, and a quote in one must not rewrite the filter.
  if (hidden.length) clauses.push(`not ${inClause('projectId', hidden)}`);
  if (updates.isLiveGated(access)) {
    const now = new Date().toISOString();
    // On `publishDate` alone, as updates.liveCriteria: a gated row without one stays hidden.
    clauses.push(`(status eq null or (status eq ${quote(updates.PUBLISHED)} and publishDate le ${now}))`);
  }
  return { ...acl, filter: clauses.length ? clauses.join(' and ') : acl.filter };
}

/**
 * Per index: its search, the search options its list spec takes, the ACL column, and native filter field ->
 * filterable column. A keyword hit needs every `searched` field visible to the caller, since the matched field is not reported.
 */
const INDEX_MAPS = Object.freeze({
  projects: {
    search: opts => aiSearch.searchProjects(opts),
    options: ['fuzzy', 'highlight'],
    // The `/search` row's shape: `name` falls back to the `displayName` marks, as its value does.
    highlighted: ({ name, displayName, description } = {}) => ({ name: name || displayName || '', description: description || '' }),
    partitionField: 'id',
    columns: {
      projectType: 'type',
      region: 'region',
      projectState: 'status',
      proponentName: 'proponent',
      proponentId: 'proponentId',
      'eacDecision._id': 'eacDecisionId',
      'currentPhaseName._id': 'currentPhaseNameId',
      'CEAAInvolvement._id': 'ceaaInvolvementId',
      decisionDate: 'decisionDate',
      sector: 'sector',
      dateUpdated: 'dateUpdated'
    },
    collections: { phaseIds: 'phaseIds' },
    types: { decisionDate: 'date', dateUpdated: 'date' },
    // Matched in the index so a hit ranked past the id page is not lost; Cosmos still re-checks it.
    contains: { name: NAME_CONTAINS_FIELDS.Project },
    searched: [...new Set(aiSearch.PROJECT_SEARCH_FIELDS.split(',')
      .flatMap(storedFieldsOf))]
  },
  activities: {
    search: opts => aiSearch.searchActivities(opts),
    options: ['fuzzy'],
    partitionField: 'projectId',
    acl: updatesIndexAcl,
    columns: { projectId: 'projectId', type: 'type', dateAdded: 'dateAdded', documentUrl: 'documentUrl' },
    types: { dateAdded: 'date' },
    searched: keywordSearched('activities')
  },
  // No project axis, like `notifications.SCOPE_FIELD`: role ACL is the whole filter.
  'project-notifications': {
    search: opts => aiSearch.searchNotifications(opts),
    options: ['fuzzy'],
    partitionField: null,
    columns: { type: 'type', region: 'region', pcp: 'pcp', decision: 'decision' },
    searched: keywordSearched('notifications')
  },
  // Paged mode. `types` names columns whose values go unquoted; `sorts` is sort key -> column;
  // `contains` is a text filter's field -> the searchable columns its words must match in.
  documents: {
    paged: true,
    search: opts => aiSearch.searchDocumentIds(opts),
    // Whole hits from the two-leg search, for their marks and, with `projectNames`, the documents of matching projects.
    hits: async (access, opts, projectNames) => {
      const projectFilter = projectNames && opts.keywords ? await projectNameScope(access, opts.keywords) : undefined;
      const { items, count } = await aiSearch.searchDocuments({ ...opts, projectFilter, matchAll: !opts.keywords });
      return { ids: items.map(hit => String(hit.id)), count, hits: items };
    },
    options: ['fuzzy', 'highlight', 'projectNames'],
    highlighted: (marks = {}) => marks,
    partitionField: 'projectId',
    acl: documentsAcl,
    // The same gate on the Cosmos reads, `cosmosServes` lists and every page re-read.
    criteria: notificationCriteria,
    always: [NOT_UPDATE_IMAGE, NOT_DELETED_DOCUMENT],
    searchVis: 'searchVis',
    columns: {
      projectId: 'projectId',
      typeId: 'typeId',
      milestoneId: 'milestoneId',
      projectPhaseId: 'projectPhaseId',
      documentAuthorTypeId: 'documentAuthorTypeId',
      isFeatured: 'isFeatured',
      legislation: 'legislation',
      documentSource: 'documentSource',
      datePosted: 'datePosted'
    },
    types: { isFeatured: 'boolean', legislation: 'int', datePosted: 'date' },
    sorts: {
      datePosted: 'datePosted',
      displayName: 'displayNameSort',
      sortOrder: 'sortOrder',
      type: 'type',
      milestone: 'milestone',
      projectPhase: 'projectPhase',
      documentAuthorType: 'documentAuthorType',
      isPublished: 'isPublished',
      legislation: 'legislation',
      isFeatured: 'isFeatured',
      documentAuthor: 'documentAuthorSort'
    },
    contains: { displayName: NAME_CONTAINS_FIELDS.Document },
    // Most rows hold sortOrder 0, so the staff order falls back to newest first, then by name. Uploads
    // share their day's midnight `datePosted`; Eagle rows hold no `createdAt` and keep their `id` order.
    tiebreaks: { sortOrder: () => 'datePosted desc, displayNameSort asc', datePosted: dir => `createdAt ${dir}` },
    defaultOrderby: 'datePosted desc, createdAt desc',
    // Cosmos indexes no `datePosted` or `displayName` and cannot compare typed values held as
    // strings, so it serves only one project's plain list and an `ids=` read.
    cosmosServes: parsed => !parsed.q && !parsed.sort && !typedFilter(INDEX_MAPS.documents, parsed) &&
      !Object.keys(parsed.contains || {}).length &&
      Boolean(parsed.ids || (parsed.filters && parsed.filters.projectId)),
    searched: searchedOf(aiSearch.DOCUMENT_SEARCH_FIELDS)
  }
});

/** Leg two's project filter, as `/search/counts` builds it; undefined when the caller sees no project. */
async function projectNameScope(access, keywords) {
  const scope = filterFor(access, 'id');
  if (scope.empty) return undefined;
  // Lazy: project-dials imports this module.
  const { withoutDialHidden } = require('./project-dials');
  return withoutDialHidden(access, scope.filter, [], keywords, aiSearch.LEG_TWO_SEARCH_FIELDS);
}

/** Each hit's marks onto its re-read row, before redaction drops the parts whose field the row withholds. */
function withHighlights(map, rows, hits) {
  const marks = new Map(hits.map(hit => [String(hit.id), hit.highlighted]));
  for (const row of rows) row.highlighted = map.highlighted(marks.get(String(row.id)));
}

/** A filter or range on a column whose index type is not a string. */
function typedFilter(map, parsed) {
  const types = map.types || {};
  return Object.keys(parsed.filters || {}).some(field => types[field]) || (parsed.ranges || []).length > 0;
}

// Unquoted literals, so each value is checked against its type before any clause is built:
// `legislation=1) or (true` would otherwise close the ACL's parenthesis and void it.
const LITERALS = Object.freeze({
  boolean: value => (value === 'true' || value === 'false' ? value : null),
  int: value => (/^\d{1,4}$/.test(value) ? String(Number(value)) : null),
  date: value => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null)
});

/** Every typed value as its OData literal; throws a 400 on the first one its type refuses. */
function typedLiterals(map, parsed) {
  const types = map.types || {};
  const literal = (field, value) => {
    const rendered = LITERALS[types[field]](String(value));
    if (rendered === null) throw badRequest(`${field} cannot take ${JSON.stringify(String(value))}`);
    return rendered;
  };
  const filters = {};
  for (const [field, values] of Object.entries(parsed.filters || {})) {
    if (!types[field]) continue;
    if (types[field] === 'date') throw badRequest(`${field} takes a range, not a value`);
    if (types[field] === 'boolean' && values.length !== 1) throw badRequest(`${field} takes one value`);
    filters[field] = values.map(value => literal(field, value));
  }
  const ranges = (parsed.ranges || []).map(({ field, op, value }) => {
    if (types[field] !== 'date' || !map.columns[field]) throw badRequest(`cannot filter on a range of ${field}`);
    return `${map.columns[field]} ${op} ${rangeBound(op, literal(field, value))}`;
  });
  return { filters, ranges };
}

/**
 * OData twin of `andClauses`: each clause parenthesised so an `or` cannot bind across. Null means
 * unrestricted; OData has no `false`, so a caller that matches nothing must never reach here.
 */
function andOData(...clauses) {
  const parts = clauses.filter(Boolean);
  return parts.length ? parts.map(part => `(${part})`).join(' and ') : null;
}

/**
 * The index `$filter`. `empty: true` means match nothing and send no request; `filter: null` alone
 * is unrestricted. Throws 400 before building for a refused value or, paged, an unmapped field.
 */
function indexFilter(map, parsed, access, acl = filterFor(access, map.partitionField)) {
  const typed = typedLiterals(map, parsed);
  if (map.paged) {
    // Every flag is refused: the index has no flag clause, so a page re-read would drop rows the count still holds.
    const unmapped = Object.keys({ ...parsed.filters, ...parsed.presence }).find(field => !map.columns[field]) ||
      Object.keys(parsed.anyOf || {}).find(field => !(map.collections || {})[field]) ||
      Object.keys(parsed.flags || {})[0];
    if (unmapped) throw badRequest(`cannot filter on ${unmapped} here`);
    // The page re-read drops CONTAINS, so a text filter the index cannot match would vanish.
    const unmatched = Object.keys(parsed.contains || {}).find(field => !(map.contains || {})[field]);
    if (unmatched) throw badRequest(`cannot match text in ${unmatched} here`);
  }
  if (acl.empty) return { filter: null, empty: true };

  const clauses = [acl.filter, ...(map.always || [])];
  if (map.searchVis && parsed.q) clauses.push(`${map.searchVis} ge ${levelOf(access)}`);
  for (const [field, values] of Object.entries(parsed.filters || {})) {
    const column = map.columns[field];
    if (!column) continue;
    if (typed.filters[field]) {
      const terms = typed.filters[field].map(value => `${column} eq ${value}`);
      clauses.push(terms.length === 1 ? terms[0] : `(${terms.join(' or ')})`);
    } else {
      clauses.push(values.length === 1 ? `${column} eq ${quote(values[0])}` : inClause(column, values));
    }
  }
  for (const [field, values] of Object.entries(parsed.anyOf || {})) {
    const column = (map.collections || {})[field];
    if (column) clauses.push(`${column}/any(p: ${inClause('p', values)})`);
  }
  clauses.push(...typed.ranges);
  for (const [field, text] of Object.entries(parsed.contains || {})) {
    const columns = (map.contains || {})[field];
    if (!columns) continue;
    // Punctuation alone leaves no word, and a clause over no terms is a 400 from the service.
    const lucene = aiSearch.buildContainsQuery(text);
    if (lucene) clauses.push(nameContainsClause(columns, lucene));
  }
  // Cosmos re-reads presence as well, so a row the index lags on cannot slip through.
  for (const [field, present] of Object.entries(parsed.presence || {})) {
    if (map.columns[field]) clauses.push(presenceTerm(map.columns[field], [String(present)]));
  }
  if (parsed.ids) clauses.push(inClause('id', parsed.ids));
  return { filter: andOData(...clauses), empty: false };
}

/**
 * `$orderby`: the sort column and its `tiebreaks` entry for that direction, else relevance with `q`, else
 * the map's default; then `id` so pages never overlap and score ties order as on the envelope route.
 */
function indexOrderby(map, parsed) {
  if (!parsed.sort) return `${parsed.q ? 'search.score() desc' : map.defaultOrderby}, id`;
  const column = map.sorts[parsed.sort.field];
  if (!column) throw badRequest(`cannot sort on ${parsed.sort.field} here`);
  const dir = parsed.sort.desc ? 'desc' : 'asc';
  return [`${column} ${dir}`, map.tiebreaks?.[parsed.sort.field]?.(dir), 'id'].filter(Boolean).join(', ');
}

/** Every searched field visible to this caller on the row's own dials. */
function searchedVisible(map, access) {
  const level = levelOf(access);
  return { clause: map.searched.map(field => dialAllows(field, level)).join(' AND '), params: [] };
}

/**
 * Kind spec repository answering indexed lists from the index, the rest from `cosmosKind`. `store`
 * replaces it for gated containers (updates) and must add `readAll(access, {criteria, orderBy})`.
 */
function indexedKind({ index, container, entity, partitionField, defaultOrder, store: given, baseCriteria = [] }) {
  const map = INDEX_MAPS[index];
  if (!map) throw new Error(`[native-index] no field map for index ${index}`);
  const store = given || cosmosKind({ container, entity, partitionField, defaultOrder });
  const gate = async access => (map.criteria ? map.criteria(access) : []);
  const readAll = given ? given.readAll : async (access, { criteria, orderBy }) => fetchAll(container, selectWhere({
    access, partitionField, criteria: [...criteria, ...await gate(access)], select: selectFor(entity, access, partitionField), orderBy
  }));

  async function readMatches(access, parsed) {
    const { filter, empty } = indexFilter(map, parsed, access, map.acl ? await map.acl(access) : undefined);
    if (empty) return [];

    const top = Number.isInteger(parsed.idPage) && parsed.idPage > 0
      ? Math.min(parsed.idPage, ID_PAGE)
      : ID_PAGE;
    const orderby = parsed.sort ? undefined : indexOrderby(map, parsed);
    const { items } = await map.search({ keywords: parsed.q, fuzzy: parsed.fuzzy, filter, orderby, top });
    const ranked = [...new Set(items.map(hit => String(hit.id)))];
    if (ranked.length === 0) return [];

    // `q: null`: the index matched the keyword; Cosmos must not re-match it with CONTAINS.
    const { criteria, orderBy } = nativeCriteria({}, { ...parsed, q: null }, access);
    const rows = await readAll(access, {
      criteria: [...baseCriteria, ...criteria, inList('id', ranked, '@xid'), searchedVisible(map, access)],
      orderBy
    });
    if (parsed.highlight) withHighlights(map, rows, items);
    if (orderBy) return rows;
    const rank = new Map(ranked.map((id, i) => [id, i]));
    return rows.sort((a, b) => rank.get(String(a.id)) - rank.get(String(b.id)));
  }

  /**
   * Paged mode: one index request pages and counts. A typed filter re-checks only its dial, because
   * the query holds it as a string. No ORDER BY: rows take the index's order.
   */
  async function readPage(access, parsed) {
    if (parsed.pageSize > aiSearch.MAX_PAGE_ROWS) {
      throw badRequest(`pageSize takes at most ${aiSearch.MAX_PAGE_ROWS} on this list`);
    }
    const orderby = indexOrderby(map, parsed);
    const { filter, empty } = indexFilter(map, parsed, access, map.acl ? await map.acl(access) : undefined);
    if (empty) return { rows: [], count: 0 };

    const asked = { keywords: parsed.q, fuzzy: parsed.fuzzy, filter, orderby, top: parsed.pageSize, skip: parsed.pageNum * parsed.pageSize };
    const { ids, count, hits } = map.hits && parsed.q && (parsed.highlight || parsed.projectNames)
      ? await map.hits(access, asked, parsed.projectNames)
      : await map.search(asked);
    if (ids.length === 0) return { rows: [], count };

    const types = map.types || {};
    const level = levelOf(access);
    const plain = Object.fromEntries(Object.entries(parsed.filters).filter(([field]) => !types[field]));
    // `contains: {}` as `q: null`: the index matched the words, so Cosmos re-checks only their dials.
    const { criteria } = nativeCriteria({}, {
      ...parsed, q: null, sort: null, filters: plain, ranges: [], contains: {}
    }, access);
    const dialOnly = [...new Set([
      ...Object.keys(parsed.filters).filter(field => types[field]),
      ...(parsed.ranges || []).map(range => range.field), ...(parsed.sort ? [parsed.sort.field] : []),
      ...Object.keys(parsed.contains || {}).flatMap(field => searchedOf(map.contains[field].join(',')))
    ])].map(field => ({ clause: dialAllows(field, level), params: [] }));

    const rows = await readAll(access, {
      criteria: [
        ...baseCriteria, ...criteria, ...dialOnly, inList('id', ids, '@xid'),
        ...(parsed.q ? [searchedVisible(map, access)] : [])
      ]
    });
    if (rows.length < ids.length) {
      // Index lag or a dial on a filter field; the page is short, never wider.
      logger.warn(`[native-index] ${index} page re-read held fewer rows than the index returned`, {
        index, ids: ids.length, rows: rows.length
      });
    }
    if (parsed.highlight && hits) withHighlights(map, rows, hits);
    const rank = new Map(ids.map((id, i) => [id, i]));
    return { rows: rows.sort((a, b) => rank.get(String(a.id)) - rank.get(String(b.id))), count };
  }

  // list and count of one request get the same `parsed`, so they share one index and Cosmos read.
  const reads = new WeakMap();
  function matches(access, parsed) {
    if (!reads.has(parsed)) reads.set(parsed, map.paged ? readPage(access, parsed) : readMatches(access, parsed));
    return reads.get(parsed);
  }
  const usesIndex = ({ parsed } = {}) => Boolean(parsed && (map.paged ? !map.cosmosServes(parsed) : parsed.q));
  const withBase = async (access, args) => ({ ...args, criteria: [...baseCriteria, ...await gate(access), ...args.criteria] });

  return {
    ...store,
    async list(access, args) {
      if (!usesIndex(args)) return store.list(access, await withBase(access, args));
      if (map.paged) return (await matches(access, args.parsed)).rows;
      const start = args.pageNum * args.pageSize;
      return (await matches(access, args.parsed)).slice(start, start + args.pageSize);
    },
    async count(access, args) {
      if (!usesIndex(args)) return store.count(access, await withBase(access, args));
      if (map.paged) return (await matches(access, args.parsed)).count;
      return (await matches(access, args.parsed)).length;
    }
  };
}

module.exports = { ID_PAGE, INDEX_MAPS, andOData, indexFilter, indexedKind, updatesIndexAcl };
