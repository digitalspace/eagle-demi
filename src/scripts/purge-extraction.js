'use strict';

// Purge chunks and clear extraction flags so documents re-enter the work list. Dry run unless --live.
// Flags: --errors-only, --error-like STR (implies it), --page-size N. Run on the devbox via demi-run.

const documents = require('../repositories/documents');
const chunks = require('../repositories/chunks');
const aiSearch = require('../search/ai-search');
const { systemAccess } = require('../helpers/access-sql');
const { EMPTY_RESULT_REFUSED, OVER_TIME_BUDGET } = require('../domain/document-ingest');

const DEFAULT_PAGE_SIZE = 200;

function parseArgs(argv) {
  const args = { live: false, errorsOnly: false, errorLike: '', pageSize: DEFAULT_PAGE_SIZE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') args.live = true;
    else if (a === '--errors-only') args.errorsOnly = true;
    // Implies --errors-only: a substring to match only makes sense over failures.
    else if (a === '--error-like') { args.errorLike = String(argv[++i] ?? ''); args.errorsOnly = true; }
    else if (a === '--page-size') args.pageSize = parseInt(argv[++i], 10);
    else throw new Error(`[purge] unknown argument: ${a}`);
  }
  // An empty substring matches every error: the operator asked to narrow and would get it all.
  if (argv.includes('--error-like') && !args.errorLike) {
    throw new Error('[purge] --error-like needs a non-empty substring');
  }
  if (!Number.isInteger(args.pageSize) || args.pageSize < 1) {
    throw new Error(`[purge] --page-size must be a positive integer, got: ${args.pageSize}`);
  }
  return args;
}

/** The flags `ingestChunks` writes on success, inverted; `contentExtracted: false` requeues the document. */
const CLEARED_EXTRACTION = {
  contentExtracted: false,
  contentExtractedAt: null,
  contentPageCount: 0,
  contentExtractionError: null,
  extractionMethod: null,
  extraction: null,
  // A purge is a fresh start: old ingest failures would hold the rebuilt extraction back.
  chunkIngestFailures: 0,
  chunkIngestFailedAt: null,
  // Nulled: the chunks these described are being deleted.
  pageNumbered: null,
  pageCount: null
};

/**
 * Requeue for a refused empty result or an over-budget stop: its chunks and the page fields that
 * describe them stay, and a later good ingest replaces them.
 */
const REQUEUE_KEEP_CHUNKS = {
  contentExtracted: false,
  contentExtractedAt: null,
  contentExtractionError: null,
  chunkIngestFailures: 0,
  chunkIngestFailedAt: null
};

/** Index rows a strict delete removed before it gave up; any other error removed none. */
function indexRowsDeletedBefore(err) {
  return err.code === 'INDEX_DELETE_INCOMPLETE' ? err.deleted : 0;
}

function keepsChunks(doc) {
  const error = doc.contentExtractionError;
  return typeof error === 'string' &&
    (error.startsWith(EMPTY_RESULT_REFUSED) || error.startsWith(OVER_TIME_BUDGET));
}

/** Counted in `kept`; a dry run counts what it would requeue. */
async function requeueKeepingChunks(documentsRepo, doc, live, summary) {
  if (!live) {
    summary.kept++;
    return;
  }
  try {
    await documentsRepo.patchExtraction(doc.id, doc.projectId, REQUEUE_KEEP_CHUNKS);
    summary.kept++;
  } catch (err) {
    summary.failures.push({ id: doc.id, stage: 'flags', message: err.message });
  }
}

/** Count what WOULD go, so a dry run reports a real number rather than a document count. */
async function countForDryRun(chunksRepo, access, doc, summary) {
  try {
    const ids = await chunksRepo.idsForDocument(access, doc.id);
    summary.chunksRemoved += ids.length;
  } catch (err) {
    summary.failures.push({ id: doc.id, stage: 'count', message: err.message });
  }
}

/** Yield matching documents a page at a time, by continuation token: Cosmos has no cheap offset. */
async function* pageAll(repo, access, opts) {
  let continuationToken;
  do {
    const result = await repo.listVisible(access, { ...opts, continuationToken });
    if (result.items.length > 0) yield result.items;
    continuationToken = result.continuationToken;
  } while (continuationToken);
}

/**
 * @param {string[]} argv
 * @param {object} [opts]  test seam: {documents, chunks, index}
 */
async function purge(argv = [], opts = {}) {
  const args = parseArgs(argv);
  const documentsRepo = opts.documents || documents;
  const chunksRepo = opts.chunks || chunks;
  const index = opts.index || aiSearch;

  // systemAccess() is required: a scoped context would delete only the chunks it can see and
  // orphan the rest while the document reads as unextracted.
  const access = systemAccess();
  // Without search configured there is no index to clear, so local runs still purge Cosmos.
  const strict = index.config().configured;

  const summary = {
    mode: args.live ? 'live' : 'dry-run',
    errorsOnly: args.errorsOnly,
    scanned: 0,
    documents: 0,
    chunksRemoved: 0,
    indexEntriesRemoved: 0,
    kept: 0,
    failures: []
  };

  let selector = 'contentExtracted=true';
  if (args.errorsOnly) selector += ' AND contentExtractionError set';
  if (args.errorLike) selector += ` AND error contains ${JSON.stringify(args.errorLike)}`;
  console.log(`[purge] ${summary.mode}: documents with ${selector}`);

  for await (const page of pageAll(documentsRepo, access, { extracted: true, pageSize: args.pageSize })) {
    for (const doc of page) {
      summary.scanned++;

      // Filtered here: --error-like has no query form. Matching failures still get chunk removal,
      // since a partial write can record an error over an earlier good extraction.
      if (args.errorsOnly && !doc.contentExtractionError) continue;
      // Substring: the error tail carries a URL, filename or byte count, so no two match exactly.
      if (args.errorLike && !String(doc.contentExtractionError).includes(args.errorLike)) continue;

      summary.documents++;

      // Except a refused empty result or an over-budget stop: its chunks are the good extraction the
      // ingest kept.
      if (keepsChunks(doc)) {
        await requeueKeepingChunks(documentsRepo, doc, args.live, summary);
        continue;
      }

      if (!args.live) {
        await countForDryRun(chunksRepo, access, doc, summary);
        continue;
      }

      let stage = 'index';
      try {
        // Index first: surplus is worked out from Cosmos ids, so index rows outliving their Cosmos
        // chunks are never found again.
        summary.indexEntriesRemoved += await index.deleteChunksForDocument(doc.id, { strict });
        stage = 'chunks';
        const result = await chunksRepo.removeForDocument(access, doc.id);
        summary.chunksRemoved += result.succeeded || 0;
        if (result.failed) {
          summary.failures.push({ id: doc.id, stage: 'chunks', message: `${result.failed} bulk operation(s) failed` });
        }
      } catch (err) {
        // Leave the flags alone: a document whose chunks are still present must not be advertised
        // as unextracted, or re-ingest would reconcile against chunks nobody knows are there.
        summary.indexEntriesRemoved += indexRowsDeletedBefore(err);
        summary.failures.push({ id: doc.id, stage, message: err.message });
        continue;
      }

      try {
        await documentsRepo.patchExtraction(doc.id, doc.projectId, CLEARED_EXTRACTION);
      } catch (err) {
        summary.failures.push({ id: doc.id, stage: 'flags', message: err.message });
      }
    }

    console.log(
      `[purge] ${summary.documents} of ${summary.scanned} scanned, ` +
      `${summary.chunksRemoved} chunks so far, ${summary.kept} kept`
    );
  }

  const suffix = args.live ? '' : ' (dry run, nothing written)';
  console.log(
    `[purge] ${summary.documents} documents of ${summary.scanned} scanned, ` +
    `${summary.chunksRemoved} chunks, ${summary.indexEntriesRemoved} index entries, ` +
    `${summary.kept} requeued with chunks kept${suffix}`
  );
  if (summary.failures.length) {
    console.error(`[purge] ${summary.failures.length} failure(s):`);
    for (const f of summary.failures.slice(0, 20)) {
      console.error(`  ${f.id} [${f.stage}] ${f.message}`);
    }
  }

  return summary;
}

module.exports = { parseArgs, purge, CLEARED_EXTRACTION, REQUEUE_KEEP_CHUNKS };

if (require.main === module) {
  // Even a dry run reads Cosmos.
  const { initCosmosClient } = require('../db/cosmos-nosql');
  initCosmosClient();

  purge(process.argv.slice(2))
    .then(summary => {
      // A partial purge must not exit 0 — a wrapper would read that as "safe to start ingest".
      process.exit(summary.failures.length ? 1 : 0);
    })
    .catch(err => {
      console.error('[purge] Fatal:', err);
      process.exit(1);
    });
}
