'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const {
  eagleBaseAcl, eagleReadUnder, toNumber, toIsoOrNull, resolveListLabel,
  transformDocument, transformBoundary
} = require('../../src/seed/transform');
const { levelOfRead } = require('../../src/helpers/access-sql');
const { naturalSortKey } = require('../../src/helpers/natural-sort');
const { redactForAccess } = require('../../src/vis/redact');

const NOW = '2026-07-30T00:00:00.000Z';
const OPTS = { now: NOW };

// A real eagle-api Document payload, trimmed to the fields the transform reads. Note what is
// NOT here: s3Key (null on all 2,961 sampled) and a usable isPublished.
const EAGLE_DOC = {
  _id: '58868f2be036fb0105767ea5',
  project: '588511a0aaecd9001b82316d',
  displayName: 'Site C - Public Hearing Schedule',
  documentFileName: 'Public Hearing Schedule - Fort St John.pdf',
  description: 'Hearing schedule',
  s3Key: null,
  internalURL: 'etl/site-c-clean-energy/1389817063122_20d7490a.pdf',
  internalSize: 84031,
  internalMime: 'application/pdf',
  internalExt: '.pdf',
  type: '5cf00c03a266b7e1877504da',
  milestone: '5cf00c03a266b7e1877504e9',
  datePosted: '2014-01-15T20:00:00.000Z',
  documentSource: 'PROJECT',
  read: ['project-admin', 'project-intake', 'project-team', 'project-system-admin', 'public'],
  isPublished: null,
  contentExtracted: true,
  contentPageCount: 12
};

const LIST = new Map([
  ['5cf00c03a266b7e1877504da', 'Letter'],
  ['5cf00c03a266b7e1877504e9', 'Application Review']
]);

test('eagleBaseAcl — every seeded item gets an explicit read[]', async (t) => {
  await t.test('preserves an upstream ACL verbatim', () => {
    // Rewriting it would either widen an upstream restriction or drop a role. Upstream systems
    // already carry role types, just from different vocabularies.
    const upstream = ['sysadmin', 'admin:nrced', 'admin:lng', 'admin:bcmi', 'public'];
    assert.deepStrictEqual(eagleBaseAcl(upstream), upstream);
  });

  await t.test('a missing upstream ACL, a legacy row, lands at level 2', () => {
    // Literal level-2 tokens, not read off `readForLevel`: a re-seed must write exactly what a
    // controller writes, and reading the value off the helper would pass whatever it becomes.
    assert.deepStrictEqual(eagleBaseAcl(undefined), ['staff']);
    assert.deepStrictEqual(eagleBaseAcl(null), ['staff']);
  });

  await t.test('an empty upstream ACL is Eagle hiding the row from everyone: privileged-only', () => {
    assert.deepStrictEqual(eagleBaseAcl([]), ['sysadmin']);
  });

  await t.test('drops junk entries without emptying the list', () => {
    assert.deepStrictEqual(eagleBaseAcl(['public', '', '   ', null, 'staff']), ['public', 'staff']);
  });

  await t.test('drops the compliance token, which Eagle has no compartment for', () => {
    assert.deepStrictEqual(eagleBaseAcl(['public', 'compliance']), ['public']);
    assert.deepStrictEqual(eagleBaseAcl(['compliance']), ['sysadmin'], 'privileged-only, never sealed');
    assert.deepStrictEqual(eagleBaseAcl(['compliance', '']), ['sysadmin'], 'the blank does not hide the removed token');
  });

  await t.test('an all-junk ACL lands privileged-only, like an empty one', () => {
    assert.deepStrictEqual(eagleBaseAcl(['', '  ']), ['sysadmin']);
  });
});

// Eagle matches read[] tokens literally and gives its `staff` role no bypass, so nothing is added.
test('eagleBaseAcl — an Eagle read with no ladder token is stored as Eagle has it', async (t) => {
  for (const read of [['sysadmin'], ['project-system-admin'], ['sysadmin', 'inspector'], ['team']]) {
    await t.test(`${JSON.stringify(read)} stays ${JSON.stringify(read)}`, () => {
      assert.deepStrictEqual(eagleBaseAcl(read), read);
      assert.strictEqual(levelOfRead(eagleBaseAcl(read)), 1);
    });
  }

  await t.test('a read that already carries a ladder token is unchanged', () => {
    assert.deepStrictEqual(eagleBaseAcl(['sysadmin', 'staff']), ['sysadmin', 'staff']);
    assert.deepStrictEqual(eagleBaseAcl(['sysadmin', 'public']), ['sysadmin', 'public']);
  });
});

test('eagleReadUnder — an Eagle read capped by its parent, nothing added', async (t) => {
  for (const parent of [['team'], ['sysadmin'], [], ['project-team'], ['sysadmin', 'staff'], ['staff', 'idir', 'public']]) {
    await t.test(`under parent ${JSON.stringify(parent)} ['sysadmin'] stays ['sysadmin']`, () => {
      assert.deepStrictEqual(eagleReadUnder(['sysadmin'], parent), ['sysadmin']);
    });
  }

  await t.test('a ladder read is capped to the parent', () => {
    assert.deepStrictEqual(eagleReadUnder(['sysadmin', 'public'], ['sysadmin', 'staff']), ['staff']);
  });

  await t.test('an Eagle read that already carries a ladder token caps as before', () => {
    assert.deepStrictEqual(eagleReadUnder(['sysadmin', 'staff'], ['team']), ['team']);
  });

  await t.test('a sealed parent still seals it', () => {
    assert.deepStrictEqual(eagleReadUnder(['sysadmin'], ['compliance']), ['compliance']);
  });
});

test('scalar coercion', async (t) => {
  await t.test('internalSize arrives as a number OR a numeric string', () => {
    // 261 of 2,961 sampled documents had it as a string. Left uncoerced, size comparisons and
    // sorts break in ways that look like data corruption.
    assert.strictEqual(toNumber(84031), 84031);
    assert.strictEqual(toNumber('84031'), 84031);
    assert.strictEqual(toNumber(''), null);
    assert.strictEqual(toNumber(null), null);
    assert.strictEqual(toNumber(undefined), null);
    assert.strictEqual(toNumber('not a number'), null);
    assert.strictEqual(toNumber(0), 0, 'a genuine zero is not null');
  });

  await t.test('dates normalise to ISO or null, never Invalid Date', () => {
    assert.strictEqual(toIsoOrNull('2014-01-15T20:00:00.000Z'), '2014-01-15T20:00:00.000Z');
    assert.strictEqual(toIsoOrNull('nonsense'), null);
    assert.strictEqual(toIsoOrNull(''), null);
    assert.strictEqual(toIsoOrNull(null), null);
  });

  await t.test('an unresolvable List ref keeps its raw value rather than vanishing', () => {
    assert.strictEqual(resolveListLabel('5cf00c03a266b7e1877504da', LIST), 'Letter');
    assert.strictEqual(resolveListLabel('unknown-id', LIST), 'unknown-id');
    assert.strictEqual(resolveListLabel(null, LIST), null);
  });
});

test('transformDocument', async (t) => {
  const doc = transformDocument(EAGLE_DOC, '207', LIST, OPTS);

  await t.test('the object key comes from internalURL, NOT s3Key', () => {
    // s3Key is null on every Eagle document (0 of 2,961 sampled had one). Reading it would seed
    // 60,661 records with no downloadable file.
    assert.strictEqual(EAGLE_DOC.s3Key, null, 'the source really has no s3Key');
    assert.strictEqual(doc.s3Key, 'etl/site-c-clean-energy/1389817063122_20d7490a.pdf');
  });

  await t.test('isPublished is DERIVED from read[], not copied', () => {
    // Upstream isPublished was true on only 66% of documents that are unambiguously public by
    // their ACL. Copying it would hide a third of the corpus.
    assert.strictEqual(EAGLE_DOC.isPublished, null, 'the source value is unusable');
    assert.strictEqual(doc.isPublished, true);
    assert.ok(doc.read.includes('public'));
  });

  await t.test('a non-public ACL yields isPublished false', () => {
    const priv = transformDocument(
      { ...EAGLE_DOC, read: ['project-team'], isPublished: true }, '207', LIST, OPTS);
    assert.strictEqual(priv.isPublished, false,
      'an upstream isPublished:true must not out-rank a private read[]');
  });

  await t.test('projectRead narrows the ACL — a document may not out-rank its project', () => {
    // Eagle roles and `['sysadmin']` share nothing: the fail-closed branch caps at the parent's
    // own read, not `team`, which team members can open.
    const priv = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, projectRead: ['sysadmin'] });
    assert.deepStrictEqual(priv.read, ['sysadmin']);
    assert.strictEqual(priv.isPublished, false);

    const pub = transformDocument(EAGLE_DOC, '207', LIST,
      { ...OPTS, projectRead: ['public', 'sysadmin'] });
    assert.ok(pub.read.includes('public'), 'a public project does not narrow a public document');

    assert.ok(transformDocument(EAGLE_DOC, '207', LIST, OPTS).read.includes('public'),
      'with no projectRead — a notification parent — the ACL stays verbatim');
  });

  await t.test("stores Eagle's read as ownRead, whatever the project caps read to", () => {
    const capped = transformDocument({ ...EAGLE_DOC, read: ['sysadmin', 'public'] }, '207', LIST,
      { ...OPTS, projectRead: ['staff'] });
    assert.deepStrictEqual(capped.read, ['staff']);
    assert.deepStrictEqual(capped.ownRead, ['sysadmin', 'public']);

    // No token added: Eagle's `['sysadmin']` is stored as it is, under a public project too.
    const row = transformDocument({ ...EAGLE_DOC, read: ['sysadmin'] }, '207', LIST,
      { ...OPTS, projectRead: ['staff', 'idir', 'public'] });
    assert.deepStrictEqual(row.read, ['sysadmin']);
    assert.deepStrictEqual(row.ownRead, ['sysadmin']);
    assert.deepStrictEqual(transformDocument({ ...EAGLE_DOC, read: ['sysadmin'] }, '207', LIST, OPTS).ownRead,
      ['sysadmin'], 'with no projectRead too');
  });

  await t.test('carries the natural-sort key beside the display name', () => {
    // The index cannot compute it (Cosmos SQL has no zero-pad, and a sortable field is never
    // analyzed), so a seeded row without this key sorts by codepoint — "Item 10" before "Item 2".
    assert.strictEqual(doc.displayNameSort, naturalSortKey(doc.displayName));

    const numbered = transformDocument(
      { ...EAGLE_DOC, displayName: 'Appendix 2' }, '207', LIST, OPTS);
    assert.strictEqual(numbered.displayNameSort, 'appendix 000000000002');
  });

  await t.test('the sort key follows the display name onto the filename fallback', () => {
    const noName = transformDocument({ ...EAGLE_DOC, displayName: '' }, '207', LIST, OPTS);
    assert.strictEqual(noName.displayName, EAGLE_DOC.documentFileName);
    assert.strictEqual(noName.displayNameSort, naturalSortKey(EAGLE_DOC.documentFileName));
  });

  await t.test('extraction state is reset, not carried', () => {
    // The old database has contentExtracted:true on records with no chunks behind them, and DEMI
    // has no chunk data at all. Importing the flag tells the extractor there is nothing to do.
    assert.strictEqual(EAGLE_DOC.contentExtracted, true, 'the source claims extracted');
    assert.strictEqual(doc.contentExtracted, false);
    assert.strictEqual(doc.contentPageCount, 0);
    assert.strictEqual(doc.contentExtractedAt, null);
  });

  await t.test('identity and partition key', () => {
    assert.strictEqual(doc.id, EAGLE_DOC._id, 'the Eagle _id makes a re-seed idempotent');
    assert.strictEqual(doc.eagleId, EAGLE_DOC._id);
    assert.strictEqual(doc.projectId, '207', 'canonical project id, not the Eagle project id');
    assert.strictEqual(doc.sourceSystem, 'eagle');
  });

  await t.test('List refs resolve to labels', () => {
    assert.strictEqual(doc.type, 'Letter');
    assert.strictEqual(doc.milestone, 'Application Review');
  });

  await t.test('the List ObjectId is kept ALONGSIDE the label', () => {
    // eagle-public's filters send List ObjectIds; a label-only row matches zero rows under a 200,
    // which looks like "no results".
    assert.strictEqual(doc.typeId, EAGLE_DOC.type);
    assert.strictEqual(doc.milestoneId, EAGLE_DOC.milestone);
  });

  await t.test('an unresolvable ref keeps both the raw label and the id', () => {
    const d = transformDocument({ ...EAGLE_DOC, type: 'not-in-the-list' }, '207', LIST, OPTS);
    assert.strictEqual(d.type, 'not-in-the-list', 'the existing rule: the ref is not lost');
    assert.strictEqual(d.typeId, 'not-in-the-list');
  });

  await t.test('projectPhase and documentAuthorType, present and absent', () => {
    // The real eagle-api payload carries both as ObjectIds; the shared fixture carries neither,
    // which is the null case the index has to tolerate.
    assert.strictEqual(EAGLE_DOC.projectPhase, undefined);
    assert.strictEqual(doc.projectPhase, null);
    assert.strictEqual(doc.projectPhaseId, null);
    assert.strictEqual(doc.documentAuthorType, null);
    assert.strictEqual(doc.documentAuthorTypeId, null);

    const both = transformDocument({
      ...EAGLE_DOC,
      projectPhase: '5d3f6c7eda7a38421829602f',
      documentAuthorType: '5cf00c03a266b7e1877504dc'
    }, '207', LIST, OPTS);
    assert.strictEqual(both.projectPhaseId, '5d3f6c7eda7a38421829602f');
    assert.strictEqual(both.documentAuthorTypeId, '5cf00c03a266b7e1877504dc');
  });

  await t.test('datePosted is stored as ISO — the documents index sorts on it', () => {
    // eagle-public's default document sort is `-datePosted`, and Edm.DateTimeOffset rejects
    // anything that is not a valid offset-bearing timestamp.
    assert.strictEqual(doc.datePosted, '2014-01-15T20:00:00.000Z');
    assert.strictEqual(
      transformDocument({ ...EAGLE_DOC, datePosted: 'nonsense' }, '207', LIST, OPTS).datePosted,
      null, 'an unparseable date is null, never Invalid Date');
  });

  await t.test('size is numeric and the extension is normalised', () => {
    assert.strictEqual(doc.fileSize, 84031);
    assert.strictEqual(transformDocument(
      { ...EAGLE_DOC, internalSize: '84031' }, '207', LIST, OPTS).fileSize, 84031);
    assert.strictEqual(doc.fileExt, 'pdf', 'leading dot stripped');
  });

  await t.test('the upload sha256 maps from internalOriginalSha256, null when absent or not a string', () => {
    const sha = 'a'.repeat(64);
    const seed = extra => transformDocument({ ...EAGLE_DOC, ...extra }, '207', LIST, OPTS);
    assert.strictEqual(seed({ internalOriginalSha256: sha }).uploadSha256, sha);
    assert.strictEqual(doc.uploadSha256, null, 'missing');
    assert.strictEqual(seed({ internalOriginalSha256: null }).uploadSha256, null);
    assert.strictEqual(seed({ internalOriginalSha256: 12345 }).uploadSha256, null, 'non-string');
  });

  await t.test('an orphan document throws rather than being filed anywhere', () => {
    assert.throws(() => transformDocument(EAGLE_DOC, null, LIST, OPTS), /resolved projectId/);
    assert.throws(() => transformDocument(EAGLE_DOC, '', LIST, OPTS), /resolved projectId/);
    assert.throws(() => transformDocument({ project: 'x' }, '207', LIST, OPTS), /_id is required/);
  });
});

test('transformBoundary — simplified geometry only', async (t) => {
  const RAW = {
    _id: 'static_regionalDistricts_0',
    type: 'Regional District',
    name: 'Regional District of Bulkley-Nechako',
    code: 2,
    simplifiedGeometry: { type: 'Polygon', coordinates: [[[-128.4, 56.0], [-128.5, 56.1]]] },
    geometry: { type: 'Polygon', coordinates: [[[-128.4, 56.0]]] }
  };

  await t.test('full geometry is dropped', () => {
    // Full-resolution GeoJSON is already a build artifact the frontend prefers. Keeping it here
    // put the largest districts near the 2 MB cap; dropping it takes the largest item to 57 KB.
    const b = transformBoundary(RAW, OPTS);
    assert.ok(!('geometry' in b));
    assert.deepStrictEqual(b.simplifiedGeometry, RAW.simplifiedGeometry);
  });

  await t.test('type is the partition key and code is stringified', () => {
    const b = transformBoundary(RAW, OPTS);
    assert.strictEqual(b.type, 'Regional District');
    assert.strictEqual(b.code, '2');
    assert.strictEqual(b.id, RAW._id);
  });

  await t.test('public by default, but with an explicit ACL', () => {
    // Literal level-4 tokens: a re-seed must write what a controller writes, and `includes` alone
    // let the two lists drift apart on the same row.
    const b = transformBoundary(RAW, OPTS);
    assert.deepStrictEqual(b.read, ['staff', 'idir', 'public']);
    assert.strictEqual(b.isPublished, true);
  });

  await t.test('an upstream restriction survives a re-seed', () => {
    // The case that matters: re-seeding must not republish a shapefile someone restricted.
    const restricted = { ...RAW, read: ['sysadmin', 'staff'] };
    const b = transformBoundary(restricted, OPTS);
    assert.deepStrictEqual(b.read, ['sysadmin', 'staff']);
    assert.strictEqual(b.isPublished, false, 'isPublished mirrors read[], never the reverse');
  });

  await t.test('a boundary missing its partition key or geometry throws', () => {
    assert.throws(() => transformBoundary({ _id: 'x', simplifiedGeometry: {} }), /no type/);
    assert.throws(() => transformBoundary({ _id: 'x', type: 'y' }), /no simplifiedGeometry/);
    assert.throws(() => transformBoundary({ type: 'y' }), /_id is required/);
  });
});

test('the real checked-in boundary exports all transform', async (t) => {
  const { loadBoundaries } = require('../../src/seed/sources');
  const raw = loadBoundaries();

  await t.test('281 features across 3 types', () => {
    const items = raw.map(b => transformBoundary(b, OPTS));
    assert.strictEqual(items.length, 281);
    const types = new Set(items.map(b => b.type));
    assert.deepStrictEqual([...types].sort(),
      ['Electoral District', 'Municipality', 'Regional District']);
  });

  await t.test('every item is comfortably under the 2 MB Cosmos limit', () => {
    let max = 0, maxName = '';
    for (const b of raw) {
      const size = JSON.stringify(transformBoundary(b, OPTS)).length;
      if (size > max) { max = size; maxName = b.name; }
    }
    assert.ok(max < 500_000, `largest boundary is ${max} bytes (${maxName})`);
  });

  await t.test('ids are unique — a duplicate would silently overwrite on upsert', () => {
    const ids = raw.map(b => transformBoundary(b, OPTS).id);
    assert.strictEqual(new Set(ids).size, ids.length);
  });
});

test('extraction state survives a re-seed', async (t) => {
  const { EXTRACTION_FIELDS } = require('../../src/seed/transform');
  const existing = {
    id: EAGLE_DOC._id,
    contentExtracted: true,
    contentExtractedAt: '2026-08-01T10:00:00.000Z',
    contentPageCount: 12,
    contentExtractionError: null
  };

  await t.test('no existing row resets, so a new document is queued for extraction', () => {
    const out = transformDocument(EAGLE_DOC, '207', LIST, OPTS);
    assert.strictEqual(out.contentExtracted, false,
      'upstream contentExtracted is true here and must NOT be believed');
    assert.strictEqual(out.contentExtractedAt, null);
    assert.strictEqual(out.contentPageCount, 0);
    assert.strictEqual(out.contentExtractionError, null);
  });

  await t.test('an existing row carries its four fields forward verbatim', () => {
    // A Cosmos upsert REPLACES the item. Without this a re-seed marks all 61k documents
    // unextracted while their chunks stay behind, and the extractor redoes the whole corpus.
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing });
    for (const field of EXTRACTION_FIELDS) {
      assert.deepStrictEqual(out[field], existing[field], field);
    }
  });

  await t.test('page provenance is carried too, so a re-seed cannot relabel pages as passages',
    () => {
      // Named here, not left to the loop above: that loop reads EXTRACTION_FIELDS from the code
      // under test, so a dropped field would stay green.
      const out = transformDocument(EAGLE_DOC, '207', LIST, {
        ...OPTS,
        existing: { ...existing, pageNumbered: true, pageCount: 12 }
      });
      assert.strictEqual(out.pageNumbered, true,
        'dropping the flag renders "Passage N" over chunks that know their page');
      assert.strictEqual(out.pageCount, 12);
    });

  await t.test('extraction provenance and the ingest-failure count are carried too', () => {
    // Named for the same reason as the page provenance above.
    const carried = {
      extraction: { engine: 'docling', version: '2.1.0' }, extractionMethod: 'docling',
      chunkIngestFailures: 2, chunkIngestFailedAt: '2026-10-01T00:00:00.000Z'
    };
    const out = transformDocument(EAGLE_DOC, '207', LIST, {
      ...OPTS, existing: { ...existing, ...carried }
    });
    for (const [field, value] of Object.entries(carried)) {
      assert.deepStrictEqual(out[field], value, field);
    }
  });

  await t.test('a failed extraction is carried too, error and all', () => {
    const failed = {
      contentExtracted: false, contentExtractedAt: '2026-08-02T00:00:00.000Z',
      contentPageCount: 0, contentExtractionError: 'docling timed out'
    };
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing: failed });
    assert.strictEqual(out.contentExtractionError, 'docling timed out',
      'losing the error re-queues a document that is known to fail');
  });

  await t.test('only the extraction fields are carried — never the ACL', () => {
    // The existing row is a projection, but a widened projection must not become a way for a
    // stale stored ACL to overwrite the one this seed just derived from upstream.
    const out = transformDocument(EAGLE_DOC, '207', LIST, {
      ...OPTS,
      existing: { ...existing, read: ['sysadmin'], isPublished: false, projectId: 'somewhere-else' }
    });
    assert.ok(out.read.includes('public'), 'the ACL comes from upstream, not from the stored row');
    assert.strictEqual(out.isPublished, true);
    assert.strictEqual(out.projectId, '207');
  });
});

test('the PDF title record survives a re-seed', async (t) => {
  const pdfTitle = {
    sourceKey: 'etl/x/abc.pdf', originalLength: 2048, originalSha256: 'f'.repeat(64),
    title: 'Part A', status: 'titled', at: '2026-10-01T00:00:00.000Z'
  };

  await t.test('an existing row carries it verbatim', () => {
    const out = transformDocument(EAGLE_DOC, '207', LIST, {
      ...OPTS, existing: { id: EAGLE_DOC._id, pdfTitle }
    });
    assert.deepStrictEqual(out.pdfTitle, pdfTitle);
  });

  await t.test('a row without one gets no key at all, not a null', () => {
    // Absent is what the work list reads as "never titled"; a null would need its own case there.
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing: { id: EAGLE_DOC._id } });
    assert.ok(!('pdfTitle' in out));
  });
});

test('a raised pending re-stamp survives a re-seed', async (t) => {
  // An upsert replaces the row, so dropping the flag loses the only record of an undone re-stamp
  // (`reconcile-eagle.js` counts it, `--pending` walks it).
  const pending = {
    id: EAGLE_DOC._id,
    parentFieldsPending: true,
    parentFieldsPendingAt: '2026-09-01T00:00:00.000Z'
  };

  await t.test('the flag and its token come through untouched', () => {
    // Verbatim token: a re-minted one makes the in-flight re-stamp's guarded clear conflict and
    // leaves the flag up over correct chunks.
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing: pending });

    assert.strictEqual(out.parentFieldsPending, true);
    assert.strictEqual(out.parentFieldsPendingAt, '2026-09-01T00:00:00.000Z');
  });

  await t.test('a row with no flag raised is not written pending', () => {
    // The other half: carried when raised, never invented. A row written pending with no drift
    // behind it sends the repair over the whole corpus.
    const out = transformDocument(EAGLE_DOC, '207', LIST, {
      ...OPTS, existing: { ...pending, parentFieldsPending: false }
    });

    assert.strictEqual(out.parentFieldsPending, undefined);
    assert.strictEqual(out.parentFieldsPendingAt, undefined,
      'no debt, so no token — the pair is meaningless apart');
  });

  await t.test('a document DEMI has never held has no flag at all', () => {
    const out = transformDocument(EAGLE_DOC, '207', LIST, OPTS);

    assert.strictEqual(out.parentFieldsPending, undefined,
      'a first write has no chunks yet, and the ingest that creates them stamps them itself');
  });
});

test('a DEMI takedown survives a re-seed', async (t) => {
  // The shape `documents.extractionRowsForProject` hands the seeder for a row DEMI took down.
  const held = {
    id: EAGLE_DOC._id, levelHeldAt: '2026-10-01T00:00:00.000Z', read: ['staff'], ownRead: ['staff']
  };

  await t.test('Eagle\'s public read does not republish it', () => {
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing: held });

    assert.deepStrictEqual(out.read, ['staff']);
    assert.strictEqual(out.isPublished, false);
    assert.strictEqual(levelOfRead(out.ownRead), 2, 'a later project cascade derives from ownRead');
    assert.strictEqual(out.levelHeldAt, held.levelHeldAt);
  });

  const legacy = ['project-admin', 'project-intake', 'project-team', 'project-system-admin'];

  await t.test('Eagle\'s old project roles keep its level, and the project still caps read', () => {
    const out = transformDocument({ ...EAGLE_DOC, read: legacy }, '207', LIST,
      { ...OPTS, existing: held, projectRead: ['sysadmin'] });

    assert.deepStrictEqual([out.read, out.ownRead], [['sysadmin'], ['staff']]);
  });

  await t.test('a row held at the old project roles keeps them through a push of the same roles', () => {
    const offLadder = { ...held, read: legacy, ownRead: legacy };
    const out = transformDocument({ ...EAGLE_DOC, read: legacy }, '207', LIST, { ...OPTS, existing: offLadder });

    assert.deepStrictEqual([out.read, out.ownRead], [legacy, legacy]);
  });

  await t.test('without the stamp the same re-seed takes Eagle\'s read', () => {
    const { levelHeldAt: _none, ...unheld } = held;
    const out = transformDocument(EAGLE_DOC, '207', LIST, { ...OPTS, existing: unheld });

    assert.strictEqual(out.isPublished, true);
  });
});

test('a row released back to Eagle at level 3 keeps it through a staff-level push', async (t) => {
  const STAFF_PUSH = { ...EAGLE_DOC, read: ['staff', 'sysadmin'] };
  const idir = ['staff', 'idir'];
  const released = {
    id: EAGLE_DOC._id, levelHeldAt: '2026-10-01T00:00:00.000Z', levelThreeReleasedAt: '2026-12-01T00:00:00.000Z',
    read: idir, ownRead: idir
  };
  const push = (existing, projectRead) => transformDocument(STAFF_PUSH, '207', LIST, { ...OPTS, existing, projectRead });

  await t.test('a staff project caps read, ownRead stays at level 3', () => {
    const out = push(released, ['staff']);

    assert.deepStrictEqual(out.read, ['staff']);
    assert.deepStrictEqual(out.ownRead, idir);
  });

  await t.test('a public project, or a notification parent, leaves both at level 3', () => {
    assert.deepStrictEqual([push(released, ['public']).read, push(released, ['public']).ownRead], [idir, idir]);
    assert.deepStrictEqual([push(released).read, push(released).ownRead], [idir, idir]);
  });

  await t.test('without the marker the held row drops to staff', () => {
    const { levelThreeReleasedAt: _none, ...unmarked } = released;

    assert.deepStrictEqual(push(unmarked, ['public']).read, ['staff']);
  });

  await t.test('other held levels still only lower', () => {
    const heldAt = released.levelHeldAt;
    const sysadminPush = transformDocument({ ...EAGLE_DOC, read: ['sysadmin'] }, '207', LIST,
      { ...OPTS, existing: { id: EAGLE_DOC._id, levelHeldAt: heldAt, read: ['staff'], ownRead: ['staff'] } });
    const publicPush = transformDocument(EAGLE_DOC, '207', LIST,
      { ...OPTS, existing: { id: EAGLE_DOC._id, levelHeldAt: heldAt, read: ['team'], ownRead: ['team'] } });

    assert.deepStrictEqual(sysadminPush.read, ['sysadmin']);
    assert.deepStrictEqual(publicPush.read, ['team']);
  });
});

test('isFeatured is carried onto the Cosmos row', async (t) => {
  await t.test('true only when upstream says exactly true', () => {
    assert.strictEqual(transformDocument({ ...EAGLE_DOC, isFeatured: true }, '207', LIST, OPTS)
      .isFeatured, true);
    assert.strictEqual(transformDocument({ ...EAGLE_DOC, isFeatured: 'true' }, '207', LIST, OPTS)
      .isFeatured, false, 'a string must not read as featured');
    assert.strictEqual(transformDocument(EAGLE_DOC, '207', LIST, OPTS).isFeatured, false,
      'absent means not featured, never undefined');
  });
});

test('sortOrder is carried onto the Cosmos row', async (t) => {
  await t.test("Eagle's number is kept as a number", () => {
    assert.strictEqual(transformDocument({ ...EAGLE_DOC, sortOrder: 3 }, '207', LIST, OPTS).sortOrder, 3);
    assert.strictEqual(transformDocument({ ...EAGLE_DOC, sortOrder: 0 }, '207', LIST, OPTS).sortOrder, 0,
      "0 is Eagle's default order, not a missing one");
  });

  await t.test('absent or unreadable is null', () => {
    assert.strictEqual(transformDocument(EAGLE_DOC, '207', LIST, OPTS).sortOrder, null);
    assert.strictEqual(transformDocument({ ...EAGLE_DOC, sortOrder: 'first' }, '207', LIST, OPTS)
      .sortOrder, null);
  });

  await t.test('an anonymous caller reads it, as eagle-api serves it', () => {
    const row = transformDocument({ ...EAGLE_DOC, sortOrder: 3 }, '207', LIST, OPTS);
    assert.strictEqual(redactForAccess('documents', row, { level: 4 }).sortOrder, 3);
  });
});
