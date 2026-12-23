'use strict';

// eagle-api's rules for a document create's parent and sent documentSource, as the sync-out dry run models them.

/** eagle-api's `STORED_SOURCE_PARENTS`: the parent schemas each sent documentSource fits. */
const SOURCE_PARENTS = Object.freeze({
  PROJECT: ['Project'], 'PROJECT-NOTIFICATION': ['ProjectNotification'],
  COMMENT: ['Project', 'ProjectNotification'], UPDATE: ['Project', 'ProjectNotification']
});

/** eagle-api's 400 text for a document's sent `source` under `parent`, else null. */
function sourceRefusal(source, parent) {
  if (source === '') return parent === 'Project' ? null : 'documentSource is required under a project notification';
  return SOURCE_PARENTS[source].includes(parent) ? null : `documentSource ${source} does not fit a ${parent} parent`;
}

/**
 * eagle-api's answer to a document create: `{ refused }` with its 400 text, else the `documentSource` it stores.
 * `holds(schema)` resolves truthy when Eagle holds the body's `project` under that schema.
 */
async function documentSourceOf({ notificationDocuments }, body, holds) {
  // An eagle-api without notification parents ignores a sent source.
  const source = notificationDocuments ? body.documentSource ?? '' : '';
  if (source !== '' && !Object.hasOwn(SOURCE_PARENTS, source)) {
    return { refused: `documentSource must be one of ${Object.keys(SOURCE_PARENTS).join(', ')}` };
  }
  const parent = await holds('Project') ? 'Project' : 'ProjectNotification';
  if (parent !== 'Project' && !await holds(parent)) return { refused: `project ${body.project} does not exist` };
  if (!notificationDocuments && parent !== 'Project') return { refused: 'this eagle-api accepts only a project parent' };
  const refused = sourceRefusal(source, parent);
  return refused ? { refused } : { documentSource: source };
}

module.exports = { documentSourceOf };
