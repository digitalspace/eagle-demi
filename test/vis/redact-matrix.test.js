'use strict';

process.env.NODE_ENV = 'test';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');

const { visible, effectiveVis, redactForAccess, redactAllForAccess } = require('../../src/vis/redact');
const { resolveAccess, canRead } = require('../../src/helpers/access-sql');
const config = require('../../src/config');
const { code } = require('../helpers/router-source');

// The redactor allowlists `sources.*` by ENRICHMENT_SOURCES; test deploys name wildfire.
config.enrichmentSources = ['wildfire'];

const REDACT_PATH = path.join(__dirname, '..', '..', 'src', 'vis', 'redact.js');

/** A stored project row as Cosmos hands it back, written out by hand. */
function storedRow(overrides = {}) {
  return {
    id: '207',
    name: 'Coal Mountain',
    projectLead: 'Alex Lead',
    complianceLead: 'Casey Compliance',
    read: ['public', 'sysadmin', 'staff'],
    isPublished: true,
    sources: { track: { track_project_id: 207 }, wildfire: { fires: 2 } },
    _rid: 'abc==',
    _self: 'dbs/x/colls/y/docs/z',
    _attachments: 'attachments/',
    _ts: 1756300000,
    _etag: '"0000-1111"',
    ...overrides
  };
}

test('redactForAccess', async (t) => {
  await t.test('a level 4 caller sees the public fields and not the ACL', () => {
    const out = redactForAccess('projects', storedRow(), { level: 4 });
    assert.strictEqual(out.name, 'Coal Mountain');
    assert.strictEqual('projectLead' in out, false);
    assert.strictEqual('read' in out, false);
    assert.strictEqual('_rid' in out, false);
    assert.strictEqual('_self' in out, false);
    assert.strictEqual('_attachments' in out, false);
    assert.strictEqual('_ts' in out, false);
    assert.strictEqual('_etag' in out, false);
    assert.strictEqual('complianceLead' in out, false);
  });

  await t.test('level 0 runs the same loop', () => {
    // Level 0 sees every field, but through the loop: an `if (level === 0) return record`
    // shortcut fails on the uncatalogued key and the derived isPublished below.
    const row = storedRow({ notInTheCatalog: 'x', read: ['staff'], isPublished: true });
    const out = redactForAccess('projects', row, { level: 0 });
    assert.strictEqual('notInTheCatalog' in out, false);
    assert.strictEqual(out.isPublished, false);
    assert.deepStrictEqual(out.read, ['staff']);
    assert.strictEqual(out.complianceLead, 'Casey Compliance');
    assert.strictEqual(out._etag, '"0000-1111"');
  });

  await t.test('an unknown entity throws for every level', () => {
    assert.throws(() => redactForAccess('widgets', storedRow(), { level: 0 }), /no field catalog/);
    assert.throws(() => redactForAccess('widgets', storedRow(), { level: 4 }), /no field catalog/);
  });

  await t.test('a missing level is treated as anonymous', () => {
    const out = redactForAccess('projects', storedRow(), {});
    assert.strictEqual('complianceLead' in out, false);
    assert.strictEqual('_etag' in out, false);
    assert.strictEqual(out.name, 'Coal Mountain');
  });

  await t.test('an uncatalogued key is removed', () => {
    const out = redactForAccess('projects', storedRow({ notInTheCatalog: 'x' }), { level: 0 });
    assert.strictEqual('notInTheCatalog' in out, false);
  });

  await t.test('a dial restricts below defaultVis', () => {
    const row = storedRow({ vis: { projectLead: 1 } });
    assert.strictEqual('projectLead' in redactForAccess('projects', row, { level: 4 }), false);
    assert.strictEqual('projectLead' in redactForAccess('projects', row, { level: 2 }), false);
    assert.strictEqual(redactForAccess('projects', row, { level: 1 }).projectLead, 'Alex Lead');
    assert.strictEqual(redactForAccess('projects', row, { level: 0 }).projectLead, 'Alex Lead');
  });

  await t.test('a stored copy is hidden under the dial of the field it copies', () => {
    const row = storedRow({ eacDecision: { _id: 'd1', name: 'Approved' }, eacDecisionSort: 'Approved', vis: { eacDecision: 1 } });
    assert.strictEqual('eacDecisionSort' in redactForAccess('projects', row, { level: 4 }), false);
    assert.strictEqual('eacDecisionSort' in redactForAccess('projects', row, { level: 2 }), false);
    assert.strictEqual(redactForAccess('projects', row, { level: 1 }).eacDecisionSort, 'Approved');
    assert.strictEqual(redactForAccess('projects', storedRow({ eacDecisionSort: 'Approved' }), { level: 4 }).eacDecisionSort, 'Approved');
  });

  await t.test('a block child of a stored copy is hidden under the dial of the field it copies', () => {
    const row = storedRow({ legislation_2018: { name: 'Coal Mountain', eacDecisionSort: 'Approved' }, vis: { eacDecision: 1 } });
    const block = redactForAccess('projects', row, { level: 4 }).legislation_2018;
    assert.strictEqual(block.name, 'Coal Mountain');
    assert.strictEqual('eacDecisionSort' in block, false);
  });

  await t.test('a dial cannot exceed maxVis', () => {
    const row = storedRow({ vis: { read: 4 } });
    assert.strictEqual('read' in redactForAccess('projects', row, { level: 4 }), false);
    assert.strictEqual('read' in redactForAccess('projects', row, { level: 2 }), false);
  });

  await t.test('an invalid dial falls back to defaultVis', () => {
    for (const dial of ['yes', -3, 1.5, null, 9]) {
      const row = storedRow({ vis: { name: dial } });
      assert.strictEqual(redactForAccess('projects', row, { level: 4 }).name, 'Coal Mountain',
        `dial ${JSON.stringify(dial)} should fall back to defaultVis`);
    }
  });

  await t.test('cacEmail is public only while the CAC is published', () => {
    const published = storedRow({ cacEmail: 'cac@example.invalid', projectCACPublished: true });
    const withheld = storedRow({ cacEmail: 'cac@example.invalid', projectCACPublished: false });

    assert.strictEqual(redactForAccess('projects', published, { level: 4 }).cacEmail, 'cac@example.invalid');
    assert.strictEqual('cacEmail' in redactForAccess('projects', withheld, { level: 4 }), false);

    // The predicate WIDENS: level 2 is already inside defaultVis, so it sees the field either way.
    assert.strictEqual(redactForAccess('projects', published, { level: 2 }).cacEmail, 'cac@example.invalid');
    assert.strictEqual(redactForAccess('projects', withheld, { level: 2 }).cacEmail, 'cac@example.invalid');
  });

  await t.test('a dial beats the predicate', () => {
    const row = storedRow({
      cacEmail: 'cac@example.invalid', projectCACPublished: true, vis: { cacEmail: 0 }
    });
    assert.strictEqual('cacEmail' in redactForAccess('projects', row, { level: 4 }), false);
    assert.strictEqual('cacEmail' in redactForAccess('projects', row, { level: 2 }), false);
  });

  await t.test('a credential does not widen the field plane', () => {
    // A credential is a ROW-plane grant: it admits the holder to the record and stops there. Their
    // own level still decides which attributes they see, so a BCeID holder reads the row at 4.
    const credential = {
      id: 'cred-1',
      party: { type: 'user', id: 'bceid-sub-1' },
      scope: { type: 'project', ids: ['207'] },
      levels: [1, 2],
      start: new Date(Date.now() - 86400000).toISOString(),
      end: new Date(Date.now() + 86400000).toISOString(),
      revokedAt: null
    };
    const row = storedRow({ read: ['staff', 'sysadmin'], isPublished: false });
    const access = resolveAccess({
      user: { sub: 'bceid-sub-1', preferred_username: 'external.person' },
      credentials: [credential]
    });

    assert.strictEqual(canRead(row, access, 'id'), true, 'the row plane admits the holder');
    assert.strictEqual(access.level, 4, 'and the credential grants no level of its own');

    const out = redactForAccess('projects', row, access);
    assert.strictEqual(out.name, 'Coal Mountain');
    assert.strictEqual('complianceLead' in out, false, 'defaultVis 2 stays out of reach');
    assert.strictEqual('read' in out, false);
    assert.strictEqual('vis' in out, false);
    assert.strictEqual('readLevel' in out, false, 'a level-2 grant does not make the holder signed-in staff');

    // Not vacuous: real staff reading the same row get the level the holder was refused.
    const staff = resolveAccess({ user: { sub: 'staff-sub-1', realm_access: { roles: ['staff'] } } });
    assert.strictEqual(redactForAccess('projects', row, staff).readLevel, 'staff');
  });

  await t.test('the dial map is withheld from everyone below level 0', () => {
    // Handing it out at level 2 would name the fields restricted below 2
    // (/demi/access/attribute-level-access/ "Catalog").
    for (const level of [1, 2, 3, 4]) {
      const out = redactForAccess('projects', storedRow({ vis: { name: 1 } }), { level });
      assert.strictEqual('vis' in out, false, `level ${level} must not see the dial map`);
    }
  });

  await t.test('isPublished is derived, not copied', () => {
    const published = redactForAccess('projects', { read: ['public'], isPublished: false }, { level: 4 });
    assert.strictEqual(published.isPublished, true);

    const withheld = redactForAccess('projects', { read: ['staff'], isPublished: true }, { level: 4 });
    assert.strictEqual(withheld.isPublished, false);

    const noAcl = redactForAccess('projects', { isPublished: true }, { level: 4 });
    assert.strictEqual(noAcl.isPublished, true);
  });

  await t.test('the dotted enrichment key survives while its parent does not', () => {
    const out = redactForAccess('projects', storedRow(), { level: 4 });
    assert.deepStrictEqual(out.sources, { wildfire: { fires: 2 } });
  });

  await t.test('a parent with no visible child is dropped entirely', () => {
    const out = redactForAccess('projects', storedRow({ sources: { track: { a: 1 } } }), { level: 4 });
    assert.strictEqual('sources' in out, false);
  });

  await t.test('redactAllForAccess maps every row', () => {
    const out = redactAllForAccess('projects', [storedRow(), storedRow({ id: '208' })], { level: 4 });
    assert.strictEqual(out.length, 2);
    assert.deepStrictEqual(out.map(r => r.id), ['207', '208']);
    assert.strictEqual('read' in out[0], false);
    assert.strictEqual('read' in out[1], false);
  });
});

test('sources.nrpti publishes only while ENRICHMENT_SOURCES names it', async (t) => {
  const row = storedRow({ sources: { wildfire: { fires: 2 }, nrpti: { recordCounts: { order: 3 } } } });
  t.after(() => { config.enrichmentSources = ['wildfire']; });

  await t.test('dropped when the list names wildfire only', () => {
    config.enrichmentSources = ['wildfire'];
    assert.deepStrictEqual(redactForAccess('projects', row, { level: 4 }).sources, { wildfire: { fires: 2 } });
  });

  await t.test('kept when the list names nrpti', () => {
    config.enrichmentSources = ['wildfire', 'nrpti'];
    assert.deepStrictEqual(redactForAccess('projects', row, { level: 4 }).sources.nrpti, { recordCounts: { order: 3 } });
  });
});

test('NRPTI rows', async (t) => {
  const source = { system: 'nrpti', upstream: 'bcogc', id: 'n1', updatedAt: '2026-11-01T00:00:00.000Z' };
  const record = {
    id: 'nrpti-n1', projectId: '207', kind: 'order', title: 'Order 12', issuedTo: 'Pat Person',
    source, read: ['public', 'staff', 'sysadmin']
  };
  const mine = { id: 'g1:207', projectId: '207', mineId: 'g1', name: 'Coal Mountain Mine', source, read: ['public'] };

  await t.test('an anonymous regulatory record holds no recipient, upstream ref or ACL', () => {
    const out = redactForAccess('regulatoryRecords', record, {});
    assert.strictEqual(out.title, 'Order 12');
    assert.strictEqual('issuedTo' in out, false);
    assert.strictEqual('source' in out, false);
    assert.strictEqual('read' in out, false);
  });

  await t.test('staff see the recipient', () => {
    assert.strictEqual(redactForAccess('regulatoryRecords', record, { level: 2 }).issuedTo, 'Pat Person');
  });

  await t.test('an anonymous mine holds no upstream ref or ACL', () => {
    const out = redactForAccess('mines', mine, {});
    assert.strictEqual(out.name, 'Coal Mountain Mine');
    assert.strictEqual('source' in out, false);
    assert.strictEqual('read' in out, false);
  });

  await t.test('no dial publishes mine permits or the upstream ref', () => {
    const row = { ...mine, permits: [{ permitNo: 'C-1' }], vis: { permits: 4, source: 4 } };
    for (const level of [3, 4]) {
      const out = redactForAccess('mines', row, { level });
      assert.deepStrictEqual(['permits', 'source'].filter(field => field in out), [], `level ${level}`);
    }
    assert.deepStrictEqual(redactForAccess('mines', row, { level: 2 }).permits, [{ permitNo: 'C-1' }]);
  });
});

test('effectiveVis and visible', async (t) => {
  await t.test('visible is a plain level comparison', () => {
    assert.strictEqual(visible(4, 4), true);
    assert.strictEqual(visible(4, 2), false);
    assert.strictEqual(visible(0, 0), true);
    assert.strictEqual(visible(2, 4), true);
  });

  await t.test('effectiveVis clamps a valid dial to maxVis and rejects the rest', () => {
    const entry = { defaultVis: 4, maxVis: 4 };
    assert.strictEqual(effectiveVis(entry, undefined), 4);
    assert.strictEqual(effectiveVis(entry, 1), 1);
    assert.strictEqual(effectiveVis(entry, 'yes'), 4);
    assert.strictEqual(effectiveVis(entry, -3), 4);
    assert.strictEqual(effectiveVis({ defaultVis: 0, maxVis: 0 }, 4), 0);
    assert.strictEqual(effectiveVis({ defaultVis: 2, maxVis: 4 }, undefined), 2);
    assert.strictEqual(effectiveVis({ defaultVis: 2, maxVis: 4 }, 4), 4);
  });

  await t.test('a `when` naming no predicate refuses to load', () => {
    // Ignoring the name instead of throwing would pin the field to defaultVis and say nothing, so
    // a renamed or half-shipped predicate must break the build (/demi/access/attribute-level-access/ "Catalog").
    const catalog = require('../../src/vis/catalog/projects');
    const modulePath = require.resolve('../../src/vis/redact');
    catalog.cacEmail.when = 'noSuchPredicate';
    delete require.cache[modulePath];
    try {
      assert.throws(() => require('../../src/vis/redact'), /unknown predicate "noSuchPredicate"/);
    } finally {
      catalog.cacEmail.when = 'cacPublished';
      delete require.cache[modulePath];
      require('../../src/vis/redact');
    }
  });

  await t.test('a `dialOf` naming no field, or looping, refuses to load', () => {
    const catalog = require('../../src/vis/catalog/projects');
    const modulePath = require.resolve('../../src/vis/redact');
    const load = () => {
      delete require.cache[modulePath];
      return require('../../src/vis/redact');
    };
    try {
      catalog.eacDecisionSort.dialOf = 'noSuchField';
      assert.throws(load, /dialOf on projects\.eacDecisionSort names no field or loops/);
      catalog.eacDecisionSort.dialOf = 'eacDecision';
      catalog.eacDecision.dialOf = 'eacDecisionSort';
      assert.throws(load, /dialOf on projects\.eacDecision names no field or loops/);
    } finally {
      catalog.eacDecisionSort.dialOf = 'eacDecision';
      delete catalog.eacDecision.dialOf;
      load();
    }
  });

  await t.test('one field copying two different sources refuses to load', () => {
    const catalog = require('../../src/vis/catalog/updates');
    const modulePath = require.resolve('../../src/helpers/dial');
    const load = () => {
      delete require.cache[modulePath];
      return require('../../src/helpers/dial');
    };
    try {
      catalog.eacDecisionSort = { defaultVis: 4, maxVis: 4, dialOf: 'headline' };
      assert.throws(load, /eacDecisionSort copies both eacDecision and headline/);
    } finally {
      delete catalog.eacDecisionSort;
      load();
    }
  });

  await t.test('visible() is the only comparison', () => {
    // Inlining a second `level <= effVis` anywhere in the redactor fails this.
    const source = code(fs.readFileSync(REDACT_PATH, 'utf8'));
    assert.strictEqual(source.match(/<=|>=/g).length, 1);
  });
});

test('prototype names are never catalogued', () => {
  const { refusedWriteKeys, redactForAccess } = require('../../src/vis/redact');
  assert.deepStrictEqual(
    refusedWriteKeys('projects', { constructor: 'x', toString: 'y', name: 'ok' }, { level: 2 }, { read: ['staff'] }),
    ['constructor', 'toString']
  );
  const out = redactForAccess('projects', { id: '1', name: 'n', constructor: 'x', read: ['public'] }, { level: 4 });
  assert.strictEqual(Object.hasOwn(out, 'constructor'), false);
});

test('no writer may store highlighted, the search markup a reader binds as HTML', () => {
  const { refusedWriteKeys } = require('../../src/vis/redact');
  for (const entity of ['projects', 'documents']) {
    assert.deepStrictEqual(refusedWriteKeys(entity, { highlighted: { description: '<img>' }, description: 'ok' },
      { level: 0 }, { read: ['staff'] }), ['highlighted'], entity);
  }
});

test('a writer cannot name a stored copy its source dial hides', () => {
  const { refusedWriteKeys } = require('../../src/vis/redact');
  const existing = { read: ['staff'], vis: { eacDecision: 1 } };
  assert.deepStrictEqual(refusedWriteKeys('projects', { eacDecisionSort: 'x', name: 'ok' }, { level: 2 }, existing),
    ['eacDecisionSort']);
});
