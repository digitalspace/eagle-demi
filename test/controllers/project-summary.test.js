'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const controller = require('../../src/controllers/project-summary');
const projectsRepo = require('../../src/repositories/projects');
const summariesRepo = require('../../src/repositories/projectSummaries');
const config = require('../../src/config');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { mockRes } = require('../helpers/mock-res');
const { useConfig } = require('../helpers/use-config');

const RECORD = {
  id: '272', projectId: '272', generatedAt: '2026-09-09T02:00:00Z',
  // The generator's assertion that every cited document was public. The write route refuses a record
  // that omits it.
  sourceAccess: 'public',
  model: 'gpt-4.1-mini', pricedAs: 'gpt-4.1-mini', estimatedCostCad: 0.08,
  facts: { documentTotal: 2158, keyDocuments: [{ role: 'certificate', documentId: 'docB', displayName: 'Certificate' }] },
  sections: { status: { sentence: 'A sentence.', citations: [1] } },
  citations: [{ n: 1, chunkId: 'docB::p2::c0', documentId: 'docB', pageNumber: 2 }]
};

const req = (id, body) => ({ params: { id }, query: {}, body });

const OPEN = { id: 'docB', projectId: '272', read: ['staff', 'public'] };
const CLOSED = { id: 'docC', projectId: '272', read: ['staff'] };

/**
 * The documents container, honouring the id list, the project list and the role arm of the query.
 * Returns the number of ids each read asked for.
 */
function storeDocuments(t, rows) {
  forgetParents();
  t.after(forgetParents);
  const reads = [];
  t.mock.method(cosmos, 'query', async (container, spec) => {
    if (container !== 'documents') return { items: [] };
    const bound = prefix => spec.parameters.filter(p => p.name.startsWith(prefix)).map(p => p.value);
    const [ids, projectIds, roles] = [bound('@did'), bound('@dpid'), bound('@role')];
    const roleArm = spec.query.includes('r IN c.read WHERE r IN (');
    reads.push(ids.length);
    return {
      items: rows.filter(row => ids.includes(row.id))
        .filter(row => !projectIds.length || projectIds.includes(row.projectId))
        .filter(row => !roleArm || row.read.some(role => roles.includes(role)))
    };
  });
  return reads;
}

/** GET the stored `record` of project 272. */
async function getSummary(t, record, user) {
  useConfig(t, { summaryEnabled: true });
  t.mock.method(projectsRepo, 'getById', async () => ({ id: '272', name: 'Site C' }));
  t.mock.method(summariesRepo, 'getById', async () => record);
  const res = mockRes();
  await controller.getProjectSummary({ ...req('272'), user }, res);
  return res;
}

test('GET /projects/:id/summary', async (t) => {
  const originalEnabled = config.summaryEnabled;
  t.afterEach(() => { config.summaryEnabled = originalEnabled; });

  await t.test('404s when the caller cannot read the project', async () => {
    // The record carries no ACL of its own, so the project read under the caller's access comes first.
    config.summaryEnabled = true;
    t.mock.method(projectsRepo, 'getById', async () => null);
    let summaryReads = 0;
    t.mock.method(summariesRepo, 'getById', async () => { summaryReads++; return RECORD; });

    const res = mockRes();
    await controller.getProjectSummary(req('272'), res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(summaryReads, 0, 'the record is not even read for a project it cannot see');
  });

  await t.test('404s with no_summary when the project has no stored record', async () => {
    // A distinct body from "project not found": the page renders facts either way, but only one of
    // the two means "run the generator".
    config.summaryEnabled = true;
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272', name: 'Site C' }));
    t.mock.method(summariesRepo, 'getById', async () => null);

    const res = mockRes();
    await controller.getProjectSummary(req('272'), res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res.body.error, 'no_summary');
  });

  await t.test('reports the feature flag rather than a missing record', async () => {
    config.summaryEnabled = false;
    const res = mockRes();
    await controller.getProjectSummary(req('272'), res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, { summary: null, reason: 'disabled' });
  });

  await t.test('returns the stored record unchanged', async (tt) => {
    storeDocuments(tt, [OPEN]);

    const res = await getSummary(tt, RECORD);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, RECORD);
  });

  await t.test('withholds a record that does not assert public sources', async (tt) => {
    // Stored records the write gate never checked exist, so the read side checks the same
    // public-sources claim.
    storeDocuments(tt, [OPEN]);
    const { sourceAccess, ...stale } = RECORD;

    const res = await getSummary(tt, stale);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res.body.error, 'no_summary');
    assert.strictEqual(sourceAccess, 'public', 'the field the stale record is missing');
  });

  await t.test('looks the record up by the DEMI id, not the id in the URL', async (tt) => {
    // eagle-public holds Eagle ObjectIds; the record is stored under the DEMI project id. Keying on
    // the URL id would 404 every request that arrived through an Eagle id.
    config.summaryEnabled = true;
    storeDocuments(tt, [OPEN]);
    t.mock.method(projectsRepo, 'getByEagleId', async () => ({ id: '272', name: 'Site C' }));
    let lookedUp = null;
    t.mock.method(summariesRepo, 'getById', async (id) => { lookedUp = id; return RECORD; });

    await controller.getProjectSummary(req('588511a0aaecd9001b82316d'), mockRes());

    assert.strictEqual(lookedUp, '272');
  });
});

// Every place the generator writes a document id, each naming the closed document and nothing else new.
const NAMES_CLOSED = {
  'a citation': { citations: [...RECORD.citations, { n: 2, chunkId: 'docC::p1::c0', documentId: 'docC' }] },
  'a fact': { facts: { ...RECORD.facts, inspections: { count: 1, latest: { documentId: 'docC' } } } },
  'a section waiting for its text': { sectionSources: { conditions: { documentId: 'docC', displayName: 'Schedule B' } } },
  'a section source': { sections: { ...RECORD.sections, compliance: { sourceDocumentId: 'docC', items: [] } } },
  'an amendment': { sections: { ...RECORD.sections, amendments: [{ documentId: 'docC', sentence: 'A change.', citations: [1] }] } },
  'the failed-amendments text': { sectionErrors: { amendments: 'truncated: docB; no_text: docB, docC' } }
};

test('GET /projects/:id/summary checks each document the record names', async (t) => {
  for (const [place, change] of Object.entries(NAMES_CLOSED)) {
    await t.test(`withholds a record naming an unreadable document in ${place}`, async (tt) => {
      storeDocuments(tt, [OPEN, CLOSED]);

      const res = await getSummary(tt, { ...RECORD, ...change });

      assert.strictEqual(res.statusCode, 404);
      assert.deepStrictEqual(res.body, { error: 'no_summary' });
    });
  }

  await t.test('a caller who can read the closed document still gets the record', async (tt) => {
    storeDocuments(tt, [OPEN, CLOSED]);

    const res = await getSummary(tt, { ...RECORD, ...NAMES_CLOSED['a citation'] }, { realm_access: { roles: ['staff'] } });

    assert.strictEqual(res.statusCode, 200);
  });

  await t.test('withholds a record naming a document that moved to another project', async (tt) => {
    storeDocuments(tt, [{ ...OPEN, projectId: '999' }]);

    const res = await getSummary(tt, RECORD);

    assert.strictEqual(res.statusCode, 404);
  });

  await t.test('a federal registry document does not withhold the record', async (tt) => {
    storeDocuments(tt, [OPEN]);

    const res = await getSummary(tt, {
      ...RECORD,
      sections: { ...RECORD.sections, federal: { source: 'iaac', sourceDocumentId: 'iaac:158078', items: [] } },
      citations: [...RECORD.citations, { n: 2, chunkId: 'iaac:158078:3', documentId: 'iaac:158078' }]
    });

    assert.strictEqual(res.statusCode, 200);
  });

  await t.test('a record naming many documents is checked in bounded reads', async (tt) => {
    const rows = Array.from({ length: 450 }, (_, i) => ({ ...OPEN, id: `doc${i}` }));
    const reads = storeDocuments(tt, [OPEN, ...rows]);

    const res = await getSummary(tt, { ...RECORD, facts: { amendments: rows.map(row => ({ documentId: row.id })) } });

    assert.strictEqual(res.statusCode, 200);
    assert.ok(Math.max(...reads) <= 200, `ids per read: ${reads}`);
  });
});

test('PUT /projects/:id/summary', async (t) => {
  await t.test('404s when the caller cannot read the project', async () => {
    t.mock.method(projectsRepo, 'getById', async () => null);
    let writes = 0;
    t.mock.method(summariesRepo, 'upsert', async (r) => { writes++; return r; });

    const res = mockRes();
    await controller.putProjectSummary(req('272', RECORD), res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(writes, 0);
  });

  await t.test('400s a body that is not a summary record', async () => {
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272' }));
    let writes = 0;
    t.mock.method(summariesRepo, 'upsert', async (r) => { writes++; return r; });

    const res = mockRes();
    await controller.putProjectSummary(req('272', { sections: {}, citations: [] }), res);

    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /generatedAt/);
    assert.strictEqual(writes, 0);
  });

  await t.test('400s a record that does not assert public sources', async () => {
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272' }));
    let writes = 0;
    t.mock.method(summariesRepo, 'upsert', async (r) => { writes++; return r; });

    for (const sourceAccess of [undefined, 'staff', true]) {
      const res = mockRes();
      await controller.putProjectSummary(req('272', { ...RECORD, sourceAccess }), res);

      assert.strictEqual(res.statusCode, 400, `sourceAccess ${JSON.stringify(sourceAccess)}`);
      assert.match(res.body.error, /sourceAccess/);
    }
    assert.strictEqual(writes, 0);
  });

  await t.test('400s a body whose citations are not a list', async () => {
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272' }));
    const res = mockRes();
    await controller.putProjectSummary(
      req('272', { ...RECORD, citations: 'one' }), res);

    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /citations/);
  });

  await t.test('400s a body citing a source its own citation list does not hold', async () => {
    // A citation past the end of the list renders as a dead footnote. Both sides are in the body,
    // so this check belongs here and the grounding checks do not.
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272' }));
    let writes = 0;
    t.mock.method(summariesRepo, 'upsert', async (r) => { writes++; return r; });

    const res = mockRes();
    await controller.putProjectSummary(req('272', {
      ...RECORD,
      sections: { conditions: { items: [{ title: 'Water quality', citations: [1, 2] }] } }
    }), res);

    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /outside 1\.\.1/);
    assert.strictEqual(writes, 0);
  });

  await t.test('stores under the resolved project, never the id the body claims', async () => {
    // Otherwise a body naming project 999 would be written into that project's partition through
    // project 272's ACL check.
    t.mock.method(projectsRepo, 'getById', async () => ({ id: '272' }));
    let stored = null;
    t.mock.method(summariesRepo, 'upsert', async (record) => { stored = record; return record; });

    const res = mockRes();
    await controller.putProjectSummary(
      req('272', { ...RECORD, id: '999', projectId: '999' }), res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(stored.id, '272');
    assert.strictEqual(stored.projectId, '272');
  });
});
