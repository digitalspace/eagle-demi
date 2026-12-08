'use strict';

// Eagle and Track inputs plus faked repositories for driving `seed()` end to end.

const { EAGLE_API_BASE } = require('../../src/seed/sources');
const chunksRepo = require('../../src/repositories/chunks');
const trackProjects = require('../../src/data/track_projects_enriched.json');

const NOW = '2026-07-30T00:00:00.000Z';

// Real comparisons and `reStampAfterWrite`, so counters follow the repository rules; only `stamp` is faked, as
// one chunk per document. `rejectChunksOf` = documents that land with a chunk operation rejected.
function fakeChunks(onStamp, rejectChunksOf = [], onStampedAt = () => {}) {
  const rejected = new Set(rejectChunksOf);
  const { parentFieldsChanged, walkFieldsOf, chunkMatchesParent } = chunksRepo;
  const chunkOf = new Map();
  return {
    parentFieldsChanged, walkFieldsOf, chunkMatchesParent,
    parentFieldRowsForDocument: async (_access, id) => (chunkOf.has(String(id)) ? [chunkOf.get(String(id))] : []),
    reStampAfterWrite(access, docs, failedIds, options) {
      onStampedAt(options.stampedAt);
      return chunksRepo.reStampAfterWrite(access, docs, failedIds, {
        ...options,
        stamp: async (_access, id, doc) => {
          onStamp(id, doc);
          chunkOf.set(String(id), walkFieldsOf(doc));
          return rejected.has(String(id))
            ? { succeeded: 0, failed: 1, statusCounts: { 429: 1 }, requestCharge: 1, chunks: 1 }
            : { succeeded: 1, failed: 0, statusCounts: { 200: 1 }, requestCharge: 1, chunks: 1 };
        }
      });
    }
  };
}

const eagleProject = (id, name) => ({
  _id: id, name, type: 'Energy - Electricity', status: 'Operating',
  read: ['public', 'sysadmin'], eaStatus: 'Certificate Issued'
});

// Two real Track projects, one with an Eagle match.
const track = trackProjects.filter(p => [207, 373].includes(p.track_project_id));
const matchedGuid = track.find(p => p.track_project_id === 207).epic_guid;

const eagleDoc = (id, project) => ({
  _id: id, project, displayName: `Doc ${id}`,
  internalURL: `etl/x/${id}.pdf`, internalSize: '1024', internalExt: '.pdf',
  read: ['public', 'project-team'], contentExtracted: true
});

const stubSources = {
  // The real base: the seeder reads it off the injected sources, so a stub omitting it passes undefined.
  EAGLE_API_BASE,
  trackFeedConfigured: () => false,
  loadTrackProjects: () => track,
  fetchEagleProjects: async () => [eagleProject(matchedGuid, 'Nicomen Wind (Eagle)')],
  // Streaming: the seeder never holds the whole corpus. Delivered as two pages to exercise
  // the per-page path rather than a single convenient batch.
  streamEagleDocuments: async (onPage) => {
    await onPage([eagleDoc('doc1', matchedGuid), eagleDoc('doc2', matchedGuid)], 2, 3);
    await onPage([eagleDoc('doc3', 'a-project-nobody-knows')], 3, 3);
    return { count: 3, total: 3 };
  },
  fetchListLookup: async () => new Map([['t1', 'Letter']]),
  // Empty, so the default fixtures hold no notification parents and an unknown parent stays unknown.
  fetchAllPages: async () => [],
  loadBoundaries: () => [
    {
      _id: 'b1', type: 'Regional District', name: 'RD One', code: 1,
      simplifiedGeometry: { type: 'Polygon', coordinates: [[[-120, 50]]] },
      geometry: { type: 'Polygon', coordinates: [[[-120, 50]]] }
    }
  ]
};

const makeRepos = () => {
  const written = { projects: [], documents: [], boundaries: [], links: [], reStamped: [] };
  return {
    written,
    repos: {
      // Real repository rules; only the Cosmos write is faked, through the `stamp` seam.
      chunks: fakeChunks((id, doc) => {
        written.reStamped.push({ id: String(id), doc });
      }),
      projects: {
        upsert: async (p) => { written.projects.push(p); return p; },
        getById: async () => null,
        listNative: async () => []
      },
      links: {
        create: async (record) => { written.links.push(record); return record; }
      },
      // Returns the verified shape: the seeder must count what LANDED, not what it sent.
      documents: {
        // The seeder reads the extraction state of each partition before writing it. Empty
        // here: these fixtures describe a first seed, where nothing exists to carry forward.
        extractionRowsForProject: async () => [],
        listSeedKeptIds: async () => ({ owned: [], sealed: [] }),
        getById: async (_access, id) => written.documents.flatMap(([, docs]) => docs).findLast(d => d.id === id) ?? null,
        bulkUpsertForProject: async (pid, docs) => {
          written.documents.push([pid, docs]);
          return { succeeded: docs.length, failed: 0, statusCounts: { 201: docs.length } };
        }
      },
      boundaries: {
        bulkUpsertForType: async (type, items) => {
          written.boundaries.push([type, items]);
          return { succeeded: items.length, failed: 0, statusCounts: { 201: items.length } };
        }
      },
      notifications: { listEvery: async () => [] }
    }
  };
};

module.exports = { NOW, fakeChunks, eagleProject, track, matchedGuid, eagleDoc, stubSources, makeRepos };
