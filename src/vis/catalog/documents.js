'use strict';

/**
 * Field visibility for a stored document: `defaultVis` is the baseline level, `maxVis` the ceiling
 * a per-record dial may raise it to, and a field absent here is removed from every response.
 */
module.exports = {
  // Structural / identity.
  id: { defaultVis: 4, maxVis: 4 },
  projectId: { defaultVis: 4, maxVis: 4 },
  eagleId: { defaultVis: 4, maxVis: 4 },
  sourceSystem: { defaultVis: 4, maxVis: 4 },
  isPublished: { defaultVis: 4, maxVis: 4 },
  isDeleted: { defaultVis: 4, maxVis: 4 },
  createdAt: { defaultVis: 4, maxVis: 4 },
  updatedAt: { defaultVis: 4, maxVis: 4 },
  // Only a sealed record carries one, and only a `compliance` caller (level 2) reads a sealed
  // record — so a released row keeps the timestamp without publishing it.
  sealedAt: { defaultVis: 2, maxVis: 2 },

  // Descriptive metadata, all of it rendered by eagle-public's document list today.
  displayName: { defaultVis: 4, maxVis: 4 },
  documentFileName: { defaultVis: 4, maxVis: 4 },
  description: { defaultVis: 4, maxVis: 4 },
  fileExt: { defaultVis: 4, maxVis: 4 },
  fileSize: { defaultVis: 4, maxVis: 4 },
  mimeType: { defaultVis: 4, maxVis: 4 },
  type: { defaultVis: 4, maxVis: 4 },
  typeId: { defaultVis: 4, maxVis: 4 },
  milestone: { defaultVis: 4, maxVis: 4 },
  milestoneId: { defaultVis: 4, maxVis: 4 },
  projectPhase: { defaultVis: 4, maxVis: 4 },
  projectPhaseId: { defaultVis: 4, maxVis: 4 },
  documentAuthorType: { defaultVis: 4, maxVis: 4 },
  documentAuthorTypeId: { defaultVis: 4, maxVis: 4 },
  datePosted: { defaultVis: 4, maxVis: 4 },
  // Public in eagle-api too: its public document GET allows the field (ALLOWED_FIELDS).
  sortOrder: { defaultVis: 4, maxVis: 4 },
  dateUploaded: { defaultVis: 4, maxVis: 4 },
  documentAuthor: { defaultVis: 4, maxVis: 4 },
  documentSource: { defaultVis: 4, maxVis: 4 },
  isFeatured: { defaultVis: 4, maxVis: 4 },
  region: { defaultVis: 4, maxVis: 4 },
  eaoStatus: { defaultVis: 4, maxVis: 4 },
  legislation: { defaultVis: 4, maxVis: 4 },
  // SHA-256 of the file as uploaded to eagle-api. Not rendered anywhere, but not sensitive either.
  uploadSha256: { defaultVis: 4, maxVis: 4 },
  // Not stored: a keyword list's marked-up `displayName` and `description` (`highlight=true`), kept
  // by the redactor only for the parts whose field the row still holds.
  highlighted: { defaultVis: 4, maxVis: 4 },

  // Records-management identifiers; public by EAO policy.
  orcsClassification: { defaultVis: 4, maxVis: 4 },
  edrmsRecordNumber: { defaultVis: 4, maxVis: 4 },

  // Extraction state, written by patchExtraction. `extraction` is the sanitised provenance object.
  contentExtracted: { defaultVis: 4, maxVis: 4 },
  contentExtractedAt: { defaultVis: 4, maxVis: 4 },
  contentPageCount: { defaultVis: 4, maxVis: 4 },
  // `pageCount` counts PDF pages; `contentPageCount` above counts chunks. Absent = unknown.
  pageNumbered: { defaultVis: 4, maxVis: 4 },
  pageCount: { defaultVis: 4, maxVis: 4 },
  contentExtractionError: { defaultVis: 4, maxVis: 4 },
  extractionMethod: { defaultVis: 4, maxVis: 4 },
  extraction: { defaultVis: 4, maxVis: 4 },

  // The padded copy of `displayName` the index sorts on (helpers/natural-sort). Derived, so no
  // response has a reason to carry it; refusedWriteKeys then refuses it as a body key too.
  displayNameSort: { defaultVis: 0, maxVis: 0 },
  // The title-writer's record of the stored PDF (original length and hash, lease): bookkeeping,
  // never public, and 0/0 also refuses it as a body key — only the pdf-title endpoints write it.
  pdfTitle: { defaultVis: 0, maxVis: 0 },

  // Never public. The download route reads `s3Key` off the raw row; `ownRead` is the
  // pre-cascade ACL.
  s3Key: { defaultVis: 0, maxVis: 0 },
  read: { defaultVis: 0, maxVis: 0 },
  readLevel: { defaultVis: 3, maxVis: 3 },
  ownRead: { defaultVis: 0, maxVis: 0 },
  vis: { defaultVis: 0, maxVis: 0 },

  // Cosmos system fields.
  _rid: { defaultVis: 0, maxVis: 0 },
  _self: { defaultVis: 0, maxVis: 0 },
  _attachments: { defaultVis: 0, maxVis: 0 },
  _ts: { defaultVis: 0, maxVis: 0 },

  eaglePushedAt: { defaultVis: 2, maxVis: 2 },

  // Intake bookkeeping, set by the server only; 0/0 also refuses each as a PUT body key.
  publishOnRelease: { defaultVis: 0, maxVis: 0 },
  publishRequestedBy: { defaultVis: 0, maxVis: 0 },
  extractionQueuedAt: { defaultVis: 0, maxVis: 0 },
  // Why a publish-on-upload stayed unpublished; staff read it to republish by hand.
  publishRefused: { defaultVis: 2, maxVis: 2 },

  // The chunk ingest repeated-failure guard (controllers/nosql/document.js). Operators read them to
  // see why an ingest 409s; they describe the pipeline, not the document, so never public.
  chunkIngestFailures: { defaultVis: 2, maxVis: 2 },
  chunkIngestFailedAt: { defaultVis: 2, maxVis: 2 },
  // Stamped by a DELETE that kept the row: a chunk or index entry was left (helpers/purge.js).
  chunkPurgeFailedAt: { defaultVis: 2, maxVis: 2 },

  // Writers need it back for optimistic concurrency; every WRITE_ROLES holder is level 2 or lower.
  _etag: { defaultVis: 2, maxVis: 2 }
};
