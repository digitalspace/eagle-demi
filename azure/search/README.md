# AI Search definitions

The index, indexer and data-source definitions for `demi-search-test`, exported from the live
service on 2026-08-04. Until this export they existed **only** on the service — hand-POSTed from
inside the VNet, with nothing in git able to rebuild them.

Bicep creates the search *service*; it cannot create the definitions inside it, because they are
data-plane objects and the data plane is unreachable from outside the VNet. They are here so the
environment is rebuildable and so schema changes show up in a diff.

**`src/scripts/apply-search-definitions.js` applies them.** It is dry-run by default, writes indexes
before indexers, applies an index the app is serving from only when the change ADDS fields, and never
writes a data source. **`--only <name>` narrows a run to one index and its indexer** — `--only
projects` or `--only projects-indexer` both resolve to the same pair — which is what you want when
restoring service, since it leaves every other index untouched. Its header carries the run instructions;
this file stays the reference for what the objects ARE and for the grant they need. Do not restate
one in the other — a duplicated operational doc drifting into a false claim is the failure this repo
has already had.

## The names

**CUT OVER 2026-08-22. These files and the live service now agree** — `chunks`, `projects`,
`documents`. DEMI serves all of EAO, so the product prefix bought nothing.

An index name is immutable, so the rename was a create-and-refill, staged over three changes:
definitions and code defaults first, then the apply script, then the `SEARCH_INDEX*` flip once the
new indexes matched their Cosmos totals (393 / 60,578 / 1,128,733).

**The `demi-*` indexes and indexers were DELETED 2026-08-24** (Search Service Contributor granted
to the app identity at service scope, deleted from inside the VNet, grant revoked, identity verified
back to Search Index Data Contributor only). Rollback is no longer a settings flip: it is a refill from
Cosmos with `apply-search-definitions.js --live` + indexer run. The three `demi-*-ds` data sources
stay — they name Cosmos containers and the live indexers use them. Keeping the old set had doubled
every hand PUT and already rotted once (`demi-projects` 12 vs 20 fields).

The staged history — all three steps are DONE. Past tense on purpose: the rollback walks it
backwards, so the reader doing that needs to know what each step did.

1. **Definitions took the plain names**, and `SEARCH_INDEX`, `SEARCH_INDEX_PROJECTS` and
   `SEARCH_INDEX_DOCUMENTS` became app settings in `azure/modules/api-function-flex.bicep`. They were
   pinned to the old `demi-` names at that point, so that deploy changed nothing the app queried.
   Only two of the three had ever been settings before, which is why a settings-only cutover was
   impossible until then.
2. **The indexes and indexers were created** from these files by
   `node src/scripts/apply-search-definitions.js --live`, run on the devbox (`demi-devbox-<env>`)
   via `demi-run` (not Kudu — its SCM container has no managed-identity endpoint; see
   the root `README.md` recipe). They filled on their PT5M schedule to
   393 / 60,578 / 1,128,733 while the old indexes kept serving.
   **That command still applies a WIDENING today** — see the restore section below for what it
   refuses and what to do instead.
3. **The three defaults were flipped** and the template deployed, which is the cutover itself.
   Deploying `api-function-flex.bicep` is therefore no longer a no-op: those defaults are what land in the
   live app settings. Rolling back now means refilling under the old names first (they no longer exist).

`src/search/eagle-query.js`'s `DATASET_INDEX` is the one thing that moves in step 1 rather than
step 3: it is a **schema** lookup naming which file in `indexes/` to read field types from, never a
wire name, and `test/search/eagle-query.test.js` pins that every value it holds is a file on disk.
Getting that wrong does not fail — `fieldsFor` returns an empty map and every filter and sort is
silently dropped under a 200.

## Reading them

| Directory | What it is |
|---|---|
| `indexes/` | Field schemas. `chunks` is the search corpus; the other four are metadata. |
| `indexers/` | The Cosmos-to-index sync jobs. All five run on `PT5M`. |
| `datasources/` | Cosmos NoSQL connections and the `SELECT` each indexer pulls. |

The five indexes, and what the app does with each:

| Index | Cosmos container | Data source | App setting | What it answers |
|---|---|---|---|---|
| `chunks` | `chunks` | `demi-chunks-ds` | `SEARCH_INDEX` | Deep Search over extracted document text. |
| `projects` | `projects` | `demi-projects-ds` | `SEARCH_INDEX_PROJECTS` | Every project read: keyword, filter and sort. |
| `documents` | `documents` | `demi-documents-ds` | `SEARCH_INDEX_DOCUMENTS` | Every document read. |
| `activities` | `updates` | `demi-updates-ds` | `SEARCH_INDEX_ACTIVITIES` | `dataset=RecentActivity` WITH keywords. |
| `project-notifications` | `notifications` | `demi-notifications-ds` | `SEARCH_INDEX_PROJECT_NOTIFICATIONS` | `dataset=ProjectNotification` WITH keywords. |

The last two are different from the first three in two ways, and both are deliberate.

They rank rows and return **ids only**: `id, eagleId, projectId` and `id, eagleId`. Their
searchable fields are `retrievable: false` because `controllers/search/keyword-index.js` reads each
row back from Cosmos through the mapper the keywordless page uses. Both paths answer one shape, and
a row the index holds but Cosmos does not admit drops out of the page.

**Their app setting is a kill switch, and it is OFF unless something turns it on.** Absent and
empty mean the same thing: the dataset answers keywords from Cosmos with `CONTAINS`, without
ranking or a half-typed last word, and the app logs one warning per process. There is no code
default index name for these two — only the param file naming an index turns one on. Nothing to
restore, nothing to reindex either way: it is a settings change. The other three have no such
switch, because nothing else can answer them.

An index name that IS set but names an index the service does not hold answers 404 per query. The
app treats that as the same fact and falls back to Cosmos, warning once. Every other search failure
— 403, a bad field, a timeout — is still a 502: the index is there and the query is not, and an
unranked page must not be published as though the index produced it.

Flip it in `azure/main.<env>.bicepparam`, never on the app. `appSettings` is a whole-collection PUT,
so a value set in the portal or with `az functionapp config appsettings set` is deleted by the next
infra deploy and the switch goes back off.

`activities.content` is the one field under a custom analyzer other than `filename`: an update body
can hold HTML, so `html_text` puts the `html_strip` char filter in front of the standard tokenizer.
Without it `p` and `br` are indexed as words.

`@odata.etag` is stripped — it is server-assigned and rejected on re-POST. Data-source
`connectionString` is `null` because Azure redacts it on read, not because it is unset; a restore
has to supply it. The export refuses to write any file whose credential came back non-null.

**The data sources keep their `demi-` names and are not part of the rename.** A data source names a
Cosmos container, never an index, so the same `demi-chunks-ds` feeds both the old indexer and the
new one — there is nothing in it that a rename would correct. Renaming one would mean re-POSTing
it, and that means someone handling the `connectionString` the export deliberately redacts, for no
change in behaviour. Old and new indexers share them.

## Data checks

An index can carry every field the app selects and still hold nothing in them. The schema probe
cannot see that: the fields are there, and empty. `/demi/runbooks/search-outage/`, "Fields null on
every row", has the cause and the fix.

`data-checks.json` is the list of value checks. Each entry names an index, the field it is about, an
OData `$filter` describing the rows that must not be there, and how many are tolerated:

```json
{ "index": "projects", "field": "currentPhaseNameId",
  "filter": "currentPhaseNameId eq null and isPublished eq true and legislationYear ne 2025",
  "max": 0 }
```

**The checks count the `Id` twins, not the two fields the site renders.** `currentPhaseName` and
`eacDecision` are `filterable: false`, so they cannot be counted at all. Their twins can, and they
are null in the same failure and never in any other: the data source projects
`c.currentPhaseName.name AS currentPhaseName` beside `c.currentPhaseName._id AS currentPhaseNameId`,
so a bare id string in Cosmos leaves both undefined. Counting the twin needs no index change.

**Scoped to published rows.** An unpublished draft legitimately has no phase and no decision yet,
and an unscoped count would fail the gate on every new project. `isPublished` is what the site
reads, so it is what the checks count.

**Building Canada Act rows are left out.** A `legislationYear` 2025 project is under the federal
Act, so it has no EAO phase or decision and the checks skip it. A row with no year still counts,
since OData `null ne 2025` is true.

`GET /health/search-data` runs them. Per entry it sends one `top: 0, count: true` query to the live
index the app settings point at, and answers 200 when every count is within its maximum, 503 when
any is over or an index is not deployed. Counts only — it returns no rows, needs no credential, and
uses the data-plane read the app identity already has.

`scripts/search-data-probe.sh <base-url>` calls it and prints one line per check:

```
projects currentPhaseNameId 0/0 ok
projects eacDecisionId 0/0 ok
```

It exits 0 on a 200 and 1 on anything else, and a failure prints the usual cause: eagle-api pushed a
project before its List references were resolved, so re-push from the eagle-api pod and wait one
`PT5M` indexer tick. `/demi/runbooks/search-outage/`, "Fields null on every row", has the command.

It runs in two places. `verify-search-schema` in `azure-deploy-prod.yaml` runs it after the schema
probe, so a release is blocked while production data is wrong. `prod-health.yaml` runs both probes
against production every six hours, which is what catches rows going empty between deploys.

**A published project that is legitimately phaseless raises that check's `max`, it does not delete
the check.** Deleting one stops the whole field being watched; a `max` of 1 still catches the
failure this exists for, which empties every row at once. Say in the `note` which project it is.

Adding a check means adding an entry. The filter has to name the field, and every field it names has
to be `filterable: true` in the index definition, or the query is a 400 the endpoint reports as
`check failed` — a check that can never answer. `test/controllers/search-data.test.js` holds every
entry against the committed definition, so that is caught before it is committed rather than on the
next production run. Filterable cannot be turned on in place; it is a rebuild, not a widening, so
prefer a filterable field that goes null in the same failure over changing an index.

## Adding a field — the order that matters

**Know which kind of change you are making before you start** — the line is not where you would
guess, so take it from the service's own list rather than from intuition
([Update or rebuild an index](https://learn.microsoft.com/en-us/azure/search/search-howto-reindex),
read 2026-08-24):

- **No rebuild:** adding a field; setting `retrievable` on an existing field; `searchAnalyzer` on a
  field that already has an `indexAnalyzer`; adding an analyzer definition; semantic configurations,
  scoring profiles, synonym maps, CORS. A new field is `null` on every existing row until an indexer
  reset re-pulls them.
- **Rebuild — drop and refill:** changing a field's name, data type, or `searchable` / `filterable` /
  `sortable` / `facetable`; assigning `analyzer` or `indexAnalyzer` to an existing field; deleting a
  field; adding an existing field to a suggester.

For `chunks` a rebuild means 1,128,733 rows that cannot be regenerated from Mongo, so the difference
is not academic there. `retrievable` being on the cheap side of that line is what makes hiding
`content` a single PUT rather than a refill.

`fileNameTokens` on `documents` is what that line buys you. `keywords=mine` has to match
`2019-mine-plan.pdf`, and re-analyzing `documentFileName` under the `filename` PatternTokenizer is
squarely on the rebuild side. So the text is added a SECOND time instead: a new
`searchable`/non-retrievable field carrying `c.documentFileName` under the new analyzer, with the
plain column left exactly as it was. Two copies of one string is the cheap half of that trade — the
alternative is dropping and refilling 60,578 rows. `nameTokens` on `projects` is the same field for
the same reason, carrying `c.name`: every searchable projects field is `en.microsoft`, so
`keywords=mine` matched none of the projects named "... Mine".

`contentTokens` on `chunks` copies `c.content` under the built-in `standard.lucene` analyzer, which
keeps stop words such as `mine`. A built-in analyzer needs no definition, so the PUT only adds a
field. The apply script refuses an `analyzers` change on a serving index, and the service takes a
live index offline to add one.

`searchChunks` searches and highlights the copy only when a query term is in `ANALYZER_STOPWORDS`
(`src/search/stopwords.js`). Every other passage query searches `content` alone, so its ids, totals
and order match an index without the copy. The passage snippet uses the copy's fragments only for a
hit with no `content` fragment, because the copy has no stemmer.

Two service rules met on 2026-08-25 while adding it: `stored: false` is rejected on
`api-version=2024-07-01` (keep `stored: true`), and adding an analyzer or tokenizer to a live index
is refused without `allowIndexDowntime=true` on the PUT — a few seconds offline, so do it, but only
on the index PUT and never as a default in `apply-search-definitions.js`.

Project keyword search (`PROJECT_SEARCH_FIELDS` in `src/search/ai-search.js`) matches eight
searchable fields: `name`, `displayName`, `description`, `proponent`, `nameTokens`,
`searchLabels`, `tags` and `tagsTokens`. The label columns (sector, or the Track sub-type when
there is no sector, status, region, type, phase and EA decision) are not searchable themselves;
`demi-projects-ds` joins them into `searchLabels`, which is a new field and so a plain widening
rather than a rebuild.
`/health/search-schema` checks the field list against the live index, but the deploy gate asks the
app that is already running, so it protects only the releases after the one that adds the check.
The release that first searches `searchLabels` relies on the index being widened by hand before
it deploys; against an index without the field, every project keyword search is a 400.

`tags` on `projects` holds former and alternate names, set in DEMI through `PUT /api/projects/{id}`,
so "West Coast Oil Pipeline" finds the project now named "Pacific Link". It is a
`Collection(Edm.String)`, searchable and not retrievable, under `en.microsoft` like
`searchLabels`. A collection rather than one joined string because Cosmos SQL has no way to join
an array, and the indexer maps a JSON array of strings straight onto a collection.
`tagsTokens` is the same list under the `filename` analyzer, as `nameTokens` is for `name`, so a
stopword in a tag ("The Mine") still matches. `demi-projects-ds` selects both as
`(IS_ARRAY(c.tags) ? ARRAY(SELECT VALUE t FROM t IN c.tags WHERE IS_STRING(t)) : null)`: a row
with no tags indexes as null, and an element that is not a string is left out, since one row the
collection cannot hold would fail the whole indexer run. The document search's project leg
searches both too, so documents follow the tag. A `PUT` that sends `tags` to a Track project or
its `eagle-<eagleId>` copy then copies the stored list onto the other row, unless the same `PUT`
changes `eagleId`. That copy does not check the caller's access to the other row's read list,
because the two rows can have different read lists. But a `tags` write is refused (400) when the
field visibility setting for `tags` on either row refuses the caller. The copy writes only the tag
list, and it is audited.

Both are new fields, so a plain widening. Same order as `searchLabels`, because the app that ships
them searches them on every project keyword query and the document search's project leg:

1. PUT the `projects` index and `demi-projects-ds`, then reset and run `projects-indexer`, in one
   step: `scripts/demi-devbox.sh apply --env test --only projects --datasources demi-projects-ds
   --yes`, or the `with-search-admin.sh apply` form below. Wait for the run entry to report as
   many items processed as the `projects` container holds, with none failed.
2. Check the live index searches the fields: `scripts/search-schema-probe.sh <api base url>`
   posts the committed definitions to `/health/search-schema` and must answer ok for `projects`.
3. Deploy the app.

An app deployed ahead of step 1 does not 400: whichever of `tags` and `tagsTokens` the service
names, the search drops both, retries once, marks the result `meta.degraded` and logs an error;
the Projects count is not retried and reads as unknown. An index that has `tags` but not
`tagsTokens` loses both until it is widened. That is a fallback, not the deploy path.

Five `projects` columns carry the DEMI-only assessment fields of a project row. Each is filterable,
retrievable, not searchable, not sortable and not facetable. Each is guarded in `demi-projects-ds`,
so a row that lacks the field or holds the wrong type indexes as null instead of failing the run.

| Column | Type | Source |
|---|---|---|
| `phaseIds` | `Collection(Edm.String)` | `c.phaseIds`, string elements only |
| `activeWorkId` | `Edm.Int32` | `c.activeWork.trackWorkId`, the Track work id |
| `activeWorkAct` | `Edm.String` | `c.activeWork.eaAct` |
| `activeWorkType` | `Edm.String` | `c.activeWork.workType` |
| `activeWorkPhase` | `Edm.String` | `c.activeWork.currentPhase` |

They are a plain widening: apply them with the same `demi-devbox.sh apply` step as `tags`.

`proponentId` on `projects` was added on 2026-09-07, and it is a plain widening — no analyzer, no
rebuild. The facet panel filters by Organization ObjectId while the `proponent` column holds the
name the list renders and sorts on, so `src/search/eagle-query.js` maps `and[proponent]=<ObjectId>`
onto `proponentId`. Before the field existed that key was dropped and named in `meta.dropped`. The
new field is `null` on every row already in the index, and a filter applied over an empty column
matches nothing under a 200 — quieter than the dropped key it replaces. So the existing rows have to
be re-pulled before the app ships: PUT the index with `node src/scripts/apply-search-definitions.js
--live --only projects` (it applies a widening to an index the app is serving from), PUT
`demi-projects-ds` with `put-search-datasources.js` so the SELECT carries `c.proponentId`, then
reset and run `projects-indexer` with the two POSTs below and wait for the run entry to report 393
processed.

**Fill Cosmos first.** The indexer can only carry what the record holds, and every seeded project
row held `proponentId: null` — eagle-api resolves it on push, but nothing re-pushes an existing
project. A re-seed of the projects stage fills it from the Organization the public search returns:
`node src/scripts/seed-nosql.js --only projects --live` on the devbox. Do that, then reset and run
the indexer, then read one row back before deploying the app.

`dateUpdated` on `projects` and `documentUrl` on `activities` were added on 2026-09-12, both plain
widenings on the no-rebuild side of the line above. `dateUpdated` is the search page's "Last
updated" column and its default project sort; `documentUrl` is the "has an attachment" filter on the
activities list. **Each index and its data source need the PUT and an indexer reset** before the app
can use them: `projects` with `demi-projects-ds`, `activities` with `demi-updates-ds`. Until that is
done `sortBy=-dateUpdated` and `and[documentUrl]=true` are dropped and named in `meta[0].dropped`,
which is the quiet failure, not a broken page.

The `projects` half was applied on test on 2026-09-12 — index PUT, `demi-projects-ds` PUT, indexer
reset and run — so `dateUpdated` is in `PROJECT_SELECT` and on the project row. The `activities`
half is still outstanding, which is why `documentUrl` stays out of the activities select.

`pageNumbered` on `chunks` was added on 2026-09-15, with `c.pageNumbered` in `demi-chunks-ds`. It
is a plain widening: an `Edm.Boolean` saying that a chunk's `pageNumber` is the real PDF page rather
than a passage sequence number, written by the ingest only when the extraction carried page markers.
It is `null` on every chunk in the index today, which reads as false and keeps the label at
"Passage N" — the state the page has always been in. Until the index PUT lands, `CHUNK_SELECT` asks
for a column the live index does not declare, so every Deep Search pays one extra round trip through
the degrade path and logs it; the results are otherwise unchanged. No rebuild and no reset of the
whole corpus is needed to start: the re-extraction refills rows document by document and the
indexer's high-water mark carries each one as it lands.

`shortHeadline`, `summary`, `status` and `publishDate` on `activities` were added on 2026-09-23
(PUBLIC-159), with the same columns in `demi-updates-ds`. The first two are searched; the last two
carry the publish gate every non-staff keyword search and count sends:
`status eq null or (status eq 'published' and publishDate le <now>)`. Roll the Updates change out
in this order:

1. Deploy the infra bicep for the `updates` container's new index paths, and wait for Cosmos to
   finish the index rebuild (the container's index transformation progress reaches 100).
2. PUT the index, PUT the data source, then reset and run `activities-indexer`.
3. Deploy the DEMI app, with `updatesPublishDateFallback` at its `true` default.
4. Run `src/scripts/backfill-update-publish-date.js --live` on the devbox, then a dry run until it
   reports `undated=0`. Then set `updatesPublishDateFallback = false` and redeploy, so sorts on
   `publishDate` stop running on `dateAdded`.
5. Deploy eagle-api (its migration, then `demi-repush`), then eagle-admin.

Steps 2 and 3 are in that order because the app names the new fields in
`searchFields` and `$filter`, and the service answers an unknown field with a 400, which the
RecentActivity keyword search turns into a 502. The reset matters because a row pushed between the
index PUT and the data source PUT reaches the index with `status` null: it passes the gate there, so
a scheduled or draft Update is counted, and its `summary` is not searchable. The rows themselves
stay safe, because every keyword hit is read back from Cosmos through the same gate.

`/search/counts` answers from a 45-second cache, so a scheduled Update that goes live appears in the
counts up to 45 seconds after it appears in the list. This is accepted.

`searchVis` on `documents` was added on 2026-10-13. It is a plain widening: an `Edm.Int32` that is
filterable and nothing else, not retrievable, searchable, sortable or facetable. It holds the
widest level every searched field's own dial allows, over `displayName`, `documentFileName` and
`description`, so a native document list can send `searchVis ge <level>` and page and count in the
index. `demi-documents-ds` computes it in the SELECT: a missing dial allows every level, an integer
dial allows levels up to its value, and anything else (a string, `null`, 2.5) allows none, so the
row holds -1. The value is always between -1 and 4, so no stored dial can stop the indexer run.
Nothing writes it to Cosmos. A dial change bumps `_ts`, so the next indexer tick carries it.
The catalog entry is `0/0`, so a caller's `and[searchVis]` is dropped. Apply it with
`scripts/demi-devbox.sh apply --env test --only documents --yes`, which PUTs the index and
`demi-documents-ds` and resets `documents-indexer`. Until the reset finishes, the data check
`documents searchVis` reads over its maximum, because every existing row is null.

`sortOrder` on `documents` is a plain widening too: an `Edm.Double` that is sortable and nothing
else. It is Eagle's staff-set document order, which `GET /documents?sort=sortOrder` pages on.
Apply it with `scripts/demi-devbox.sh apply --env <env> --only documents --yes` before the app
that sends it ships. Rows stored before the transform kept `sortOrder` hold none, so the column
stays null until eagle-api re-pushes them (`scripts/demi-repush.js --kind document` in eagle-api).
The re-push bumps `_ts`, so the next indexer tick carries the values and no reset is needed.

`documentAuthorSort` on `documents` is a plain widening as well: an `Edm.String` that is sortable
and nothing else. It is the author in lower case, so names that differ only in capitals sort
together. `demi-documents-ds` computes it in the SELECT (`LOWER(c.documentAuthor)`), and nothing
writes it to Cosmos. No row changes when the data source does, so the indexer's high-water mark
re-pulls nothing, and every existing row holds null until `documents-indexer` is reset. Apply it
with `scripts/demi-devbox.sh apply --env <env> --only documents --yes`, which PUTs the index and
`demi-documents-ds` and resets and runs `documents-indexer`. A row with no author stays null after
the reset too. The catalog entry is `4/4`, the same as `documentAuthor`.

`createdAt` on `documents` is a plain widening too: an `Edm.DateTimeOffset` that is sortable and
retrievable and nothing else. It is the upload time, so documents with the same `datePosted` sort
by when they were uploaded, in the same direction as the `datePosted` sort. The catalog entry is
`4/4`, the same as `createdAt` on `documents`.

Intake and sealed rows hold `createdAt`. Eagle rows have none and stay null, so among themselves
they keep their `id` order. Apply it with `scripts/demi-devbox.sh apply --env <env> --only documents
--yes` before the app that sorts on it ships, which PUTs the index and `demi-documents-ds` and resets
and runs `documents-indexer` so existing rows pick up the value.

`isDeleted` on `documents` is a plain widening: an `Edm.Boolean` that is filterable and nothing
else. Every query to this index, from the native list and from `/search`, sends `isDeleted ne true`.
So a row Eagle deleted is left out of index pages and counts, for staff too.

`demi-documents-ds` computes it in the SELECT as true or false, never null. A row indexed before
the field holds null, and `null ne true` is true, so it still matches as live. The delete push
merges the flag into the index at once; rows deleted before the PUT drop out only after a reset.

Apply it with `scripts/demi-devbox.sh apply --env <env> --only documents --yes` before the app
that sends it ships, or every document search answers 502. The data check `documents isDeleted`
reads over its maximum until the reset finishes. The catalog entry is `0/0`, so a caller's
`and[isDeleted]` is dropped.

Widening an index is three separate writes in three different places, and doing them in the wrong
order takes the live search down for anonymous callers.

1. **PUT the index first** — before deploying the app that ships the widened
   `indexes/documents.json`. `src/search/eagle-query.js` reads field metadata from the committed
   JSON at require time, so an app deployed ahead of the index emits `$orderby datePosted desc`
   against a service with no such field. That is a 400, 400 is not retried, and the controller
   answers 502.
2. **PUT the data source with `src/scripts/put-search-datasources.js`** (run under
   `with-search-admin.sh`; `scripts/demi-devbox.sh apply` does steps 1 to 3 in this order for you).
   `/opt/eagle-demi` is a git checkout, so the devbox already has `azure/search/datasources/` and
   `DS_DIR` only matters when narrowing a run to one file — which is what `apply` uses it for,
   since this script writes every file in the directory it is given and `--only documents` must not
   rewrite the chunks data source on the way past. The committed files carry no credential and no identity; the
   script adds both at PUT time: a `ResourceId=…;IdentityAuthType=AccessToken` connection string
   for the Cosmos account in `COSMOS_ENDPOINT`, and an `identity` block
   (`#Microsoft.Azure.Search.DataUserAssignedIdentity`, `DS_IDENTITY_ID`) because both services run
   their indexers as a user-assigned identity. The block is accepted only on
   `2024-05-01-preview`; `2024-07-01` answers 400 "Cannot find nested property 'identity'". That
   identity needs Cosmos data reader (`…0001`) AND control-plane `Cosmos DB Account Reader Role`
   on the account, or the indexer PUT fails with "Unable to retrieve account endpoint".
   Hand recipe, if the script is unavailable: `apply-search-definitions.js` deliberately never writes one
   (`connectionString` is redacted on export), so the new columns are NOT projected until someone
   sends the file. Until then the indexer keeps its old `SELECT`, the new fields stay `null`, and
   **nothing reports an error** — the apply run says success.

   **You do not need the real credential.** `connectionString: "<unchanged>"` is accepted and
   returns 204, which is how a projection changes without anyone handling the secret the export
   redacts. Send the committed file with that one value swapped.

   **Whether the `DIFFERS` warning can fire depends on where you run this.** The script compares the
   live `container.query` against the committed copy. Only the packaged container lacks that copy:
   `scripts/package-api.py` ships `azure/search/indexes` and NOT `azure/search/datasources`, so
   inside the container there is nothing to compare against and the run prints
   `(ds demi-projects-ds ok)` while the data source is stale. Measured 2026-08-23. From a checkout
   the directory is present, and the devbox has one, so there the warning does fire and you can
   trust it. In the container **verify the live query directly instead**: GET the data source before
   and after and grep the new column out of `container.query`.
3. **Then the indexer.** A schema-only widening re-pulls **nothing** — the high-water mark is
   `_ts`, so existing rows are untouched and the new column stays `null` on every one of them,
   which makes the new filter match zero rows under a 200. The reset is what re-pulls them:

   **Do not reset while an execution is in progress.** The `PT5M` schedule means a tick can already
   be running when the reset lands, and when that tick finishes it writes back the high-water mark it
   started with, undoing the clear. The `run` that follows then has nothing to pick up and reports
   0 rows processed, which looks like a broken reset rather than a lost one (hit 2026-09-07). Check
   before you reset, and wait until it answers anything other than `inProgress`:

   ```bash
   curl -s "{endpoint}/indexers/{name}/status?api-version=2024-07-01" | jq -r '.lastResult.status'
   ```

   ```
   POST {endpoint}/indexers/{name}/reset?api-version=2024-07-01    -> 204
   POST {endpoint}/indexers/{name}/run?api-version=2024-07-01      -> 202
   GET  {endpoint}/indexers/{name}/status?api-version=2024-07-01
   ```

   **Leave a few seconds between the two POSTs.** The service applies the reset in its own time,
   and a `run` sent straight after it can still start from the old high-water mark. The run entry's
   `initialTrackingState` is a JSON string, not null: `"highWaterMark": -1` means the reset took,
   any other value is the old `_ts` and means reset and run again. `demi-devbox.sh` does this for
   you: it makes up to three attempts (two retries, waiting 20 s then 40 s before the run) and logs
   `DEMI_RESET_RETRY` before each retry; after the third failed attempt it logs
   `DEMI_RESET_NOT_APPLIED` and exits 1.

   Both POSTs need an empty-body content-length header or the REST API answers 411, not 204/202:

   ```bash
   curl -X POST -H "Content-Length: 0" "{endpoint}/indexers/{name}/reset?api-version=2024-07-01"
   curl -X POST -H "Content-Length: 0" "{endpoint}/indexers/{name}/run?api-version=2024-07-01"
   ```

   **A 202 means the run STARTED, not that any row moved.** The status document's top-level
   `status` is not a completion signal — it reads `running` the whole time the indexer is enabled
   on its schedule, reset or no reset.

   A running execution is listed only in `lastResult`; `executionHistory` lists finished runs,
   newest first. Find this run by its `startTime` and wait for **its** `status` to reach `success`,
   then compare `itemsProcessed` there against the index's document count.

   The PT5M schedule keeps appending steady-state ticks to the history with `itemsProcessed: 0` —
   checking the wrong entry, or checking too late, reads like the reset never finished. The
   projects indexer's run entry reports `393 processed, 0 failed` when it has
   done its job (61,587 for documents, measured 2026-09-05; 60,578 at cutover).

   A **data-only** change needs none of this: a Cosmos patch moves `_ts`, so the `PT5M` schedule
   picks it up on its own within five minutes — and that path needs **no role grant at all**, which
   matters because `run` is a definition operation and 403s once the grant is revoked.
4. **The app is the LAST step, not the first.** `src/controllers/search.js` routes a keywordless
   search carrying filters or a sort to the index, so deploying it after the index PUT but BEFORE
   the backfill has filled the new columns turns "the filter returns everything" into "the filter
   returns nothing" — quieter than the bug it fixes, and still a 200. Deployed before the index PUT
   it is a 400 that reaches anonymous callers as a 502. Order: **index, data source, backfill,
   indexer reset, app** — the backfill comes BEFORE the reset, or the re-pull carries the nulls it
   was meant to replace and a second reset is needed. (An earlier version of this line had the
   reset before the backfill; it was wrong, and the backfill script's own header had it right.)

Adding a field is an update, not a rebuild — existing documents keep their values and the new field
reads `null` until the indexer has run over them again.

`typeId`, `milestoneId`, `projectPhaseId` and `documentAuthorTypeId` were added to **`chunks`** on
2026-09-09, and they are a different kind of field from everything above: they are a COPY of the
parent document's columns, repeated on all ~1.1M chunks so a chunk query can filter on them without
first resolving the matching documents. `src/repositories/chunks.js` owns the list
(`CHUNK_PARENT_FIELDS`) and every writer reads it from there. The ingest paths stamp them on new
chunks and a document write re-stamps the old ones — the re-stamp runs on a storage queue
(`CHUNK_RESTAMP_QUEUE`, `src/jobs/restamp-chunks.js`), not on the request that caused it, because
the walk is proportional to the document and the push that triggers it is not. Both test and prod
name the queue. Without it the write logs one warning, flags the document row
`parentFieldsPending: true` and skips the re-stamp rather than walking the chunks on the request —
`CHUNK_RESTAMP_INLINE=1` asks for the inline walk, and it is for `func start` on a box with no
storage account. The same flag is written when the enqueue itself fails, so a lost re-stamp is a
countable row rather than a silent one: the nightly reconcile reports `parentFieldsPending=N` on the
line `demi-reconcile-drift-<env>` reads, and
`backfill-chunk-parent-fields.js --live --pending` walks exactly those documents and clears the flag
on the ones it verifies. A `--live --project <id>` run — the repair the poison alert names — clears
it too, on every document in that project whose chunks it proved to agree. A failed re-stamp is retried on a short delay the handler
sets itself (30 s, doubling), because the app-wide one-hour `visibilityTimeout` in `host.json` is
sized for a zip; the last of the three deliveries logs `[chunk restamp] job failed` and poisons the
message. So the only one-off
is `src/scripts/backfill-chunk-parent-fields.js` — its header carries the run instructions. No indexer
reset: the backfill's Cosmos PATCH moves `_ts` on every row it touches, which is what the PT5M
schedule already watches. The data-source PUT still has to come first, or that re-pull happens
under a `SELECT` with no such column and the high-water mark advances past it.

A chunk's `read` and `isPublished` follow its document through the same re-stamp. The walk copies the
row's effective `read`, which a project caps, never `ownRead`. `read` is not in `CHUNK_PARENT_FIELDS`
and does not bump `CHUNK_PARENT_FIELDS_VERSION`, so facets stay available while it is re-stamped.

A project that opens or closes flags each of its documents whose `read` moved, in the same patch as
the new `read`. It queues one message for the project, and the worker queues the per-document
message for each flagged document. A staff level move writes the chunks itself, then runs the same
check.

After every walk, `src/jobs/settle-chunks.js` re-reads the row and compares its chunks, `read`
included. When they agree it clears the flag. When they differ it raises the flag again, and the worker
fails that message, so the retry and poison rules above apply.

A process with no `CHUNK_RESTAMP_QUEUE` queues nothing. A devbox run sets none, so a project cascade
or a re-raised flag from it leaves its documents flagged until
`node src/scripts/backfill-chunk-parent-fields.js --live --pending`. The backfill also compares each
chunk's `read` with the row's and reports `aclTooNarrow`, `aclTooWide` and `aclUnknown`. It never
patches an `aclUnknown` row, and any such row or re-raised flag makes the run exit 1.

Text search hides chunks of a project or notification the caller cannot read without waiting for
the re-stamp. The chunk filter excludes them by `projectId` and by notification id. A team member
keeps the team-level chunks of a project it cannot read.

`projectId` is one of these fields too, and not only for filtering: it is what every chunk read
scopes access on, so a document moved from one project to another leaves its chunks answering the
old project's roles until they are re-stamped (chunks are partitioned by `documentId` and do not
move with the row). It needed no index or data-source change — both already carried it — and no
version bump: every ingest path has always written it, so a wrong value is caught by the ordinary
value comparison.

Every writer also stamps `parentFieldsVersion` (`Edm.Int32`, filterable, retrievable, not facetable
or sortable), holding `CHUNK_PARENT_FIELDS_VERSION` from the same module. It is the only thing that
says a chunk was ever visited. The List-ref values cannot say it: a document with no List refs at
all correctly stamps four nulls, and there are many, so "all four are null" stays true of finished
chunks forever.

**Adding a parent field later is five edits, and the fifth is the one that gets forgotten:**

1. the name into `CHUNK_PARENT_FIELDS` (`src/repositories/chunks.js`)
2. a field on `azure/search/indexes/chunks.json` — a widening index PUT
3. a column on the `SELECT` in `azure/search/datasources/demi-chunks-ds.json` — a data-source PUT
4. an entry in `src/vis/catalog/chunks.js`
5. **bump `CHUNK_PARENT_FIELDS_VERSION`** — unless chunks written before the change cannot hold a
   wrong value for the new field, which is only true of a field every ingest path already writes

The backfill then re-stamps every chunk below the current version, because `chunkMatchesParent`
counts an old version as a mismatch however right the values look. Skip the bump and the backfill
skips the whole corpus instead: the old fields already agree, so every document reports "already
correct", the new column stays null on all ~1.1M rows, and the run is green throughout.
`test/azure/search-datasource-columns.test.js` pins steps 1-3 against the two committed JSON files.

**The order across a release.** The PUTs go in before the app that writes the field is deployed,
in both environments. On test the PR gate (`.github/workflows/pr.yaml`, "Search Schema Change")
probes the test indexes and reads `Search-Schema: applied test` from the current PR body.

On prod the deploy's schema probe checks the live index against the tag's definitions and fails
when the field is missing.

`scripts/demi-devbox.sh apply` is the one command for the PUTs. It runs `git pull --ff-only` in the
devbox checkout and writes what that checkout holds, in this order:

1. with `--datasources`, PUT those data sources first, behind their own `[y/N]` prompt
2. dry run, print the plan, second `[y/N]` prompt
3. PUT the index and indexer (`apply-search-definitions.js --live --only chunks`), PUT every data
   source named or reported as DIFFERS (`put-search-datasources.js`), then reset and run their
   indexers (`reset-and-run-indexers.js chunks-indexer`; `put-search-datasources.js` resets
   nothing)

`--datasources demi-chunks-ds` forces the reset; without it `apply` resets only a data source its
dry run reports as DIFFERS. Answering N at the second prompt leaves `demi-chunks-ds` rewritten with
no index PUT and no reset: run `apply` again to finish.

On test, before the merge:

1. put the devbox checkout on the PR branch, tracked so `apply`'s pull follows it:

   ```bash
   scripts/demi-devbox.sh run --env test -- \
     'git remote set-branches --add origin <branch> && git fetch --depth 1 origin <branch> &&
      git checkout -B <branch> --track origin/<branch>'
   ```

   The checkout is a shallow clone that fetches only `main`, so the branch has to be added to its
   fetch list first, or `--track` refuses it.

2. `scripts/demi-devbox.sh apply --env test --only chunks --datasources demi-chunks-ds --no-wait`
3. add `Search-Schema: applied test` to the PR body, rerun the failed "Search Schema Change" job,
   merge (CI deploys staging), then put the devbox back on `main`:

   ```bash
   scripts/demi-devbox.sh run --env test -- \
     'git checkout main && git branch -D <branch> && git remote set-branches origin main &&
      git pull --ff-only'
   ```

4. `scripts/demi-devbox.sh watch --env test --datasources demi-chunks-ds` until the indexer run
   finishes. `watch` gives up after `INDEXER_TIMEOUT_LONG` (80 minutes) with a warning and exit 0;
   run it again until the run finishes.
5. `backfill-chunk-parent-fields.js --live`

On prod, after the release merge and while the devbox's `main` has nothing past the release tag
under `azure/search/`:

1. `scripts/demi-devbox.sh apply --env prod --only chunks --datasources demi-chunks-ds --no-wait`
2. the `azure-deploy-prod.yaml` dispatch with the release tag
3. `watch --env prod`, then the backfill, as on test

Chunks written between the PUT and the deploy come from the old app and miss the field in Cosmos;
the backfill stamps them, because their `parentFieldsVersion` is below the current one. If the app
went out first, the chunks it wrote before the PUT are right in Cosmos and null in the index; the
reset `apply` runs repairs them, because it re-pulls every row. A data-source PUT without that
reset leaves them null, and the ordinary backfill cannot repair them either — it skips a chunk
whose Cosmos copy already matches its document — so run it once with `--force`, which re-patches
regardless and moves `_ts` on every row.

**`src/scripts/backfill-document-list-ids.js` must have run to completion first.** The chunk
backfill copies what the document row holds; a row seeded before that script kept only the List
LABEL, so its four ids are null and the chunk backfill would stamp nulls and report success. Check
that the List-id backfill's summary reads `planned: 0` before starting the chunk one. Between the
two, the API answers a parent-field filter over half-stamped chunks — the response carries
`meta[0].degraded.reasons` including `chunk-parent-fields-unstamped` for exactly that window, so a
UI can say the filter was partially applied rather than present a short answer as a complete one.
The signal clears once no chunk sits below `CHUNK_PARENT_FIELDS_VERSION` — counted on
`parentFieldsVersion`, never on the values. Counting chunks whose List refs are all null
never reaches zero, because a document with no List refs stamps exactly that and stays correct.
The count is taken under the caller's own ACL clause and project scope, so a backfill running
project by project marks the projects it has not reached rather than every page in the corpus; the
index-wide number is used only to skip the question when nothing anywhere is behind.

## Adding an index

A whole new index is four committed files and one app setting, and the order is the same as for a
field: the service is written before the app that reads it. `activities` and `project-notifications`
were added on 2026-09-10 and are the worked example.

1. **`azure/search/indexes/<name>.json`** — the field schema, plus any analyzer the fields name.
   `src/search/eagle-query.js` reads this file at require time to decide which wire filters and
   sorts it can translate, so a field missing here is a dropped key at runtime, not an error.
2. **`azure/search/datasources/demi-<container>-ds.json`** — the Cosmos container and the `SELECT`.
   Project exactly the columns the index declares and nothing else, and end it with
   `c._ts FROM c WHERE c._ts >= @HighWaterMark ORDER BY c._ts`. A column in the index but not in
   the `SELECT` stays `null` forever with no error anywhere.
   `test/azure/search-datasource-columns.test.js` pins the two files against each other; add the
   new pair to it.
3. **`azure/search/indexers/<name>-indexer.json`** — joins the two, `PT5M`, `maxFailedItems: 0`.
4. **The app setting**, in `azure/modules/api-function-flex.bicep` — both the parameter and the
   `appSettings` entry. That array is a whole-collection PUT, so a setting the code reads but the
   template does not declare is deleted by the next infra deploy. A setting whose value differs per
   environment needs the same parameter in `azure/main.bicep`, passed into the module call, or the
   module default is what every deploy writes and no param file can change it.
5. **Register the index** in `src/controllers/search-schema.js` so `/health/search-schema` can probe
   it, and in `src/scripts/apply-search-definitions.js` under `liveNames` so `--live` maps the
   committed name onto the deployed one.

Then deploy in this order, on the devbox under `with-search-admin.sh`:

```
node src/scripts/apply-search-definitions.js --live --only <name>    # PUT the index
node src/scripts/put-search-datasources.js                           # PUT the data source
POST {endpoint}/indexers/<name>-indexer/run?api-version=2024-07-01   # first fill
```

`scripts/demi-devbox.sh apply --env <env> --only <name> --datasources demi-<container>-ds --yes` does the
same three steps in one run. Pass `--datasources`: it PUTs the named data sources before the dry
run, which a new indexer otherwise fails — the dry run refuses while the data source its
definition names is missing.

That run is three or four run-command calls (`az vm run-command invoke` by default, a managed run
command with `DEVBOX_RUN_MODE=managed`): the pre-create, the dry run, the index and data source
writes together, and the indexer reset and wait. The wait itself runs on the devbox
(`src/scripts/reset-and-run-indexers.js`), because each call costs a 20-45 s ARM round trip. Add
`--no-wait` for `chunks-indexer` and follow with `scripts/demi-devbox.sh watch --env <env>
--datasources <name>`; a run stops at 90 minutes in either mode and that indexer run does not.

A brand-new indexer needs no reset — it has no high-water mark to clear — but it does need the
`Content-Length: 0` header. Its run shows in `lastResult` while it runs, then in
`executionHistory`, never in the top-level `status`.

The first run reported 2,433 rows for `activities` and 17 for `project-notifications`. Deploy the
app last.

The rollout order: deploy the app with the setting empty, PUT the index and data source, run the
indexer once, then turn it on by adding the parameter to that environment's param file —

```
param searchIndexActivities = 'activities'
param searchIndexProjectNotifications = 'project-notifications'
```

— and letting `infra.yaml` apply it (a merge to main for test, a manual run on the release tag for
prod). Turning it off is the same edit in reverse.

## Applying definitions through the API

The same apply, run by the Function app instead of the devbox. The app is already in the VNet and
already holds `SEARCH_ENDPOINT`, so the only thing it was missing is the role. No `az vm
run-command` round trips, which is where the devbox run spends most of its hour.

```
ADMIN_API_KEY=... scripts/with-search-admin.sh apply --env test \
  --only projects --datasources demi-projects-ds --live
```

That grants `demi-identity-<env>` Search Service Contributor at the service scope, POSTs
`/admin/search-definitions/apply` through the APIM `/machine` path, polls the job it is given until
it stops moving, and revokes. The revoke runs from a trap, so it also fires on a failed job, on
Ctrl-C, and on the timeout (`APPLY_TIMEOUT`, 3600s by default). If the revoke itself fails the
script exits 3 and prints the assignment id: the grant is still standing until somebody deletes it.
Export `APIM_SUBSCRIPTION_KEY` as well where the gateway enforces a subscription.

`ADMIN_API_KEY` is the variable the script reads, not an instruction to take the break-glass key
out of Key Vault. Mint a registry key for the run — `POST /admin/api-keys` with
`{"roles":["sysadmin"],"allowWrite":true}`, which is the only role this route needs — export the
plaintext it returns once, and revoke the key when the run is done. It can only be minted by a
caller that already holds `sysadmin`, and it puts the run's own identity in the audit record.

If the wait is given up on, or the terminal is lost, the job is still readable on its own:

```
curl -H "X-Api-Key: $ADMIN_API_KEY" \
  https://demi-apim-test.azure-api.net/machine/admin/search-definitions/jobs/<job-id>
```

**The grant is open only for that run.** The identity the public API runs as can create and delete
index definitions while it is held, on every index on the service including the `eagle-*` ones, so
a job that is still running after the revoke will fail on its next write rather than half-finish
under a role nobody is watching. No bicep parameter holds the grant open: `with-search-admin.sh` is
the only route, so the window cannot outlive the run it was opened for.

**What the window costs, and why it is accepted.** Search Service Contributor cannot be scoped to
one index. The smallest grant Azure offers here is the whole search service, so for the length of
the run the identity the internet-facing API runs as can create, rewrite or delete every index on
that service, the `eagle-*` ones included. The trade is a short window against a standing grant,
and short is the only lever there is: keep `APPLY_TIMEOUT` low for anything that is not a `chunks`
rebuild (a `projects` apply finishes in minutes, so 600 is generous), and let a `chunks` run end
`warned` — the rebuild carries on without the role, because it needs the data plane, not the
control plane. A run that is killed leaves the grant behind; the script warns on the next run when
it finds one already standing, and it does not remove it for you.

## Restoring one

Public network access is `Disabled` and local auth is off, so this only works from inside the VNet,
as the managed identity — see "Running anything against the database" in the root `README.md`. The
identity holds
**Search Index Data Contributor**, which covers documents but *not* definitions; writing these back
needs a temporary **Search Service Contributor** grant, revoked afterwards.

**Use `scripts/with-search-admin.sh` rather than granting by hand.** It grants, runs the command you
give it, and revokes from a `trap` — so the revoke also fires on a failure, on Ctrl-C, and on a
run-command call that dies mid-run. Three index changes have each done this by hand, and the failure
that costs something is a grant left standing because the middle step errored. The script's header
explains why the grant stays temporary rather than becoming permanent; the short version is that
`demi-identity-test` is the identity the **public API** runs as.

```bash
scripts/with-search-admin.sh -- \
  az vm run-command invoke -g c4b0a8-test-rg -n demi-devbox-test --command-id RunShellScript \
  --scripts "sudo -u demi /usr/local/bin/demi-run 'cd /opt/eagle-demi && node src/scripts/apply-search-definitions.js --live --only projects'"
```

**`scripts/demi-devbox.sh` assembles that line for you, per environment**, which is worth using for
prod: `with-search-admin.sh` defaults to the test names, so a prod run made without overriding all
four grants Search Service Contributor on a test scope and then 403s against prod.

| | test | prod |
|---|---|---|
| `SUBSCRIPTION` | `7897ceb1-9a86-4639-87d7-7f9ff67142b3` | `be5924ac-1083-4a1b-be92-7b444882cfd9` |
| `RG` | `c4b0a8-test-rg` | `rg-demi-prod` |
| `SERVICE` | `demi-search-test` | `demi-search-prod` |
| `IDENTITY` | `demi-identity-test` | `demi-identity-prod` |
| devbox VM | `demi-devbox-test` | `demi-devbox-prod` |

The groups do not follow one pattern, so confirm rather than guess: `az group list --subscription
<sub> -o table`, or let `demi-devbox.sh` read the group off the search service.

**The grant needs a Graph-scoped `az` login, and an expired one fails quietly.** `az role assignment
create` returns nothing useful, `with-search-admin.sh` prints `grant not readable after 20 tries`,
runs the command anyway, and the devbox answers 403 — which reads like a network or role problem
rather than a login problem. One read settles it before granting (`demi-devbox.sh` does this first):

```bash
az role assignment list --subscription <sub> --scope <search service resource id> --query "[0].id" -o tsv
# AADSTS70043 or similar means the token, not the permission:
az login --tenant <tenant id> --scope "https://graph.microsoft.com//.default"
```

**READ THE LIVE NAMES FIRST — never take them from a filename.** Since the cutover the two agree, so
a `PUT` under the file's own name is correct today. That was NOT true before it, and it stops being
true the moment anyone rolls back: the settings would then say `demi-*` while these files still say
the plain names, and a `PUT` under the filename would create a SECOND, EMPTY index that nothing
queries, leave the broken one in place, and consume partition storage — a worse outage than the one
being fixed.

```bash
# ALWAYS start here. One command, and it settles which branch below applies.
az functionapp config appsettings list -n demi-api-fc-test -g c4b0a8-test-rg \
  --query "[?starts_with(name,'SEARCH_INDEX')].{name:name,value:value}" -o table
```

**If the settings report the plain names** (the state since 2026-08-22), start with the dry run. It
touches nothing and it works in every state, and it marks which indexes are serving:

```bash
node src/scripts/apply-search-definitions.js
```

**`--live` asks whether the change is ADDITIVE, not whether the index is live.** Every committed
name is now a live name, so a blanket refusal made step 1 of "Adding a field" above impossible to
run through the script at all. Adding fields to a live index is supported in place; **a drop, a
retype, a flipped flag, or any index-level change — analyzers, similarity, scoring, suggesters — is
still refused**, because those are rebuilds and doing one to the index the app is querying is an
outage. The run prints `** SERVING TRAFFIC — additive, +N field(s) **` before it writes.

A dry run cannot say which it is: it never reads the live schema. Only `--live` does.

**RESTORING a live index is still by hand**, and that has not changed — a restore replaces a schema
rather than widening one, so the guard is doing its job when it refuses. Note there is no `jq` here,
because the file bodies already carry the right names:

```bash
PUT {endpoint}/indexes/chunks?api-version=2024-07-01           # body indexes/chunks.json
PUT {endpoint}/datasources/demi-chunks-ds?api-version=2024-07-01   # add connectionString first
PUT {endpoint}/indexers/chunks-indexer?api-version=2024-07-01  # body indexers/chunks-indexer.json
```

The data source keeps its `demi-` name — data sources were never renamed, both old and new indexers
share them, and `connectionString` comes back redacted on export.

**If the settings report `demi-*`** — i.e. someone rolled back — the filename is wrong and the body
must be rewritten before it is sent. Three rewrites on the index, not one: the semantic
configuration name must track the index name or every chunk search answers 400, since semantic is on
by default for chunks and 400 is not retried.

```bash
jq '.name = "demi-chunks"
    | .semantic.configurations[].name = "demi-chunks-semantic"' \
      indexes/chunks.json          > /tmp/idx.json
jq '.name = "demi-chunks-indexer"
    | .targetIndexName = "demi-chunks"' indexers/chunks-indexer.json > /tmp/ixr.json

PUT {endpoint}/indexes/demi-chunks?api-version=2024-07-01           # body /tmp/idx.json
PUT {endpoint}/datasources/demi-chunks-ds?api-version=2024-07-01    # add connectionString first
PUT {endpoint}/indexers/demi-chunks-indexer?api-version=2024-07-01  # body /tmp/ixr.json
```

That third `jq` clause is the one worth understanding rather than copying: the app derives the
configuration name from whichever index it is configured with (`semanticConfigurationFor`), so the
definition has to follow the same `<index>-semantic` convention. `test/search/eagle-query.test.js`
guards it for the committed files. The rewrites did NOT go away when the cutover landed — they moved
to the rollback branch, which is the one state where the filename and the live name disagree again.

Order matters: an indexer references both its data source and its target index, and fails to create
if either is missing.

## What the export confirmed

- `content` on `chunks` uses analyzer `en.microsoft`. It **was** `retrievable: false`, which is
  what stopped whole chunks leaving the service; semantic ranking requires its configured fields to
  be retrievable, so on 2026-08-05 it flipped to `true` and that guarantee moved into
  `searchChunks`'s `select` list. Highlighting was never affected either way.
- No data source declares a `dataDeletionDetectionPolicy`. The `_ts` high-water mark cannot see
  deletes — measured, and now visible in the definition itself, which is why the app deletes from
  the index directly rather than waiting for the indexer.

## The semantic configuration

`chunks.json` carries `chunks-semantic`, with `content` as the sole
`prioritizedContentFields` entry — there is no title or keywords field to prioritise. `contentTokens`
is left out: it repeats `content` and is not retrievable. The other two indexes have no semantic
configuration and must not be sent one: naming a configuration that does not exist is a 400.

Adding it was a **no-rebuild** change. `retrievable` and semantic configurations are the two named
exceptions to Azure's drop-and-rebuild rule, so nothing was re-extracted and nothing re-indexed —
the same applies if it ever has to be reverted. A PUT still needs the temporary **Search Service
Contributor** grant, and still carries the complete schema, which is why this file has to stay
accurate.

Measured on the live index rather than assumed: **L2 reads `content` even though the query's
`select` excludes it.** Microsoft's transparency note says the reranker "cannot reach back to the
search index to access other fields… that weren't returned in the query response", which would have
forced `content` into `select` and made the API ship whole chunks. It is loose wording — the
how-it-works page is right that inputs come from the fields named in the semantic *configuration*.
Ten hits came back with ten distinct `@search.rerankerScore` values under the app's real `select`.

## What it contradicted

**`sector`, `region` and `status` are already `facetable: true`** — as is every other field in
`projects` and `documents`. Facets were once thought blocked behind a full reindex, on the grounds
that `facetable` is not a mutable field property. That is true in general, but moot here: the
fields were created facetable. Facets are a query-side change costing nothing but the `facets`
parameter and some UI. The blocker does not exist.
