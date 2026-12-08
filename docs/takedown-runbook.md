# Takedown runbook

For a privacy breach or a record published in error, and nothing else. A routine correction is an
ordinary narrow through `PUT /:id/level` and stops at step 1.

## 1. Narrow the record

As `sysadmin` for a project. A document also takes `staff` with a non-empty `reason`, through
`PUT /api/documents/:id/level` only; every other role gets 403.

```
PUT /api/projects/:id/level     { "level": 2, "reason": "personal information published in error" }
PUT /api/documents/:id/level    { "level": 2, "reason": "..." }
```

Level 2 is staff-only; use level 1 if EAO staff must not see it either. The route writes a
`record.takedown` audit row with your name and that reason, rewrites the row's ACL in AI Search, and
patches the document's chunks. On a project it cascades to every document in it, and to its
comment periods and their comments.

The chunks of a project's documents follow through the re-stamp queue. Text search hides them from
callers who cannot read the project before then: at once on the instance that took the request, and
within 60 seconds on the others. A run with no queue, such as a devbox script, leaves the documents
flagged until `node src/scripts/backfill-chunk-parent-fields.js --live --pending`.

The narrow also stamps `levelHeldAt` on the row. While the stamp is set, an eagle-api push or a
re-seed cannot raise the row's level, so neither undoes the takedown. A later move through the same
route clears the stamp when it reaches level 4, or for a project when it reaches the level Eagle
last sent.

A document narrowed through its own route also keeps your reason in `levelHeldReason`.

A push can still lower a held row. The one exception is a row released at level 3 (marked
`levelThreeReleasedAt`): it keeps level 3 in `ownRead` when Eagle sends level 2, and its `read`
stays capped by its project.

A takedown hold survives the release of taken-over documents to Eagle, so a later publish in Eagle
cannot open the document. The release steps are in `docs/eagle-api-port.md`, section "Release
taken-over documents to Eagle".

The release drops only a hold whose reason is `Unpublished in eagle-admin` or `Comment attachment
rejected`. Never use either as the reason of a takedown.

## 2. Purge the search index

Step 1 leaves the row in the index under a narrowed ACL. Removing it outright is `deleteFromIndex`
plus `deleteChunksForDocument` in `src/search/ai-search.js`; nothing runs them on a schedule,
because AI Search indexers are a `_ts` high-water mark and never see a delete.

`src/helpers/purge.js` calls them, behind `DELETE /api/documents/:id?purge=true` (sysadmin only)
and the seed's `--reconcile`. It deletes the Cosmos record too, so use it only when the record must
not exist. A plain `DELETE /api/documents/:id` only flags the document and narrows it to staff.

With search configured, a failed index delete keeps the record and the DELETE answers 503, so a retry
can finish. While search is unreachable the DELETE keeps answering 503, so narrow access first
(step 1) and retry the delete once search is back.

`DELETE /api/projects/:id` only flags the project and narrows it to staff; it purges nothing. For
chunks alone, run `node src/scripts/purge-extraction.js`. No path touches the stored file in object
storage.

## 3. Invalidate the Front Door cache

Front Door caches DEMI files on the `demi-documents` route (`/demi-search/documents/*`) and the
recent-uploads list on the `demi-cached` route. Both routes sit on the eagle-public endpoint of each
environment, and on test also on the eagle-public-next endpoint. `/demi/api/*` and the DEMI
frontend's `/api/*` route are never cached.

| Environment | Profile | Resource group | Endpoints |
|---|---|---|---|
| Test | `eagle-edge-test` | `c4b0a8-test-rg` | `eagle-public-test`, `eagle-public-next-test` |
| Prod | `eagle-edge-prod` | `rg-eagle-public-prod` | `eagle-public-prod` |

Purge every endpoint in the table. Test:

```
for e in eagle-public-test eagle-public-next-test; do
  az afd endpoint purge -g c4b0a8-test-rg --profile-name eagle-edge-test --endpoint-name "$e" \
    --content-paths '/demi-search/documents/<id>' '/demi-search/documents/<id>/*' \
    '/demi-search/documents/recent-uploads'
done
```

Prod:

```
az afd endpoint purge --subscription be5924ac-1083-4a1b-be92-7b444882cfd9 -g rg-eagle-public-prod \
  --profile-name eagle-edge-prod --endpoint-name eagle-public-prod \
  --content-paths '/demi-search/documents/<id>' '/demi-search/documents/<id>/*' \
  '/demi-search/documents/recent-uploads'
```

## 4. Accept what cannot be recalled

Downloads, mirrors and search-engine caches outside EPIC are unrecoverable. Record that in the
incident, do not treat the steps above as reaching them.

## 5. Verify

Anonymous `GET /api/documents/:id` returns 404, and the record is absent from
`GET /api/search?dataset=Document&keywords=<term>`. Both anonymous — an authenticated check proves
nothing.

On prod, `/api/*` reaches eagle-api, so use the DEMI paths on `projects.eao.gov.bc.ca`: anonymous
`GET /demi-search/documents/<id>/download` returns 404, and the record is absent from
`GET /demi-search/search?dataset=Document&keywords=<term>`.
