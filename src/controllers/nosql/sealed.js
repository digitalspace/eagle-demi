'use strict';

/**
 * /demi/access/attribute-level-access/ "Level 0: sealed compartment": a document with
 * `read: ['compliance']` that only these audited routes, with their own guard chain, can open.
 */

const crypto = require('crypto');

const documents = require('../../repositories/documents');
const projects = require('../../repositories/projects');
const chunks = require('../../repositories/chunks');
const { settleAclWrite } = require('../../domain/documents');
const {
  resolveAccess, systemAccess, pageSizeFor, readForLevel, levelOfRead, isDemiSeal
} = require('../../helpers/access-sql');
const { ownedOutsideEagle } = require('../../ownership/document');
const { serverError } = require('../../helpers/response');
const aiSearch = require('../../search/ai-search');
const { logger } = require('../../utils/logger');
const { auditEvent } = require('../../utils/audit');
const { redactForAccess } = require('../../vis/redact');
const { naturalSortKey } = require('../../helpers/natural-sort');
// Shared, so both routes read the same store and hand out a link that expires after the same window.
const { DOWNLOAD_URL_TTL_SECONDS, storeToSign } = require('./document');

/** The level a released record lands on — team only, never back onto the ladder above it. */
const RELEASE_LEVEL = 1;

/**
 * The ONLY access context that lifts the sealed exclusion (`opensSealed`). Built here and nowhere
 * else, so every read of a level-0 row happens on a route that audits it.
 */
const compartmentAccess = (req) => ({ ...resolveAccess(req), compartment: true });

/**
 * A level-0 row no Eagle push reopens: sealed here, owned by DEMI, or held at its level. Release is
 * the only exit for all three. Any other level-0 row came from an Eagle push and is not a seal.
 */
const inCompartment = (doc) => Boolean(doc) && levelOfRead(doc.read) === 0 &&
  (isDemiSeal(doc) || ownedOutsideEagle(doc) || Boolean(doc.levelHeldAt));

exports.createSealed = async (req, res) => {
  try {
    const access = compartmentAccess(req);
    const { project, displayName, s3Key } = req.body || {};

    if (!project || !displayName || !s3Key) {
      return res.status(400).json({ error: 'Missing required fields: project, displayName, s3Key' });
    }

    // systemAccess for the parent check only: a `compliance` holder is not privileged on the
    // ladder, so a staff-only project would 404 its own seal.
    const parentProject = await projects.getById(systemAccess(), String(project));
    if (!parentProject) {
      return res.status(404).json({ error: `Parent Project with id ${project} not found.` });
    }

    const now = new Date().toISOString();
    // Not capped by the parent: level 0 is narrower than any parent. In AI Search, `filterFor`
    // hides the row by the same exclusion.
    const saved = await documents.upsert({
      id: crypto.randomUUID(),
      projectId: String(project),
      sourceSystem: 'demi',
      displayName,
      displayNameSort: naturalSortKey(displayName),
      s3Key,
      read: readForLevel(0),
      isPublished: false,
      isDeleted: false,
      contentExtracted: false,
      sealedAt: now,
      createdAt: now,
      updatedAt: now
    });

    auditEvent(req, {
      action: 'sealed.create',
      targetType: 'document',
      targetId: saved.id,
      projectId: saved.projectId,
      detail: { displayName: saved.displayName }
    });

    return res.status(201).json(redactForAccess('documents', saved, access));
  } catch (err) {
    return serverError(res, err, 'sealed controller failed');
  }
};

exports.listSealed = async (req, res) => {
  try {
    const access = compartmentAccess(req);
    const { pageSize, error } = pageSizeFor(access, req.query.pageSize);
    if (error) return res.status(400).json({ error });

    const { items, continuationToken } = await documents.listSealed(access, {
      pageSize,
      continuationToken: req.query.continuationToken
    });

    if (continuationToken) res.setHeader('x-continuation-token', continuationToken);

    auditEvent(req, {
      action: 'sealed.list',
      targetType: 'document',
      detail: { count: items.length }
    });

    // Enough to find a record and ask for it, never enough to read one.
    return res.json(items.map(row => ({
      id: row.id,
      projectId: row.projectId,
      sealedAt: row.sealedAt || null,
      title: row.displayName || null
    })));
  } catch (err) {
    return serverError(res, err, 'sealed controller failed');
  }
};

exports.getSealed = async (req, res) => {
  try {
    const access = compartmentAccess(req);
    const doc = await documents.getById(access, req.params.id, req.query.project);

    // A record that is not sealed is not found HERE: this route is the compartment, not a second
    // door onto the ladder.
    if (!inCompartment(doc)) {
      return res.status(404).json({ error: 'Sealed record not found' });
    }

    auditEvent(req, {
      action: 'sealed.read',
      targetType: 'document',
      targetId: doc.id,
      projectId: doc.projectId
    });

    return res.json(redactForAccess('documents', doc, access));
  } catch (err) {
    return serverError(res, err, 'sealed controller failed');
  }
};

/** Presigned download for a sealed record, gated like `getSealed`. */
exports.downloadSealed = async (req, res) => {
  try {
    const access = compartmentAccess(req);
    const doc = await documents.getById(access, req.params.id, req.query.project);

    if (!inCompartment(doc)) {
      return res.status(404).json({ error: 'Sealed record not found' });
    }
    const store = doc.s3Key && await storeToSign(doc.s3Key);
    if (!store) {
      return res.status(404).json({ error: 'Document has no stored file.' });
    }

    const fileName = doc.s3Key.split('/').pop();
    const url = await store.getDownloadUrl(doc.s3Key, {
      expirySeconds: DOWNLOAD_URL_TTL_SECONDS,
      fileName
    });

    auditEvent(req, {
      action: 'sealed.download',
      targetType: 'document',
      targetId: doc.id,
      projectId: doc.projectId
    });

    return res.json({
      url,
      expiresIn: DOWNLOAD_URL_TTL_SECONDS,
      fileName,
      displayName: doc.displayName || null
    });
  } catch (err) {
    return serverError(res, err, 'sealed controller failed');
  }
};

/**
 * The only exit from level 0: `PUT /documents/:id/level` refuses level 0 both ways. One
 * `compliance` holder is enough to release.
 */
exports.releaseSealed = async (req, res) => {
  try {
    const access = compartmentAccess(req);
    const { caseNumber, decision } = req.body || {};

    if (!String(caseNumber || '').trim()) {
      return res.status(400).json({ error: 'caseNumber is required to release a sealed record.' });
    }
    if (!String(decision || '').trim()) {
      return res.status(400).json({ error: 'decision is required to release a sealed record.' });
    }

    const existing = await documents.getById(access, req.params.id, req.query.project);
    if (!inCompartment(existing)) {
      return res.status(404).json({ error: 'Sealed record not found' });
    }

    const updated = await documents.setPublished(existing.id, existing.projectId, RELEASE_LEVEL);

    // Before the cascade below, which can 500: the release has already landed by here, and this row
    // is the record of who took a document out of the compartment and on whose authority.
    auditEvent(req, {
      action: 'sealed.release',
      targetType: 'document',
      targetId: existing.id,
      projectId: existing.projectId,
      detail: { caseNumber, decision }
    });

    const acl = readForLevel(RELEASE_LEVEL);
    await aiSearch.writeAcls(aiSearch.indexes().documents, [
      { id: existing.id, read: acl, isPublished: false }
    ]);

    // The COMPARTMENT's access, not systemAccess(): system carries the exclusion, so it cannot see
    // the sealed chunks it must re-derive and they would stay sealed under a released document.
    const chunkAcl = await chunks.setAclForDocument(access, existing.id, acl);
    // Staff can widen the document once its row is released, and their chunk write skips sealed chunks.
    await settleAclWrite(updated);
    if (chunkAcl.failed > 0) {
      logger.error('[sealed] chunk ACL patch partially failed', {
        documentId: existing.id, ...chunkAcl
      });
      return res.status(500).json({
        success: false,
        error: 'Record released, but its extracted text was not fully updated.'
      });
    }

    return res.json(redactForAccess('documents', updated, access));
  } catch (err) {
    return serverError(res, err, 'sealed controller failed');
  }
};
