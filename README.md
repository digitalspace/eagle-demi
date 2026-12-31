# eagle-demi

DEMI (Document Extraction & Machine Intelligence) for EPIC, on Azure.

This repository houses:

1. **demi-api** — the authoritative REST API and geospatial search service for projects, documents,
   chunks and administrative boundaries, running on Azure Functions Flex Consumption
   (`@azure/functions` v4 on Node.js 24).
2. **demi-frontend** — the React search frontend, published to the `$web`
   container of a Storage static website and served through the Front Door profile that lives in
   `eagle-search`.

> **Status: live in staging and prod.** Staging (`c4b0a8-test`, resources `demi-*-test`) redeploys
> on every push to `main`. Prod (`c4b0a8-prod`, resources `demi-*-prod`) deploys from a tag verified
> on staging and serves EPIC's search; dev is an empty sandbox shell, redeployed from Bicep on demand.

This file covers what you need at the keyboard. Architecture, measured facts, Azure environment
detail and the traps live on the [EAO docs site](https://docs.eao.gov.bc.ca)
(IDIR sign-in required). Start at `/demi/operations/known-issues/`.

A path such as `/demi/architecture/`, here or in a code comment, is a page on that site.

---

## Local development

The API runs on your machine without a database. You need these tools:

| Tool | Version | Install |
|------|---------|---------|
| Node.js | 24, from 24.15 | [nodejs.org](https://nodejs.org) or nvm |
| Yarn | 4.12.0, from `packageManager` | `corepack enable` |
| Azure Functions Core Tools | 4 | `npm install -g azure-functions-core-tools@4` |
| Azurite | 3 | `npm install -g azurite` |

1. Install dependencies and copy the settings template. `local.settings.json` is gitignored and never packaged.

   ```bash
   yarn install
   cp local.settings.example.json local.settings.json
   ```

2. Start Azurite in a second terminal. `AzureWebJobsStorage` in the template points at it.

   ```bash
   azurite --silent --location ~/.azurite
   ```

3. Start the API on :7071 with Azure Functions Core Tools (`func start`).

   ```bash
   yarn start
   ```

4. Check that it answers.

   ```bash
   curl -i localhost:7071/api/health      # 200
   curl -i localhost:7071/api/health/db   # 503 {"ok":false,"error":"Database client is not configured."}
   ```

The 503 is expected: the template leaves `COSMOS_ENDPOINT` empty. Without it, data routes return `[]` with status 200, and the log shows `[Cosmos] COSMOS_ENDPOINT is not set; data access is unavailable.`

The template sets the host log level to `Information`. At the `host.json` level of `Warning`, the host drops the app's console output.

Cosmos and AI Search accept only private, keyless access, so no laptop reaches them. To work with real data, use the devbox in [Running anything against the database](#running-anything-against-the-database).

OpenAPI spec: `http://localhost:7071/api-docs` — the raw YAML, not a UI. Not served in prod.

### Running anything against the database

Cosmos sits behind a private endpoint **and is keyless**, so database scripts cannot run from a
laptop. The Flex app has no Kudu or SCM site to run them in either, and with local auth disabled
there is no key to fall back on. Opening the firewall is denied by Azure Policy.

`demi-devbox-test` is where they run: a small VM inside the landing-zone VNet, running as
`demi-identity-test` — the same identity the API runs as, so a script there has exactly the app's
Cosmos, Key Vault and Search access and nothing more. It is deallocated between sessions, and a
schedule shuts it down at 19:00 Pacific.

**Scripts go over the ARM control plane** — no network path from here, no SSH:

```bash
scripts/demi-devbox.sh run --env test -- 'node src/scripts/reconcile-eagle.js'
az vm deallocate -g c4b0a8-test-rg -n demi-devbox-test   # after; compute bills for every hour it runs
```

`run` starts the VM if it is stopped or deallocated, then waits until the VM agent is `Ready` and
no extension or handler is transitioning (up to 20 minutes, `DEVBOX_READY_TIMEOUT`; on timeout it
names what is busy). Failed and `NotReady` extensions are listed and not waited on. It then runs
the command in `/opt/eagle-demi` as `sudo -u demi /usr/local/bin/demi-run '<command>'`, prints
its output and exits with the command's exit code. One argument after `--` is a shell command
line; several are passed as separate arguments. The script needs `az` on your machine, and `jq` unless `DEVBOX_RUNNER` is set.

`demi-run` is the whole interface. It logs the CLI in as the managed identity, exports
`AZURE_CLIENT_ID`, `COSMOS_ENDPOINT`, `COSMOS_NOSQL_DATABASE`, `SEARCH_ENDPOINT` and
`EAGLE_API_BASE`, then runs what you gave it. `sudo -u demi` because run-command runs as root and
both the `az` login and the checkout belong to `demi`.

**It runs the command rather than printing an environment to `eval`, deliberately.** Under
`eval "$(prime-the-env)" && node script.js` the shell cannot see the login fail — command
substitution drops the exit status — so the script runs with nothing set, and the scripts degrade
rather than fail: an unset `COSMOS_ENDPOINT` makes `getContainer` warn and return null, and an unset
`SEARCH_ENDPOINT` makes `deleteFromIndex` return 0 instead of throwing. A purge that way exits 0
having done nothing, which reads exactly like "already clean". `demi-run` is `set -euo pipefail`, so
a failed login fails the run-command visibly.

Four things to know:

1. **By default output is cut at 4 KB and a run stops at 90 minutes.** That is
   `az vm run-command invoke`, which the script uses unless `DEVBOX_RUN_MODE=managed`. It returns
   only the last 4 KB.

   Each command prints `DEMI_START` first, so output that ends without it was cut. The script then
   does one of two things:

   - `drift`, the `apply` dry run and the `--datasources` write fail, because the lost part can hold
     the line that matters. Run them again with `DEVBOX_RUN_MODE=managed`.
   - Every other command prints a warning. Its exit code stays its own.

   In managed mode the VM writes stdout and stderr to append blobs, so there is no output cap. The
   container is `devbox-run-output` on the `demifc*` account (`DEVBOX_OUTPUT_ACCOUNT` to override).
   The script timeout is `DEVBOX_RUN_TIMEOUT`: by default 4 hours for `run`, and 90 minutes under a
   search role grant.

   **Managed mode needs Storage Blob Data Contributor on that container**, plus the delegator role
   below. The VM writes through a user-delegation SAS minted from your `az` login, which carries only
   your own blob roles. With Reader the run fails with `403 AuthorizationPermissionMismatch`.

   After every managed run the script asks Azure to delete the run-command resource, because a VM
   holds at most 25. It also deletes the blobs it finds. Both happen after a run that timed out, was
   interrupted or failed at create too.

   A timed-out or interrupted script may still be running and can write the blobs again until its SAS
   expires. The script prints that expiry. If the output download itself fails, the blobs are kept
   and the script prints their path.

   In deployed environments the container comes from `azure/modules/api-function-flex.bicep`; the
   script still creates it if it is missing. The roles are granted by hand to each person who runs
   managed mode:

   - Storage Blob Data Contributor, scoped to the container, to write and read the run's blobs.
   - Storage Blob Delegator, scoped to the storage account, to get the user delegation key that
     signs the SAS. Azure checks that key at account scope or above, so the container role does not
     cover it. Not needed for someone who already has Owner or Contributor over the account.

   Grant each with `az role assignment create --assignee <object-id> --role "<role>" --scope <scope>`.
   The account scope is its full resource ID, from `az storage account show -n <account> --query id
   -o tsv`; the container scope is that ID plus `/blobServices/default/containers/devbox-run-output`.
   Neither grant is in Bicep: no param file holds a person's object id, and the Data Contributor
   grants that exist today were made by hand, so a template grant for the same person would fail
   with `RoleAssignmentExists`.

2. **`/opt/eagle-demi` is a shallow clone made at first boot**, not a deploy. `git pull && yarn
   install` in the same run-command before anything that depends on a recent change.
3. **The VM is a `Standard_B2s` — 4 GiB of RAM.** A big export needs `node
   --max-old-space-size=...`; Node's default heap gets the process OOM-killed with no error, it
   simply vanishes.
4. **A run still going at 19:00 Pacific dies with the auto-shutdown.** Disable the schedule for the
   day, or start the run earlier.

**Interactive work is Bastion**: `bastion-test` is the Developer SKU, which is the portal's browser
shell and only that — no native client, no tunnel, no `scp` (those need Standard). Portal → the VM →
Connect → Bastion, then `demi-run bash` in the shell it gives you.

Search *admin* operations run on the VM too — the search service is private-endpoint only, so a
laptop cannot reach its data plane either. What is unchanged is the grant:
`scripts/with-search-admin.sh` gives the identity Search Service Contributor for the length of one
command and revokes it afterwards, and it wraps the same `demi-run` call as anything else.

**After any deploy that touches `azure/search/` or search code, run the drift check.** It reads the
live index schema and reports any committed field the live index does not have — the class of bug
that reached prod once already, undetected. Read-only, exit 1 on drift:

```bash
scripts/demi-devbox.sh drift --env test      # or --env prod
# what it runs, if you would rather do it by hand:
scripts/with-search-admin.sh -- \
  az vm run-command invoke -g c4b0a8-test-rg -n demi-devbox-test --command-id RunShellScript \
  --scripts "sudo -u demi /usr/local/bin/demi-run 'cd /opt/eagle-demi && node src/scripts/apply-search-definitions.js --check'"
```

`scripts/demi-devbox.sh apply --env <env> [--only documents]` is the repair: it dry-runs, prints
what it would write, asks, and then does the three writes in the order that keeps the site up —
index, data source, indexer reset and run. It reads the resource group, the tenant and the indexer
identity off the resources themselves, so a prod run cannot inherit the test defaults. Outage
symptoms and the rest of the response: `/demi/runbooks/search-outage/`.

Each phase is one run command, and every one is a 20-45 s round trip through ARM.
That is why a drift check is a single call and an apply is three or four, whatever `--only` names:
the per-index steps loop inside one payload, and the wait for the indexer runs on the devbox
(`src/scripts/reset-and-run-indexers.js`) rather than as a call per poll.

`chunks-indexer` takes hours, the wait gives up after 80 minutes and a run stops at 90, so reset it with
`--no-wait`: the script posts the reset and the run, releases the role grant, and prints the
`watch` command to pick the wait back up later.

```bash
scripts/demi-devbox.sh apply --env prod --only chunks --datasources demi-chunks-ds --no-wait
scripts/demi-devbox.sh watch --env prod --datasources demi-chunks-ds
```

### Applying definitions through the API

`POST /api/admin/search-definitions/apply` runs the same apply inside the Function app, which is
the primary path. Nothing goes through ARM, so a run costs what the search service costs and
nothing more. `sysadmin` only, and the work runs on a queue: the answer is 202 with a job id and
`GET /api/admin/search-definitions/jobs/{id}` is the poll.

```bash
curl -sS -X POST "$DEMI_API/admin/search-definitions/apply" \
  -H "X-Api-Key: $DEMI_KEY" -H 'content-type: application/json' \
  -d '{"only":["projects"],"datasources":["demi-projects-ds"],"live":true}'
```

`check: true` reports drift and writes nothing; neither flag is a dry run; `live: true` PUTs and
then resets and runs the indexers it touched. The wait stops at 25 minutes — short of the host's
30-minute function timeout — and a job whose indexer is still running finishes `warned` with the
indexer named, which for `chunks` is the normal outcome. The rebuild carries on either way.

The identity still needs Search Service Contributor at the service scope for the duration of the
run; `scripts/with-search-admin.sh` is what grants and revokes it. `SEARCH_DEFINITIONS_QUEUE`,
`DS_SUB`, `DS_RG` and `DS_IDENTITY_ID` come from `azure/main.bicep` — no queue name and the route
answers 503, and the devbox recipe above is the way through.

`scripts/with-search-admin.sh apply --env <env>` does the grant, the POST, the poll and the revoke
in one command:

```bash
ADMIN_API_KEY=... scripts/with-search-admin.sh apply --env test --only projects \
  --datasources demi-projects-ds --live
```

`ADMIN_API_KEY` is the env var name, not the break-glass key. Mint one for the run instead — a
registry key whose only role is `sysadmin`, which is all this route needs:

```bash
curl -sS -X POST "$DEMI_API/admin/api-keys" -H "X-Api-Key: $DEMI_KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"search-definitions <who> <date>","roles":["sysadmin"],"allowWrite":true}'
```

The plaintext comes back once and nowhere else. Export it as `ADMIN_API_KEY`, run the apply, then
`DELETE /admin/api-keys/<keyId>`. A key per run is one that can be revoked the moment the run is
over and that names who ran it in the audit record; the break-glass key out of Key Vault is
neither, and every copy of it taken for a routine apply is another place it can leak from. Only a
caller that already holds `sysadmin` can mint one.

It calls `https://demi-apim-<env>.azure-api.net/machine/admin/search-definitions/apply`. The
`/machine` product takes the route without the `/api` prefix, because the APIM backend already
carries it. `queued` and `running` are polled through; `succeeded` and `warned` exit 0, `failed`
and anything else exit 1, and a revoke that fails exits 3 — the grant is still standing and the
message says how to delete it. A `warned` run prints the per-indexer results and the warning — for
`chunks` that is the usual end, and the rebuild carries on after the role is revoked.

A run is refused with 409 while another is `queued` or `running`, and `live` needs an explicit
`--only`: an empty one means every definition, which resets every indexer including `chunks`.

```bash
npm run db:seed-nosql            # dry run by default; --live to write
npm run db:seed-nosql -- --only projects --live   # projects only
npm run db:seed-nosql -- --reconcile   # also delete rows the fetch did not produce
npm run db:seed-nosql -- --reconcile --keep-ids FILE   # spare the rows FILE lists, one id per line
npm run db:seed-nosql -- --summary FILE   # write a compact JSON verdict for a wrapper to gate on
npm run db:seed-public-reads     # lists, notifications, updates, comment periods, comments
npm run db:purge-extraction      # dry run by default; --live to write
npm run db:purge-index-only-chunks   # dry run by default; --live --max-delete N to delete
```

`db:purge-index-only-chunks` deletes `chunks` index rows whose chunk id has no Cosmos row. It reads
a document's Cosmos ids right before that document's delete, and keeps every row of a document with
no Cosmos chunk unless `--remove-no-live` lists it. It never writes to Cosmos, and a dry run deletes
nothing.

The run also reports documents marked extracted, not deleted, with no extraction error and no Cosmos
chunk. With a chunk count above 0 or any index row, the document counts in `extractedNoChunks` and
gets one `extracted-no-chunks` audit line, so you can re-extract it. With neither, a sysadmin
`?force=true` ingest recorded it as having no text, and it counts in `textless` only, as a listed
document with chunk count 0 does once its rows are removed.

| Flag | Effect |
|---|---|
| `--live --max-delete N` | Deletes, and stops before the delete that would pass `N` rows. Refuses with no `SEARCH_ENDPOINT` or `COSMOS_ENDPOINT`. |
| `--project ID` | Walks one partition. |
| `--state FILE` | Saves each walked partition; the same file resumes the walk. Use one file per mode. |
| `--max-minutes M` | Stops at a partition boundary with exit 1. |
| `--remove-no-live FILE` | One document id per line, the `--keep-ids` format. Walks only those documents, and deletes their index-only rows even with no Cosmos chunk. Refuses an empty list and `--state`. A finished walk logs listed ids that match no document and returns them in `unmatchedRemoveIds`. It exits 1 when no listed id matches. |
| `--audit FILE` | NDJSON, one `{documentId, chunkId, key, projectId, pageNumber, action}` line per row. `action` is `would-delete`, `deleted`, `failed`, `kept-no-live` or `cosmos-only`. An `extracted-no-chunks` line is `{documentId, projectId, contentPageCount, indexRows, action}`. Default `/home/demi/chunks-index-only-<date>/<mode>-<time>.ndjson`. |

A re-seed **carries extraction state forward**. A Cosmos upsert replaces the item, so the seeder
reads `contentExtracted`, `contentExtractedAt`, `contentPageCount` and `contentExtractionError` out
of each partition before writing it and puts them back on any document it already holds; new ids
start unextracted. The run reports `preserved`.

A re-seed skips a document DEMI owns: one staff took over from Eagle, or one DEMI created and sent
there. It matches the Eagle id against the `id` and `eagleId` of every DEMI-owned row, under any
project. It also leaves every sealed document as stored, whoever owns it.

The run reports the skipped documents as `demiOwned`, and sealed ones Eagle owns as `sealedKept`. Each
document in `built` must end as `written`, `demiOwned` or `sealedKept`, or the run fails with a count
mismatch.

A document created in DEMI and published while a live re-seed runs can still get a second row, so do
not publish new uploads during one.

The projects stage **resolves the Eagle slot into the same shape the push sends**. eagle-api pushes
`proponentId`, `proponentName`, `pins` as `[{_id, name, province}]`, `applicableRegulation` and
`featuredDocuments` on every project write, but nothing re-pushes rows that were seeded before that
existed — 396 rows in demi-test held `proponentId: null`. `/api/public/search?dataset=Project`
returns `proponent` populated and `pins` as bare ObjectIds instead, so the seed fetches the
Organization list once and `src/merge/project.js` normalises both, on the seed path and the push
path alike. Re-running the projects stage against an existing database is the way to fill those
fields; it keeps `vis`, the short-link fields (`shortCode`, `shortCodeSource`,
`legacyShortCodes`), the Track source block, and the two fields the search does not carry at all
(`applicableRegulation`, `featuredDocuments`).

`--reconcile` (off by default) is the other half: rows that exist in Cosmos but not in the fetch.
A surplus document is deleted through the helper `DELETE /documents/:id?purge=true` uses, so its chunks and
search-index entries go with it. A surplus project is never removed, since one missing from the
public feed may only be unpublished.

The seed flags a surplus project the way `DELETE /projects/:id` does (`isDeleted`, `read` capped at
staff, the visibility cascade), and its Eagle copy too (`sources.eagle.isDeleted`). The documents of
every deleted project the feed lacks stay, capped by that cascade, Track-sourced projects included.
When the feed lists the project again, the next seed or Eagle push restores it and runs the cascade
again.

A deleted project whose cascade failed keeps `cascadePendingAt`, and each `--live --reconcile` run
retries that cascade; a dry run counts those rows as `cascadesOwed`. A staff `DELETE /projects/:id`
on a retired project clears the Eagle-side flag, so the project stays deleted. Each row emits the
same `document.delete` / `project.delete` audit event those routes do.

A project deleted by another writer since the enumeration is skipped and counted as `skipped`,
not under `wouldDelete` or `deleted`. A dry run
reports `wouldDelete` per container and deletes nothing. Deletion is a single phase after every
fetch has finished, so a refusal stops it **before any delete**, in both containers at once.

It refuses, with exit 1 and nothing removed, when any of these makes the untouched remainder look
like surplus:

- `--only` dropped a stage, or `--limit-documents` was given.
- The Project, ProjectNotification or Document fetch was not verified complete against eagle-api's
  `searchResultsTotal`.
- A document that resolved to neither a project nor a ProjectNotification is already in Cosmos. A
  drop absent from Cosmos is reported as `droppedUnresolvable` and does not refuse.
- Either container enumerated fewer rows than a `COUNT` of the same predicate reports, since a
  truncated read looks the same as a container that shrank.
- There is no `COSMOS_ENDPOINT` to enumerate the containers with.

A live run also refuses when `SEARCH_ENDPOINT` is unset, because the deletes would land in Cosmos
and silently no-op against the index, leaving the purged rows searchable. A dry run reports that as
`search: unconfigured — live would refuse` instead.

Every surplus id goes to an NDJSON file — one `{label, id, partitionKey, deleted}` row per surplus
row, both containers, dry run and live — and the run prints the path. It defaults to
`/home/reconcile-<timestamp>.ndjson`, or the working directory where `/home` does not exist;
`RECONCILE_LOG` overrides it. The console line stays capped at the first 20 ids.

There is also a ceiling on how much one reconcile may delete, because a fetch verified only against
itself is not enough — an eagle-api answering `searchResults: [], searchResultsTotal: 0` is
internally consistent and would make the entire corpus surplus. Each container refuses when its
surplus exceeds `max(50, 2% of the rows in it)`; the refusal names the ceiling and the surplus, and
stops **both** containers before any delete, in a dry run too. `--max-surplus <n>` raises the
ceiling to `n` for the run — the operator asserting the loss really is that big. It requires
`--reconcile` and a positive integer.

### Reconcile

```bash
node src/scripts/reconcile-eagle.js            # --json for the full id sets
node src/scripts/reconcile-eagle.js --comments # and sweep the comments container
node src/scripts/reconcile-eagle.js --store    # and save the class report for GET /api/admin/reconcile
```

The drift check for the Eagle push, without a re-seed: DEMI rows gone from Eagle's public search
(a hard delete carries no tombstone) and Eagle ids the push never landed. **It reports and changes
nothing.** A document whose own project is unpublished or gone reports as `unresolvedParent`, not
`eagleOnly` drift, since seed-nosql drops it the same way.

`unpublishedOrDeleted` is not a delete list. For a deleted row and for one that only lost `public`
from its `read[]`, eagle-api answers `200 []` on `/api/public/{document,project}/{id}` alike, so
purging on that set would destroy unpublished rows. A purge needs a probe that separates them: a
tombstone, or a credential that reads unpublished rows.

A project deleted in DEMI that Eagle still publishes reports as `demiDeleted`, and its `eagle-<id>`
twin is not ACL drift. A project the seed retired that Eagle lists again reports as `staleRetired`
and counts toward `drift=`: the next seed or push restores it.

A deleted Eagle-sourced project gone from Eagle reports under `projects.retired`, even with
`cascadePendingAt` set. Its documents report under `documents.retired` unless that cascade is still
owed, and then they stay drift. Neither `retired` list counts toward `drift=`, and a deleted Track
row gone from Eagle reports under `trackOnly` instead.

For an id both sides hold, `aclMismatch` lists rows whose DEMI `read[]` lets in different callers
than the `read[]` the mirror would write from Eagle's, or whose `isPublished` no longer matches
its own `read[]`. A document, comment period or comment is first narrowed to its DEMI parent's
ACL, the same way the mirrors do, so a row under a private project is not reported. The two ACLs
are compared by access level, not by exact spelling: the early seed stored Eagle role names such
as `['public','sysadmin','staff']`, and the mirror now writes ladder tokens such as
`['staff','idir','public']` for the same level. Two reads at level 4 always match. At levels 2
and 3 they match when they hold the same names once privileged ones (`sysadmin`, `demi-admin`,
the `demi-service-*` roles) are set aside, since those callers read every row anyway. At level 1
the sets must be equal, because `['team']`, `['sysadmin']` and `[]` are all level 1 but let in
different callers. These count toward `drift=`. A row whose Eagle `read` is empty or missing is
not compared, including a legacy Update with a missing `read` that takes its parent's read
(`/demi/data/eagle-mirror/` "Updates: publish gate and announce"). This script does not rewrite
them, and nothing writes back to Eagle. Do not repair them with a full document re-push: it replaces whole rows and undoes
DEMI-side changes.

A document DEMI took over counts as the copy of its Eagle id, so Eagle's record is not `eagleOnly`.
The row stays out of `aclMismatch`, because DEMI sets its read.

Two lists cover rows DEMI owns and has sent to Eagle. They appear in the report body and in `--json`,
and do not count toward `drift=`. They cover every kind above except projects.

| List | DEMI row | Eagle copy |
|---|---|---|
| `copyNotPublic` | public | deleted or unpublished; Eagle's public search cannot tell which |
| `copyStillPublic` | not public, or deleted | still in Eagle's public search |

A row with a change sync-out has not sent is in neither list. A scheduled Update counts as public
from its publish date. A row closed only by its project or period can be in `copyStillPublic`,
because sync-out sends the row's own level.

One line is what a log alert matches:

```
[reconcile] projects: unpublishedOrDeleted=0 eagleOnly=0 aclMismatch=0 documents: unpublishedOrDeleted=0 eagleOnly=0 unresolvedParent=0 aclMismatch=0 commentPeriods: unpublishedOrDeleted=0 eagleOnly=0 aclMismatch=0 lists: unpublishedOrDeleted=0 eagleOnly=0 aclMismatch=0 notifications: unpublishedOrDeleted=0 eagleOnly=0 aclMismatch=0 updates: unpublishedOrDeleted=0 eagleOnly=0 aclMismatch=0 comments: skipped engageOrphans: skipped parentFieldsPending=0 drift=0
```

It covers the containers the Eagle push and the backfill write. Comments are behind `--comments`
because the sweep costs one eagle-api request per comment period, which is too much for the nightly
timer; a container the run did not sweep says `skipped` rather than reporting zero drift. The
backfill itself is `/demi/runbooks/public-read-backfill/`.

Set `RECONCILE_SCHEDULE` to an NCRONTAB expression (six fields, seconds first) and the API app
registers a Functions timer that runs the same check nightly and logs that line. **Prod only**
(`0 0 10 * * *`): the test corpus was seeded from prod Eagle while test's `EAGLE_API_BASE` is
eagle-test, so a nightly diff there would report the gap between two unrelated corpora — run it by
hand in test with `EAGLE_API_BASE` overridden instead. Unset, no timer is registered at all. The
alert `demi-reconcile-drift-prod` reads the line out of `AppTraces` hourly and mails the DEMI action
group whenever `drift=` is over 0; a night the job never runs writes no line and raises nothing.

A second line, `[reconcile] classes ...`, counts each drifted id under the class that most likely
explains it, using `classify` from `src/scripts/parity-map.js`. For example, a missing child whose
parent DEMI holds is `push-missed-parent-in-demi`, and one whose parent ref is empty or names a row
in neither Eagle, DEMI nor Track is `orphan-parent-missing-in-eagle`. The alert does not read this
line. With `--store`, which the timer passes, the run also saves the counts and up to 200 ids per
class as one row in the `config` container, read back with `GET /api/admin/reconcile`. A failed
save is logged and the run still finishes. Nothing is fixed automatically.

Comment periods ENGAGE owns (`sourceSystem: 'engage'`) are left out of this diff and out of
`--drop-orphans`; the report counts them as `engageOwned`. `reconcile-engage.js` checks them:

```bash
node src/scripts/reconcile-engage.js           # report only
node src/scripts/reconcile-engage.js --repair  # and re-queue drifted rows through sync-out
node src/scripts/reconcile-engage.js --store   # and save the report (cache id reconcile-engage-report)
node src/scripts/reconcile-engage.js --limit 20
```

It compares each ENGAGE row with its Eagle copy (dates to the minute, `isPublished`, `metURL`) and
reports rows never sent to Eagle, rows Eagle no longer holds, drift, Eagle projects with two
periods on one engagement URL, and rows sync-out marked `conflict` (their URL matched an Eagle period
DEMI already mirrors as an Eagle-owned row), and rows sync-out will not create in Eagle because they
have no `metURL` (`skipped`). `--repair` sends the first three through the sync-out
queue again, so DEMI's copy wins; the script never writes to Eagle itself. With `ENGAGE_API_BASE` set
it also lists published ENGAGE engagements under a project that have no DEMI row. That part only
reports.

Set `RECONCILE_ENGAGE_SCHEDULE` (NCRONTAB, like `RECONCILE_SCHEDULE`) and the API app registers the
timer `reconcileEngage`, which runs with `--store` and never with `--repair`. `GET
/api/admin/reconcile-engage` reads the stored report back. Unset, no timer is registered.

### Sync-out to Eagle

ENGAGE pushes its engagements to `PUT /api/engage/engagements/:engagementId`, and DEMI writes
those comment periods on to Eagle through a storage queue (`src/sync-out`). All keys are declared
in `src/config.js` (`syncOut`, `engageApiBase`):

| Setting | Meaning |
|---|---|
| `SYNC_OUT_QUEUE` | Queue name. Unset: no worker or `documentResend` timer is registered and enqueue fails, logged per push. |
| `SYNC_OUT_EAGLE_ENABLED` | `true` to send to Eagle. Anything else queues nothing. |
| `EAGLE_PROTECTED_API_BASE` | eagle-api's protected `/api` base. Not `EAGLE_API_BASE`, which is the public base the seed reads. |
| `EAGLE_KC_CLIENT_ID`, `EAGLE_KC_CLIENT_SECRET` | Client-credentials login to eagle-api, at the realm `KEYCLOAK_URL` and `KEYCLOAK_REALM` name. The secret comes from Key Vault. |
| `EAGLE_ENGAGE_MILESTONE` | Milestone id sent on every Eagle write. eagle-api stores a bad id when it is missing. |
| `ENGAGE_API_BASE` | ENGAGE's API, read by both reconcile scripts. Unset skips their ENGAGE side. Bicep param `engageApiBase`. |
| `RECONCILE_ENGAGE_SCHEDULE` | Timer schedule above. |
| `DEMI_ENGAGE_PRINCIPALS` | Who may call the ingest. Default `apim:engage`; see "Authentication & authorization". Bicep param `engagePrincipals`. |
| `DEMI_TRACK_PRINCIPALS` | Who may call `PUT` and `DELETE /track/projects/:id`. Default `apim:track`. Bicep param `trackPrincipals`. |

A message gets host.json's `maxDequeueCount` sends. Earlier failures re-queue with a doubling delay;
the last one records `failed` on the row, moves the message to `<SYNC_OUT_QUEUE>-poison` and logs
`[sync-out] job failed` once.

| Timer | Setting | Schedule | Does |
|---|---|---|---|
| `documentResend` | `SYNC_OUT_QUEUE` | `0 */15 * * * *` | Queues documents Eagle is still owed, at most 100 a run, leaving alone rows changed or tried in the last 15 minutes. A row it queued is queued again after 4 hours, or once it changes; to send sooner, run `src/scripts/sync-out-pending.js --kind document --repair` |

### Parity with eagle-api

```bash
node src/scripts/parity-eagle.js --eagle https://<eagle host>/api --demi https://<demi host>/api \
  --identity staff --token-env PARITY_TOKEN --id project=<eagleId> --id period=<eagleId> \
  --known-ids known.json --report parity.json
```

Checks that a consumer of eagle-api would see the same rows and fields from DEMI's native reads.
Each read in `src/scripts/parity-map.js` is sent to eagle-api and to the DEMI kind route that
replaces it (`/projects`, `/documents`, `/comment-periods`, `/comments`, `/organizations`, `/lists`,
`/users`, `/groups`, `/inspections`, `/updates`, `/notifications` and their by-id reads; never
`/search?dataset=`), with the same identity (`anonymous`, the default, or `staff`/`sysadmin` with a
bearer token; a token is never taken on the command line). `--token-env <VAR>` reads one fixed token
from that variable. `--token-cmd '<shell command>'` runs the command and takes its trimmed stdout as
the token; the run mints again before any request once the token's `exp` (read from the JWT payload,
not verified) is 60 s or less away, and at the start of each read when the token has no `exp`.
Keycloak test tokens live 300 s, so any run longer than that needs `--token-cmd`. Neither the token
nor the command's output is ever printed. Rows pair on Eagle `_id` against DEMI `eagleId` or `id`. `--id` takes `project`, `period`,
`document`, `comment`, `organization`, `inspection`, `element` and `group`; `--help` lists them.

A native row has DEMI's field names, redacted for the caller. Each Eagle field is read on the DEMI
row through `NATIVE_FIELDS` in `parity-map.js`, which exists only in the script; the API never maps
to Eagle names. Project `type`, `status`, `shortName`, `location` and `activeStatus` are
`projectType`, `projectState`, `abbreviation`, `address` and `isActive` (`TRACK_PRECEDENCE`), and
document `type` is `typeId`. Every other compared field has the same name. The one Eagle field with
no native field, project `directoryStructure`, is the known class `L3-staff-field-not-promoted`.

Native lists page by `page` (from 1) and `pageSize`, and send `count=true` so the total comes back
in `x-total-count`; eagle-api pages by `pageNum` and `pageSize`. Only the inspection lists still
page by `x-continuation-token`, with no total. A filter on a parent
takes the DEMI id: the run reads `/projects/<--id project>` and `/comment-periods/<--id period>` once
and sends their `id` as `project` and `period`, and a parent the identity cannot read in DEMI fails
the read. Anonymous native reads stop at 2000 rows, DEMI's anonymous page depth; a list cut there
reports as truncated.

eagle-api's unpaged list routes (`/document`, `/public/document`, `/organization`,
`/public/organization`, `/commentperiod`, `/public/commentperiod` and the like) stop at its
`MAX_LIMIT` of 1000 rows and say nothing. A read whose unpaged side answers exactly 1000 rows
reports as truncated. Each truncated read has a `truncatedReason` in the report and on its line:
which side, and whether paging stopped (`--max-pages`, the anonymous page depth) or the 1000-row
limit cut it.

`featured-public` and `featured` read native `/documents` with `isFeatured=true` and
`sort=-datePosted`, the query eagle-public's featured list sends, and compare every featured row.

The two CSV reads, `comment-export` and `report-bcgw`, compare the header row, then rows paired on
one column (`Comment_No`, `Project GUID`). The comment export compares every column both files
have, skipping `Export_Date`. The BCGW report compares the header and the set of GUIDs, never cell
values, because DEMI prints its merged values.

Three reads pair rows of another shape:

- `group-members`: Eagle's member User rows against DEMI's `/groups/:id/members` page, on id.
- `commentperiod-summary`: Eagle's `{ Pending, Deferred, Published, Rejected }` counts against
  `eaoStatus` of DEMI's `/comment-periods/:id/summary`, one row per status.
- `inspection-item`: the item ids on Eagle's element row against DEMI's items of that element.
  Each item carries its element's `read[]`. The read never calls Eagle's item route, which
  streams the file and records a download.

eagle-api's project, document, comment period, organization, comment and project notification
routes return only `_id` and `read` unless `fields` names the rest, so each of those reads sends
`fields=a|b|c`: the fields it compares for the identity, plus `project` on comment periods and
documents. The
organization and comment period routes answer only the fields on their controller's
`ALLOWED_FIELDS`, so those reads compare nothing else (no address fields or staff dates, no `commentIdCount`);
Eagle's `dataset=Organization` and `dataset=CommentPeriod` search reads still compare them. Pins,
comments and the staff project list come back as `[{ total_items, results }]`; each page is
unwrapped to its `results`. `recent-activity-top` compares Eagle's top four with
`/updates?sort=-publishDate&pageSize=4`; Eagle puts pinned updates first, so a pinned update older
than the newest four shows as a difference.

It only sends GET, at most two requests a second per API, and retries once on 429 or 5xx. It never
calls Eagle's public download route, which counts hits. Keyword searches still send Eagle analytics
events, and Eagle records a `Get` action for each `group-members` read.

One line per read:

```
[parity] search-Project identity=staff match=410 missingInDemi=3 extraInDemi=12 fieldDiff=0 unexplained=0 known=L2-never-mirrored:3,demi-only:12
```

Every difference is matched against `KNOWN_DIFFERENCES` in `parity-map.js`; what no class explains
counts as `unexplained`. Classes that match by id read their ids from `--known-ids`, a JSON object
of class name to id list; the flag may repeat, and lists of one class merge. Those classes are rows
never mirrored, DEMI takedowns and Eagle hard deletes, plus two that only explain a row extra in
DEMI and one that only explains a row missing from it:

- `seeded-from-prod`: a row from the 2026-08-25 prod seed that Eagle test does not hold. This is a
  hand-built list; no run emits it. For documents, take the project's DEMI rows that have no
  `eaglePushedAt` and that Eagle's sysadmin `GET /document/:id` answers with `[]`.
- `ladder-above-public` (staff runs only): an Eagle row whose `read[]` has `public` but not
  `staff`, or a comment period or document under such a project. Eagle's staff `/document` (and the
  other staff REST routes) match `read[]` tokens to the caller's roles literally, and staff has no
  `public` role, so they hide these rows. Eagle's own search adds `public` to an authenticated
  caller's roles and shows them. DEMI ranks staff above public by design, so DEMI staff sees them,
  like Eagle search.
- `capped-under-parent` (staff runs only): a comment period, document, group, inspection or recent
  activity whose own `read[]` admits staff while its project's has no `staff`, `idir` or `public`
  token. DEMI caps a child's read under its parent's (`capRead`), so DEMI staff cannot see it, while
  Eagle's group, inspection and recent activity search checks only the row's own `read[]`. Comments,
  inspection elements and items, and updates are not covered, since the run cannot look up their project.

`--emit-ids <file>` writes ids only, never values: `extraInDemi`, each read's extra DEMI ids, and on
a sysadmin run `ladder-above-public` and `capped-under-parent`, the Eagle ids those rules cover. A
child is placed against its project's `read[]`. When the run did not read a child's project itself
(for example under `--only Group`), it reads Eagle's `/search?dataset=Project` once at the end to
get it. A sysadmin emit run reads `document-list` through Eagle's paged
`/search?dataset=Document&project=<id>` instead of `/document`, which stops at 1000 rows; the
report marks such a read with `eagleRead: "/search"`. Sysadmin search hides nothing, so the swap
changes no row set. The file is a valid `--known-ids` file (`extraInDemi` is skipped), so a sysadmin
run's file feeds the staff run.

Staff parity on TEST, one kind at a time, with tokens minted by the run. `--token-cmd` takes any
shell command that prints a fresh Keycloak bearer token for the identity to stdout (for example a
`curl` to the realm's token endpoint with the `eagle-admin-console` client and a password grant):

```bash
EAGLE=https://eagle-test.apps.silver.devops.gov.bc.ca/api
DEMI=https://demi-apim-test.azure-api.net/api
P=588511a0aaecd9001b82316d   # Eagle project id for the document reads
ADMIN_CMD='mint-token sysadmin'
STAFF_CMD='mint-token staff'
run() { node src/scripts/parity-eagle.js --eagle "$EAGLE" --demi "$DEMI" "$@"; }

# 1. Sysadmin, one ids file per kind.
run --identity sysadmin --token-cmd "$ADMIN_CMD" --only Group --emit-ids ids-group.json
run --identity sysadmin --token-cmd "$ADMIN_CMD" --only Document --id project=$P --max-pages 30 \
  --emit-ids ids-document.json
run --identity sysadmin --token-cmd "$ADMIN_CMD" --only RecentActivity --emit-ids ids-recentactivity.json

# 2. Staff, per kind, with every ids file plus the hand-built seeded-from-prod list.
KNOWN="--known-ids ids-group.json --known-ids ids-document.json --known-ids ids-recentactivity.json \
  --known-ids seeded-from-prod.json"
run --identity staff --token-cmd "$STAFF_CMD" --only Group $KNOWN --report staff-group.json
run --identity staff --token-cmd "$STAFF_CMD" --only Document --id project=$P --max-pages 30 $KNOWN \
  --report staff-document.json
run --identity staff --token-cmd "$STAFF_CMD" --only RecentActivity $KNOWN --report staff-recentactivity.json
```

`--max-pages 30` on the document runs keeps the global `search-Document` read short (it reports as
truncated and compares fields only) while the project's document list, about 2100 rows, is read
whole. Leave `--max-pages` off the other runs: a cut parent list turns the orphan check off.

The run exits 1
when any read has `unexplained` over 0 or fails, 0 otherwise. Reads with no DEMI target yet print
`skipped (pending)`; reads never ported (`topic-vc`, `search-CACUser`) print `skipped: dropped: ...`;
reads that need an id print `skipped: needs --id ...`. `--only <read>` runs
one read, and `--only <dataset>` (`Project`, `CommentPeriod`, ...) every read of that kind, so its
exit code is the parity of one kind; `--max-pages <n>` caps paging, and a capped read compares fields only, since missing and
extra rows cannot be told from a partial slice. The `--report` file lists ids and field names of
unexplained differences, never values. It keeps 20 such samples per read; `--max-samples <n>`
changes that, and `--max-samples 0` keeps all. Each read records `sampleCap` (0 for all) and
`samplesTruncated`, true when it had more unexplained differences than samples.

Values are compared after trimming strings; an empty string, an empty list and an absent field all count as null.
Comment period `isVetted` counts the strings `'true'` and `'false'` as booleans, and `commentIdCount`
counts null as 0. Comment period `userCan` is not compared: Eagle computes it for each caller.
These classes explain differences that come from how DEMI builds its rows:

- `track-mastered`: a project field DEMI takes from Track (`TRACK_PRECEDENCE` in
  `src/ownership/project.js`: name, type, location, description and the rest) differs, DEMI's value is
  not empty, and the DEMI row has a `trackProjectId`. In the BCGW file it covers `Project name`,
  `Proponent`, `Type`, `Description`, `Latitude` and `Longitude`; in the comment export, `Project`
  (Eagle writes the raw project name, blank on legislation-keyed projects).
- `schema-default-false`: project `substantially` or `hasMetCommentPeriods`, or comment period
  `isVetted`, is `false` on one side and absent or empty on the other.
- `list-id-other-env`: a `List` row is missing or extra, and the other side has an unpaired row
  with the same name, type and legislation under another id.
- `parent-not-public`: an anonymous comment period is missing in DEMI and its project is not in
  Eagle's public project list. The list is read once per run; a `--max-pages` cut turns the class
  off.
- `display-name-from-file-name`: a document's Eagle `displayName` is empty and DEMI's equals the
  Eagle `documentFileName`, the fallback the seed writes (`src/seed/transform.js`).
- `orphan-parent-missing-in-eagle`: on staff and sysadmin runs, a comment period, document, group,
  inspection or recent activity is missing in DEMI and its `project` ref is empty, malformed, or in none of Eagle's `/project` and
  `/projectNotification` lists and DEMI's `/projects` and `/notifications` lists. The lists are read
  once per run; a `--max-pages` cut, or `/notifications` answering 404, turns the list check off.

Anonymous `pageSize` is capped at 100, the page size this script sends.

`--download-sample <n>` (default 0, off; needs a staff or sysadmin token) also downloads up to `n`
documents both sides returned to that identity's reads in this run, through Eagle's protected
`/document/{id}/download` and DEMI's `/documents/:id/download`. It follows DEMI's redirect to
object storage without the bearer token, and compares sha256 and byte length while streaming;
nothing is written to disk. Any mismatch counts as unexplained.

`GET /search` does not serve eagle-api's staff datasets `User`, `Group`, `Inspection`,
`InspectionElement`, `InspectionItem` or `Item`: each answers the unknown-dataset 400. A level-2
caller gets the twenty staff project fields on `dataset=Project`. Every answer with a measured
total sets `x-total-count`, and `HEAD` returns the same headers.

There is no search sync command. Azure AI Search indexers pull from Cosmos every five minutes on a
`_ts` high-water mark.

A document create or Eagle push writes its `documents` index row at once, because the staff list
pages in the index. Deletes are invisible to the high-water mark, so the application removes index
entries explicitly.

#### Ported objects

Routes moved from eagle-api, one line per ported object under its `port:` anchor, in the order of
`docs/eagle-api-port-plan.md` section 3. `src/http/routes.js` has the same anchors.

<!-- port: organizations -->
`POST /organizations` (staff, sysadmin), and `PUT /organizations/:id` and its `/publish` and `/unpublish` (project-system-admin, sysadmin, staff) are served by DEMI; eagle-admin still calls eagle-api until the flip. Differences: create answers 201 with a UUID id and reads staff-only unless `isPublished` is true; PUT ignores `read` and `isPublished`, writes only the listed fields, keeps `dateAdded`, and answers 404 for a missing row.

<!-- port: comment-periods -->
`POST /comment-periods`, `PUT` and `DELETE /comment-periods/:id`, and `PUT /comment-periods/:id/publish` and `/unpublish` (all staff, sysadmin) are served by DEMI; eagle-admin still calls eagle-api until the flip. Differences: create takes `projectId` and answers 201 with a UUID id; PUT ignores `read` and `isPublished`, keeps `dateAdded`, and answers 404 for a missing row; publishing above the project's level, or any write to an ENGAGE period, is a 409; publish, unpublish and delete re-derive the period's comments' read.

<!-- port: comments -->
`POST /comments`, `PUT /comments/:id` and `PUT /comments/:id/status` (all staff, sysadmin) are served by DEMI; eagle-admin still calls eagle-api until the flip. Differences: create takes `periodId` for `period`, answers 201 with a UUID id, stamps `dateUpdated`, and reads staff-only when `eaoStatus` is absent; a malformed `documents` or `valuedComponents` id, or a period DEMI does not hold, is a 400; PUT writes only the listed fields, answers 400 for `documents` and 404 for a missing row, and, as in eagle-api, moves the read when `eaoStatus` is given; the status body is `{ status }`, not `{ status: { status } }`, and an unknown status is a 400; a published comment reads public only while its period does.

<!-- port: groups -->
`POST /groups`, `PUT` and `DELETE /groups/:id`, `GET` and `POST /groups/:id/members`, and `DELETE /groups/:id/members/:userId` (all project-system-admin, staff, sysadmin) are served by DEMI; eagle-admin still calls eagle-api `/project/:projId/group...` until the flip. Differences: the project is `projectId` in the create body, not the path, and create answers 201 with a UUID id; PUT writes `name` only and answers 404 for a missing row; the add body is `{ members }`, not a bare array, and an id the group already holds is skipped; the members read is `GET /users` limited to the group's members, with its parameters and fields, and a missing group is a 404, not `[{ total_items: 0 }]`.

<!-- port: updates -->
`POST /updates`, `PUT /updates/:id` and `DELETE /updates/:id` (all project-system-admin, sysadmin, staff) are served by DEMI; eagle-admin still calls eagle-api until the flip. Differences: create takes `projectId` for `project`, answers 201 with a UUID id, and a `projectId` DEMI does not hold is a 400; PUT changes only the fields given, keeps the status when the body names neither `status` nor `active`, answers 404 for a missing row, and takes the client's `_etag` instead of `dateUpdated` for the 409; image `alt`, `caption` and `credit` with HTML tags are a 400 rather than stripped; a published update reads public only while its project does; DELETE answers the archived row. As in eagle-api, images uploaded from the Update form go public with their update, but only while its project is public, and back to staff-only (level 2) once no published update shows them.

<!-- port: notifications -->
`POST /notifications`, `PUT /notifications/:id`, and `PUT /notifications/:id/publish` and `/unpublish` (all staff, sysadmin) are served by DEMI; eagle-admin still calls eagle-api `/projectNotification` until the flip. Differences: publishing is the two action routes, not `?publish=`; create takes `isPublished` (default false) in its place and answers 201 with a UUID id; PUT, as in eagle-api, replaces every field and defaults the ones left out, but stores the defaults the Eagle push stores (`null` for text, `pcp` `none`), ignores `read` and `isPublished`, answers 400 for a body with no other field, and 404 for a missing row; a field not in the list, a non-number `notificationThresholdValue` or a `centroid` of more than two values is a 400.

<!-- port: users -->
`POST /users` and `PUT /users/:id` (both project-system-admin, sysadmin, staff) are served by DEMI; eagle-admin still calls eagle-api `/user` until the flip. Differences: create answers 201 with a UUID id and stores no password (sign-in is Keycloak's); eagle-api made every Environmental Assessment Office user public, DEMI only when `isPublished` is true (default false), and `isPublished` true for any other user is a 400; PUT, as in eagle-api, replaces every field and defaults the ones left out (`null` for `middleName` and `org`, as the Eagle push stores them), keeps the visibility unless `isPublished` is sent, drops public when `orgName` leaves the Environmental Assessment Office, answers 400 for a body with no other field, and 404 for a missing row; a field not in the list, or an `org` that is not an id, is a 400.

<!-- port: extensions -->
`GET` and `POST /projects/:id/extensions`, and `PUT` and `DELETE /projects/:id/extensions/:extId` (all staff, sysadmin) are served by DEMI; eagle-admin still calls eagle-api `/project/:projId/extension` until the flip. Differences: each item has an `id` (a UUID for a DEMI item, a content hash for an Eagle one), and PUT and DELETE name it in the path instead of sending the old item; POST answers 201; a body key outside `type`, `appliedTo`, `start`, `end`, or an empty body, is a 400; an unknown project or item is 404. As in eagle-api, `type` `Extension` files under `reviewExtensions`, anything else under `reviewSuspensions`, and the review timeline is not recalculated.

<!-- port: project-legislation -->
`PUT /projects/:id` refuses with 409 a body that would move a project off a locked Act (the Building Canada Act), as eagle-api's PUT does. Differences: DEMI also refuses a null `legislationYear` and another `legislation` label on such a project, since its PUT stores both as sent. eagle-api's publish year switch is `legislationYear` on `PUT /projects/:id/level` at level 4 (same 404 and 409 rules), so that route stays the only one that widens. `GET /projects/:id` also returns every `legislation_<year>` block, `currentLegislationYear` and `legislationYearList`, each block field at the level of its top-level counterpart; PUT ignores them.

<!-- port: sitemap -->
`GET /sitemap.xml` (anonymous) is served by DEMI; eagle-public's `robots.txt` still names eagle-api `/api/public/sitemap.xml` until it is repointed. As in eagle-api, it lists `<LINK_BASE_URL>/p/<eagleId>` for each public project, sorted by Eagle id, with the current legislation block's `dateUpdated` as `lastmod`, at most 50,000 entries, built once an hour. Differences: the host is `LINK_BASE_URL` (eagle-api: `PUBLIC_SITE_URL`); a public project with no Eagle id is not listed, and a Track row and its `eagle-<id>` twin are one entry.

<!-- port: cac -->
`GET`, `POST` and `DELETE /projects/:id/cac`, `PUT /projects/:id/cac/publish` and `/unpublish`, and `POST /projects/:id/cac/members/remove` (all staff, sysadmin) are served by DEMI; no caller yet (eagle-api's admin CAC handlers are gone, eagle-admin moves at the flip). Members live only in eagle-notify, so `GET` answers `projectCAC`, `projectCACPublished` and `cacEmail` with no member list. Delete and member removal end the subscriptions in eagle-notify first, keyed by the project's Eagle id, and write nothing if that fails: 502 when eagle-notify fails, 503 when `NOTIFY_API_BASE` or `NOTIFY_API_KEY` is unset (these calls fail closed, unlike Update notifications). Differences: a member is named by `{ "address" }`, not an id; an address eagle-notify does not know answers 200 as already removed; delete also sets `projectCACPublished` false; publish refuses with 409 a project with no CAC; `cacEmail` must be an email; an unknown project is 404.

<!-- port: document-feature -->
`PUT /documents/:id` with `isFeatured` (any write credential, as for every document write) features or unfeatures a document; eagle-admin still calls eagle-api `/document/:id/feature` and `/unfeature` until the flip, and an Eagle push sets `isFeatured` as sent on a row Eagle owns. As in eagle-api, a project holds at most 5 featured documents (`FEATURED_DOCUMENTS_MAX`). Differences: the cap is a 409 with `{ error, limit }`, not a 403; re-sending `isFeatured: true` on a featured document is not refused, and a document Eagle deleted does not count; `isFeatured` other than true or false is a 400. `PUT /documents/:id`, `PUT /documents/:id/level` and `DELETE /documents/:id` take over a document Eagle mirrors, and sync-out sends the change to Eagle when `SYNC_OUT_EAGLE_DOCUMENT_ENABLED` is on. A level move writes `eaoStatus` (`Published` at level 4, `Rejected` below). A widen above the project is stored in `ownRead` while `read` stays capped, so it answers 200, not 409. `DELETE` flags the document, with no 409 for an Eagle row. `node src/scripts/release-document-takeover.js` returns taken-over documents to Eagle (`docs/eagle-api-port.md`, "Release taken-over documents to Eagle").

### Track team sync

Set `SYNC_TEAMS_SCHEDULE` to an NCRONTAB expression (six fields, seconds first) and the API app
registers a nightly `syncTrackTeams` timer; unset, no timer is registered. It reads
`GET /api/v1/projects/team-members` from Track (`TRACK_API_BASE`, client-credentials
`TRACK_CLIENT_ID`/`TRACK_CLIENT_SECRET`) and reconciles `project:<id>` realm roles in Keycloak as
client `KEYCLOAK_ADMIN_CLIENT_ID`/`_SECRET` — only roles for projects Track lists are touched, every
other role is left alone.

The same run reads `GET /api/v1/projects` and closes out Selected Credentials over the projects
Track reports closed, writing to the `credentials` container: a grant that names other projects as
well loses only the closed id, and a grant left with no project is revoked. The listing is read once
per run and matched to the closed set in memory, plus one further read per credential actually
narrowed or revoked, so the cost does not grow with the number of closed projects that have no live
grant. CLI: `yarn rbac:sync-teams` (dry run) / `-- --live`. One summary log line: `[track-teams] mode=… …`.
Alert `demi-track-teams-<env>` fires when that line is missing for 26 hours or reports failures
(see [Alerts](#alerts)).

The nightly run also records capital investment. It compares Track's `capital_investment` and the row's
Eagle `intake.investment` with the row's `capitalInvestments`. A moved figure appends an entry and closes
that source's open entry, dated the Pacific day of the run.

The five-minute poll leaves this step to the nightly run.

The step logs one line: `[investment] appended=N closed=M unreadable=K full=F`.

| Field | Counts |
|---|---|
| `appended` | Entries written with a non-zero amount |
| `closed` | Open entries closed, including a close that records a cleared value as 0 |
| `unreadable` | Figures that are not a readable amount, and Track rows with no `capital_investment` key |
| `full` | Projects already holding 200 entries, which get no write |

An unreadable figure leaves the entries as they are, so a renamed Track field closes nothing. A second
run with no change logs `appended=0 closed=0`. A dry run reports the counts without writing.

### NRPTI sync (test only)

`src/scripts/sync-nrpti.js` copies NRPTI mines and regulatory records onto test projects that carry an EPIC project id. Rows with no matching project are dropped, and no project is created. Link rules, datasets, fields and routes: `/demi/data/sources-and-status/`.

Set `NRPTI_SYNC_SCHEDULE` to an NCRONTAB expression and the API app registers a `syncNrpti` timer; unset, no timer is registered. Test and prod set no schedule, so no timer runs. The timer writes only when `ENRICHMENT_SOURCES` lists `nrpti`, and prod lists no source.

The CLI takes two flags. Without `--live` it fetches, links and counts, and writes nothing. `--clear-only` counts the projects that hold `sources.nrpti`; with `--live` it removes it from each of them, whatever `ENRICHMENT_SOURCES` says.

| Command | Effect |
|---|---|
| `node src/scripts/sync-nrpti.js` | Dry run |
| `ENRICHMENT_SOURCES=wildfire,nrpti node src/scripts/sync-nrpti.js --live` | Writes `mines`, `regulatoryRecords` and `sources.nrpti`; without the variable the run writes nothing and reports `skipped:disabled` |
| `node src/scripts/sync-nrpti.js --clear-only` | Counts projects holding `sources.nrpti` |
| `node src/scripts/sync-nrpti.js --clear-only --live` | Removes them |

Run on the test devbox, which does not pull the repo for you:

```bash
scripts/demi-devbox.sh run --env test -- 'git pull --ff-only && yarn install && ENRICHMENT_SOURCES=wildfire,nrpti node src/scripts/sync-nrpti.js --live'
```

Drop `--live` and the variable for a dry run. The last line of output is the result, for example `nrpti: mode=live result=written linked=<n> projects=<n> stale=<n> cleared=<n>`. `mode` is `dry`, `live` or `clear-only`; `result` is `written`, `dry` or `skipped:disabled`. A failed run prints `nrpti: result=failed error=...` and exits 1.

### Source sync runner and CORE (test only)

`src/sync-in/` runs syncs that copy another system's data into DEMI. `src/sync-in/sources.js` lists its sources. CORE is the only one so far.

CORE is the mines and permits system of Mines Digital Services (MDS), which also runs NRPTI. The sync reads the CORE test system through the Mineshare API.

The sync copies mines and their permits onto linked projects, and creates no project. Links come only from the reviewed table `src/data/core-mine-projects.json`. Only staff can read the rows, on `GET /api/projects/{id}/mines`.

| Command | Effect |
|---|---|
| `node src/scripts/sync-source.js core` | Dry run: fetches and checks, writes nothing |
| `node src/scripts/sync-source.js core --live` | Writes `mines`, and the run record `sync-run-core` in `config` |
| `node src/scripts/sync-source.js core --live --allow-drop` | The same, and accepts fewer than half the rows of the last good run |

A live run writes only when `ENRICHMENT_SOURCES` lists `core`; otherwise it reports `skipped:disabled`. Both modes need `CORE_CLIENT_SECRET`. The API app gets it from Key Vault (see [Secrets live in Key Vault](#secrets-live-in-key-vault)); `demi-run` on the devbox does not export it, so read it from the vault there first.

Set `CORE_SYNC_SCHEDULE` to an NCRONTAB expression and the API app registers a `syncCore` timer that makes the live run; unset, no timer is registered. Test runs it daily at 10:45 UTC. Prod sets no schedule, source or secret.

Each run logs one `[sync-in] source=core mode=<mode> result=<result>` line, and the alert `demi-sync-core-<env>` reads it (see [Alerts](#alerts)). Rows expire 7 days after the last good run.

### Staff works route

`GET /api/projects/{id}/works-staff` returns a project's works with the contacts, investments and notes
that apply to each. It needs a staff-level role or a `demi-service-read` key, and a call with no token gets 401
while an IDIR-only caller gets 403. The response never carries `sourceKey` or `sheetKey`; field shapes are in
`src/swagger/swagger.yaml`.

`currentInvestment` sits beside `works` in the response. It is the open entry of the first source that
has one, in the order `demi`, `track`, `eagle`, `sheet`, and `null` when no entry is open.

### Sheet works route

`GET /api/projects/{id}/sheet-works` returns a project's works loaded from the business spreadsheets,
including the ones the public read hides. It needs the same staff-level access as the staff works route,
and is routed only when `ENVIRONMENT` is `dev` or `test`; unset reads as `dev`. Elsewhere every caller
gets 404.

The response holds `projectId`, `overrideActive`, `boundary` and `works`. Each work has the public work
fields plus `shownAfterFlip`, `untilTrack` and `replaces`, the stored Track works a `track,sheet` read
hides in its favour. Contacts, notes, investments, the marker's certificates and `trackAlive` list,
`sourceKey`, `sheetKey` and `provenance` are left out.

`GET /api/sheet-works/summary` returns `{ projects: [...] }` with one entry per readable project that has
live sheet works, sorted by `projectId`. Each entry holds `projectId`, `act1996`, `act2002`, `hidden`,
`replaces` and `untilTrack`, counted the same way as the Project details panel. A work under any other or
unknown Act is left out of `act1996` and `act2002`, but it still counts toward the other three fields and
its project still appears. It has the same staff access and dev/test routing as the route above, and the
Project details picker shows the counts as badges with a filter.

### Workplans route

`GET /api/workplans` returns `{ works: [...] }`: every shown work, Track and sheet, of every project the
caller may read, sorted by `projectId`. Track works the sheet override hides are left out, so
`shownAfterFlip` is always true; the sheet work that replaces one lists it in `replaces`. The route
changes no stored work.

Each row holds the project's `projectId`, `projectName` and `eagleId` (null when the project has none),
and the work's id, source, title, type, Act, state, dates, `outcome`, `outcomeFrom` and `transitionOut`.
It also carries `shownAfterFlip`, `untilTrack` and `replaces` as on the sheet works route. Each row
carries `decisionEventDate` (Track works only) and `certificateKind`, `complexityCode` and
`transitionIn` (sheet works only); the other source gets null.

A sheet work with no `outcome` takes the Track outcome only if the Track works it replaces carry exactly one distinct outcome. With none, or with two or more different ones, it stays null.
A filled row has `outcomeFrom: 'track'` and keeps the sheet's dates; every other row has `outcomeFrom: null`.

Each of a row's `phases` carries `interruptions` (with `typeCode`), `isCurrent`, `suspendedDate`,
`extensionDays` and `suspendedDays`. The row's `milestones` lists the work's milestones with a `kind`
the API sets, so the front end never reads Track event ids. Kinds are `extension`, `interregnum`,
`suspension`, `resumption`, `comment-period`, `section-13`, `decision`, `act-transition` and `other`;
the swagger entry maps each Track event type and sheet code.

The route does not read `WORKS_READ_SOURCES` and does not change the public project read. It has the
same staff access and dev/test routing as the sheet works routes. The edge read allowlist does not
include it, so the public host answers 404; the demo front end's Workplans screen reads it.

### Track project poll

Set `SYNC_PROJECTS_SCHEDULE` to an NCRONTAB expression (test and prod use `0 */5 * * * *`, every five
minutes) and the API app registers a `syncTrackProjects` timer; unset, no timer is registered. It
reads `GET /api/v1/projects` from Track with the team sync's client credentials. It applies changed
rows to the DEMI project rows, so a Track edit reaches DEMI within five minutes.

The poll does not heal links or mint short codes for Eagle-only projects. A run with no change writes
nothing; the nightly `syncTrackTeams` run keeps those jobs and the team sync.

One summary log line:
`[track-projects-poll] mode=… trackProjects= created= updated= relinked= skippedApiRows= orphaned= shortLinks= nativeClash= failures=`.
Alert `demi-track-projects-poll-<env>` fires when that line is missing for 20 minutes or reports
failures (see [Alerts](#alerts)).

### Update notifications

When an Update is published, the API tells eagle-notify, which emails subscribers. It sends nothing
until both `NOTIFY_API_BASE` and `NOTIFY_API_KEY` are set. The CAC delete and member removal routes
need both too and answer 503 without them (see `port: cac` above).

The email links to `LINK_BASE_URL` plus a path. By default the path is the project page
(`/p/<projectId>/project-details`), or `/news` for an update with no project.

Set `NOTIFY_UPDATE_READER_LINKS=true` (Bicep param `notifyUpdateReaderLinks`) to link the update's
own page, `/updates/<id>`, instead. Only the React line of eagle-public has that page. Keep the flag
off while `LINK_BASE_URL` serves the Angular site.

### Eagle read ladder backfill

`src/scripts/backfill-eagle-ladder.js` fixes the `read[]` of rows mirrored from Eagle. It is a dry
run by default and prints counts per container. `--live` writes. Run it on the devbox:

```bash
scripts/demi-devbox.sh run --env test -- 'git pull && yarn install && node src/scripts/backfill-eagle-ladder.js --reverse'
scripts/demi-devbox.sh run --env test -- 'git pull && yarn install && node src/scripts/backfill-eagle-ladder.js --reverse --live'
```

Without `--reverse` it gives each Eagle document that has no `ownRead` its stored `read`. The
project cascade re-derives a document's read from `ownRead`. Run it once on a new environment.

`--reverse` undoes a rule dropped on 2026-10-08. From 2026-10-05 the mirrors added `staff` to an
Eagle read with no ladder token (`team`, `staff`, `idir`, `public`). DEMI now stores Eagle's own
read, minus blanks and `compliance`, capped by the parent's read through `capRead`. A read with no
ladder token under a cap keeps only its privileged names and the names the cap also carries; it no
longer lands at `team`. The old rule also stored an Update with a status and a missing or empty
`read` as `[]`, so `--reverse` gives each such Update, archived ones aside, its parent's read
(`/demi/runbooks/public-read-backfill/` "What the backfill cannot recover"). An Update with no status
and `read: []` stays `[]` under both rules.

Two checks go with a `--live` run:

1. Before it, confirm the API runs a build that contains #549, which dropped the rule. `GET
   /api/config` returns `BUILD_ID`, stamped into the deploy package as `git describe --tags` of the
   deployed commit plus a time. Take the commit from its `g<sha>` part and check that
   `git merge-base --is-ancestor 9fc2e5c <sha>` succeeds. On an older build the next push, merge
   or cascade adds `staff` back.
2. After it, run the dry run again. It must plan 0 rows. If it plans any, a push added `staff`
   back in between. The nightly reconcile alert also reports those rows as drift.

The script works parents first: projects and notifications, then lists, users, comment periods,
documents, groups, inspections, comments and Updates. Inspections are written kind by kind:
inspection, element, item. Each child is capped by its parent's read after the reverse. A parent
whose write fails or gets a 412 keeps capping its children at its stored read. Parent containers
and Updates are read in full; the rest only where `read` carries `staff` or `team`.

A row is rewritten only when its stored `read` is exactly what the old rule gives for the same
Eagle read, under its parent's read either before or after the reverse. The second case is a row
the old rule capped while the parent still held Eagle's read; matching it too lets one run finish
the job. The script keeps a frozen copy of that rule: the staff widening plus the old
`capRead`, which stored `['team']` where the current one keeps privileged names. Every patch
carries the row's etag. The counters per container are:

- `planned` and `patched`: rows the run rewrites, and rows it did rewrite.
- `skippedHeld`: a document with `levelHeldAt`, or a row DEMI sealed. Left as stored.
- `skippedDiffers`: the stored read is neither Eagle's nor the dropped rule's, for example after a
  DEMI narrow. Left as stored.
- `noParent`: the parent row is not in DEMI. Left as stored.
- `unchanged` (`--reverse` only): the old and the current rule give the same read, so there is
  nothing to undo. Left as stored.
- `parentMissing`: a document whose project is not in DEMI. A seed stores such a document at Eagle's
  read with no parent cap, so the script treats it as having no parent; every other child kind is
  only stored under its parent, so it counts under `noParent` instead.
- `stale`: the row changed after the scan (412). Run again.
- `failed`: the write was refused. The script exits 1.

A second `--live` run plans nothing. An Update pushed while the rule was live also stored the added
`staff` in `sources.eagle.read`, so the script cannot tell it from Eagle's own read. Those Updates
come right on their next push from Eagle.

---

## Tests

Run both halves. This is the gate for every change.

```bash
pip install requests==2.34.2
pip install -r pdf-title/requirements.txt pytest==9.1.1 cryptography==48.0.0
pip install pillow==12.3.0 pypdfium2==5.16.1
yarn lint && yarn test && yarn test:py
cd frontend && yarn lint && yarn test && yarn build
```

`yarn lint` also runs `scripts/eslint-size-freeze.cjs`. It fails when a file or function recorded in
`scripts/eslint-size-freeze.{api,frontend}.json` grows, or when new code goes over the size or
complexity limits. It also fails on a stale entry and on a drop below a recorded value:

- File deleted: run `node scripts/eslint-size-freeze.cjs --tighten api` (or `frontend`); it drops
  the entry.
- File renamed: move the entry's key by hand in the JSON, in the same commit.
- File shrunk or complexity dropped: run `--tighten` and commit the lowered baseline.

Rebase on `main` before you merge. A baseline tightened on `main` plus growth on an older branch
fails lint only after the merge.

Authorization is the highest-consequence surface, so those tests assert behaviour rather than
implementation:

- anonymous sees only `public` items; a `read: ['sysadmin']` document is invisible
- `sysadmin` sees everything, including unpublished
- a scoped caller sees items in its projects only, and a project outside scope is unreachable by id
  as well as by list
- a scoped caller that is ALSO privileged is narrowed by its scope — privilege lifts the role
  predicate, never the project one
- a staff-only boundary is withheld from anonymous and returned to staff
- counts use the identical `WHERE` fragment as the read
- zero rows come back without a `read[]`

---

## Architecture

| | |
|---|---|
| API | `demi-api-fc-test` — Functions **Flex Consumption** (FC1) on plan `demi-plan-fc-test`, scale 0-20 instances, 2048 MB each. Manage with `az functionapp` |
| Database | **Azure Cosmos DB for NoSQL** (`@azure/cosmos`), account `demi-cosmos-test` |
| Search | **Azure AI Search** `demi-search-test` — Basic, keyless, private endpoint only. Live indexes `chunks`, `projects`, `documents` since the cutover on 2026-08-22. The retired `demi-*` indexes are still present and still indexing — they are the rollback target (`azure/search/README.md`) |
| Object store | The param files set `storageBackend = 'azure'` for test and prod: documents account `demidocs<env>…`, container `documents-<env>`. An infra apply puts the value live. Store sync keeps the NRS bucket (`nrs.objectstore.gov.bc.ca`, S3-compatible; `zdspnb` on test, `ozwdez` on prod) a full copy |
| Frontend | React (Vite), built to `frontend/dist`, published to the `$web` container of the `demiweb…` storage account (`azure/modules/static-site.bicep`) and served through the Front Door profile in `eagle-search` |
| Edge | Azure Front Door Standard, profile `eagle-edge-<env>` — **owned by `eagle-search`**, not by this repo. It supplies TLS, the security headers and the SPA fallback rewrite that `$web` cannot |
| IaC | Bicep — `azure/main.bicep`, `azure/modules/` |

**The database is keyless.** The account sets `disableLocalAuth`, so there is no connection key: auth
is Entra managed identity via `AZURE_CLIENT_ID` and `COSMOS_ENDPOINT`.

**One data layer.** The MongoDB-API client and everything behind it — `src/db/cosmos.js`,
`src/models/*`, `src/helpers/access.js`, the legacy controllers and the `USE_COSMOS_NOSQL` switch —
were deleted at Phase 8. All CRUD lives in `src/repositories/*` and every read composes
`src/helpers/access-sql.js`.

The NoSQL client reads `COSMOS_NOSQL_DATABASE` and deliberately ignores `COSMOS_DATABASE`. Pointing
it at the latter once repointed the live app at an empty database that answered `[]` with HTTP 200.

Some implementation details worth knowing before you touch them:

- **`api/index.js`** registers one catch-all Functions route and hands every request to
  `src/http/router.js`, which dispatches against the route table in `src/http/routes.js` — no Express,
  no per-route registrations (the host matches those in discovery order, not by specificity).
- **There is no nightly sync.** The `nightlySyncTimer` is gone, not disabled — the indexers pull every
  five minutes, so there is nothing left for a nightly job to push.
- **GeoJSON is `[longitude, latitude]`** end to end. Cosmos stores it, AI Search indexes it as a
  `GeographyPoint`, and the API returns it unchanged.

Fuller detail: `/demi/architecture/`.

---

## Text extraction and chunks

Documents are converted to markdown **off-platform** and posted back:

```
POST /api/documents/:id/chunks     { markdown }  |  { error }
```

The server chunks the markdown (`src/chunker.js` is the only chunking implementation) and copies
`read[]` from the **live** document, so an extraction host can never widen a document's visibility.
Chunk ids are deterministic (`<documentId>::p<page>::c<index>`) and `chunks.replaceForDocument`
reconciles, so the route is idempotent and an interrupted backfill simply restarts. Chunks a
re-ingest drops are deleted from the AI Search `chunks` index first, then from Cosmos, because the
indexer never sees a Cosmos delete. A chunk the index would not delete stays in Cosmos and the
route answers 503, so the retry finds it again. That 503 does not count toward the repeated-failure
lockout, so a search outage cannot lock a document out; a Cosmos write failure is still a counted
500. Known gap: an indexer run already in flight can read a chunk before the index delete and
write it back after. The index also takes about 1 s to make a new write searchable, so the lookup
before the delete can miss a row the indexer wrote just before it. Either way that row stays
searchable until the document's chunks are removed by document id.

> **Do not change `TARGET_CHUNK_SIZE`, `MAX_CHUNK_SIZE` or `OVERLAP_SIZE`.** Chunk ids derive from
> the split, so changing a constant orphans every chunk already written instead of reconciling with
> it. If a chunker change is unavoidable, it lands together with every other pending chunker change
> in a single re-ingest — never two.

Two transport constraints on this route, both found from real documents rather than tests:

- **Send `Content-Length`, never a chunked body.** The Azure front end does not forward a
  `Transfer-Encoding: chunked` body to the Node worker; it arrives as an empty stream and the app
  answers 400, which reads like a malformed payload rather than a transport problem. In Python
  `requests`, pass bytes, never a generator.
- **The platform caps a request at ~230 s (`host.json`) and that applies to streaming writes.**
  Concurrent 30 MB ingests return 504; serialise to one uploader (111 s for the same document).

Documents whose markdown exceeds the 10 MB JSON body limit use `Content-Type: application/x-ndjson`
on the same route — line 1 provenance, lines 2..n JSON-encoded markdown blocks. The dispatcher only
buffers `application/json`, so an NDJSON body arrives unread and the handler reads it off
`req.stream`. Both paths share `createChunkAccumulator`, so a document chunks identically whichever
door it came through.

Two guards stop a bad document from being retried forever:

- **Chunk cap (413).** A document that yields more than `MAX_CHUNKS_PER_DOCUMENT` chunks (default
  25,000) is refused. On the NDJSON path any batches already written are removed from Cosmos and
  AI Search, and the document is marked not extracted.
- **Repeated failures (409).** After `CHUNK_INGEST_MAX_FAILURES` failed ingests (default 3) inside
  `CHUNK_INGEST_FAILURE_WINDOW_MS` (default 24 h), further posts are refused without reading the
  body. Failures include transient ones such as throttling, not only size. A stream refused for a
  bad line after a batch was sent and accepted (even one whose chunks were all unchanged) counts
  too; its written batches stay until a good re-post replaces them.

To clear the counter after a fix is deployed, re-post the document as a sysadmin with
`?force=true`; a successful ingest resets it. Or patch `chunkIngestFailures: 0` and
`chunkIngestFailedAt: null` on the document row. The counter also expires on its own once the last
failure is older than the window.

A markdown post that yields no chunks (a broken OCR engine returns only image placeholders) writes
and deletes nothing. The document keeps its chunks and page fields, is marked extracted with an
error starting `chunk ingest refused: extraction produced no chunks`, and answers 200 with
`recordedError: true`; it does not count toward the 409 guard. A sysadmin re-posts with
`?force=true` for a document that truly has no text. `db:purge-extraction` requeues such a
document without deleting its chunks or index rows, and counts it in `kept`.

A re-post skips chunks whose stored `itemHash` already matches and writes nothing for them; the
chunk keeps its older parent stamp. A re-stamp walk clears `itemHash`, so the next re-post
rewrites every chunk a walk touched. Skipping also means a re-post does not put back a chunk that
is in Cosmos but missing from AI Search. The recovery for that is a `chunks-indexer` reset (see the devbox `apply` command
above), not a re-ingest.

New documents are extracted by the Container Apps job in `extraction-host/` (`job.py`), which
reads the `extract` queue; see `extraction-host/README.md`.

`extraction-host/` holds the vendored source of the off-platform GPU backfill host. It is Python this
app never loads, and `scripts/package-api.py` excludes it from the deploy package.

---

## Authentication & authorization

See `/demi/decisions/adr-004-read-acl-authorization-model/` for the full rationale.

**Authentication.** Keycloak (BC Gov loginproxy), realm `eao-epic`. Tokens are verified against JWKS
with `RS256` pinned and the issuer checked (`src/helpers/auth.js`). `KEYCLOAK_URL`, `KEYCLOAK_REALM`,
`SSO_ISSUER` and `SSO_JWKSURI` must be set per environment — they are, in
`azure/modules/api-function-flex.bicep`. Without them the API falls back to *dev* realm defaults.
`SSO_AUDIENCE`, when set, must appear in the token's `aud`. Test and prod both set `demi-api`. In
each realm the `eagle-admin-console` client adds `demi-api` to `aud` through an audience mapper, so
a token minted for another API in the realm is refused.

**Service-to-service.** Applications authenticate with a **Keycloak service account** —
`client_credentials` against realm `eao-epic`, then a normal `Authorization: Bearer`. Callers that
cannot hold a Keycloak client use a **registry API key** (`X-Api-Key: demi_<env>_<keyId>_<secret>`),
issued through `POST /admin/api-keys` with its own roles, expiry and revocation. `ADMIN_API_KEY` is
now **break-glass only**: one shared secret with no identity, kept so the first registry key can be
minted and as a way in if the registry is unreachable.

Ask for the least privilege that works.

| Role | Reads | Writes data | `/api/admin/*` |
|---|---|---|---|
| `public` | published rows only | no | no |
| `compliance` | sealed rows, on `/api/sealed` only | no | no |
| `demi-service-read` | everything the ACL allows | no | no |
| `demi-service-write` | everything the ACL allows | yes | **no** |
| `staff`, `sysadmin`, `demi-admin` | everything the ACL allows | yes | yes |

Two gates do this, both on top of `authMiddleware`: `requireWrite` (`WRITE_ROLES`) guards data
mutations, `requireAdmin` (`ADMIN_ROLES`) guards `/api/admin/*`. `demi-service-write` is what a
machine writer holds — eagle-api's push, the extractor — so mirroring data never carries the
ability to mint a wider key.

The Eagle mirror, `PUT /api/eagle/*`, is narrower still: only eagle-api may call it. Its handlers
write any project, so `requireEagleMirror` also demands that the caller's registry row id
(`req.user.keyId`) is listed in `DEMI_EAGLE_MIRROR_PRINCIPALS`, that it holds
`demi-service-write`, and that it has no project scope.

The setting is a comma list and defaults to `apim:eagle-api`, which is eagle-api arriving through
API Management. Set but empty, it refuses everyone.

Staff users, the break-glass `ADMIN_API_KEY`, the extractor key and any other minted
`demi-service-write` key get 403, and each refusal logs a warning with the principal and route. See
`/demi/decisions/adr-007-service-to-service-credentials/` and `/demi/access/connect-an-application/`.

The PDF title worker routes, `/api/documents/pdf-title/*` and `/api/documents/:id/pdf-title*`,
use the same check with their own list, `DEMI_PDF_TITLE_WORKER_PRINCIPALS` (bicep
`pdfTitleWorkerPrincipals`). It has no default: unset or empty, the routes refuse everyone. Never
put one principal on both lists, or one key can both mirror Eagle data and rewrite stored PDFs.

The ENGAGE ingest, `PUT /api/engage/*`, uses the same check with `DEMI_ENGAGE_PRINCIPALS`, which
defaults to `apim:engage`. Set but empty, it refuses everyone. eagle-api's principal gets 403
there, and ENGAGE's gets 403 on the Eagle mirror.

**Never hardcode a key literal** — this repository is public, so a literal there is a world-readable
credential. The deploy sets `DOCLING_API_KEY`, but no code sends it, and a request that presents it
gets 401.

**Authorization — the `read[]` ACL.** Records carry a `read[]` array of role *types*. A record is
visible when `read[]` intersects the caller's roles. `read[]` is authoritative; `isPublished` is a
mirror of it, never an independent signal.

```js
const { resolveAccess, visibilityFor, canRead } = require('../helpers/access-sql');

const access = resolveAccess(req);                 // tier + roles + projectScope
const rows   = await documents.listVisible(access, { projectId });

// Point reads bypass the query predicate — gate them explicitly:
if (!canRead(doc, access, 'projectId')) return res.status(404).json({ error: 'Not found' });
```

A hidden record returns **404, not 403** — a 403 would confirm the id exists.

Project scope is a second, orthogonal dimension: it arrives as Keycloak roles prefixed `project:`
(`project:207`) and rides the partition key. `rolesFor()` strips `project:*` from the role list so a
project id can never enter the `read[]` clause.

Orthogonal means **both** apply. A privileged credential carrying a scope is privileged *within
those projects*: `readClause` collapses to `true` for the role set while `scopeClause` still
narrows. `resolveAccess` therefore resolves scope BEFORE the privilege check — reversing that order
silently discarded the scope, so a key minted as `roles:['staff'], projectScope:['207']` read the
whole corpus.

A container with no project axis passes a **null** partition field, which makes `scopeClause`
return `true`: boundaries are administrative geography, so the role ACL applies and the project
narrowing does not. Scoping them on a `projectId` the items do not carry would match nothing and
blank the map for every scoped caller.

`systemAccess()` is the only context that reads past ACLs (chunk ingest, maintenance scripts). It
takes no arguments, so it cannot be derived from a request, and it resolves *through* the same
predicate rather than bypassing it.

### Query layer rules

- `src/db/cosmos-nosql.js` takes **query specs** — `{query, parameters}` — and throws on anything
  else. There is deliberately no Mongo→SQL translator: one handling most operators fails **open** on
  the rest, which is how access control was disabled here once already.
- Counts must use the **same** predicate as the read, or totals leak hidden records.
- **Index before you sort.** Cosmos rejects `ORDER BY` on an unindexed path; add it to
  `azure/modules/cosmos-nosql.bicep` first.
- `patch()` is capped at 10 ops. `upsert()` replaces the whole item and will erase fields written by
  another path.
- Paging uses continuation tokens, not skip/take.

---

## Document storage & downloads

Request paths always go through **`src/storage/`**, which exposes two operations —
`getDownloadUrl` and `putFile`. Reaching past it from a request path previously produced two bugs at
once. The backend modules also export `getBuffer` and `describe`, used only by the one-off scripts
under `src/scripts/`.

Backend is chosen by an explicit `STORAGE_BACKEND` (`minio` | `azure`); an unknown value throws at
load. It is never inferred from whichever credentials happen to be present. It is set explicitly to
`minio` on `demi-api-dev` (2026-08-04) rather than resting on the default in `src/config.js`.

MinIO settings: `MINIO_HOST`, `MINIO_BUCKET_NAME`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, plus
**`MINIO_PORT=443`**, **`MINIO_USE_SSL=true`** and a pinned region — without an explicit region the
SDK does a bucket-region lookup on every presign that hangs ~135 s before failing. Dev also needs
**`MINIO_KEY_PREFIX=ozwdez`**: the bucket holds a nested copy of prod, so recorded keys sit one
segment deeper. The prefix is applied inside the backend; callers pass the recorded `s3Key`. Test
(`zdspnb`) and prod (`ozwdez`) keep keys at the bucket root and set no prefix.

**Downloads:** `GET /api/documents/:id/download` returns a 5-minute presigned URL, gated by the same
ACL as the metadata read. `:id` is the DEMI id or, for a DEMI-owned row, the Eagle id. One case differs: a public document's file also opens under a project
notification the caller cannot read, where the metadata read answers 404.

The URL says `attachment`; `?inline=1` makes a PDF or a PNG, JPEG, GIF or WebP image open in the
browser instead, and every other type stays a download. The JSON body's `inline` field says which one
this file got.

DEMI answers a `HEAD` on the same path itself and never redirects it, because the presigned URL is
signed for GET only. The answer is 200 with the file's `Content-Type`, `Content-Length` and
`Content-Disposition`, or the same 404 as GET.

HEAD also checks the store. If the store says the object is missing, HEAD returns 404. If the store
times out (3 seconds) or is down, HEAD answers from the document record; any other store error, such
as access denied, is a 500.

With both the Azure documents account and the NRS settings set, a download falls back to the other
store. It does so when the `STORAGE_BACKEND` store lacks the file or fails to answer, and answers 404
when neither holds it. With one store, only HEAD and a streamed inline view answer 404 for a missing file.

---

## CSV reports

Two eagle-api CSV reads have DEMI handlers. Rows and fields come from DEMI's own access rules, not
from eagle-api's role checks.

| Path | Handler | Replaces in eagle-api |
|---|---|---|
| `GET /commentperiods/:periodId/comments/export` (signed in) | `src/controllers/nosql/comment-export.js` `exportComments` | `GET /api/comment/export/{periodId}` |
| `GET /reports?type=bcgw` (public) | `src/controllers/report.js` `getReport` | `GET /api/reports?type=bcgw` |

**Comment export.** The caller's level picks the columns. Level 2 or lower (sysadmin, staff) gets
the staff columns. Any other level gets the proponent columns and only published comments. In both,
`Author` reads `Anonymous` on an anonymous comment, as in eagle-api. Rows are the comments the caller can
read, and each row goes through the field redactor first, so a hidden field is an empty cell.
Attachment links point at `/documents/:id/download` on the host the caller used, and list only
documents the caller can read. Text that starts with `=`, `+`, `-` or `@` gets a leading `'` so a
spreadsheet does not run it as a formula. `Pillar` is always empty: DEMI does not copy that field.

**BCGW report.** The feed of published projects for the BC Geographic Warehouse. It always reads
as an anonymous caller, so a signed-in caller gets the same file.

These parts match eagle-api's file:

- the header row and the column order
- the set of `Project GUID` values, one row per Eagle id
- the `Project GUID` cell wrapped in quotes

Other cells come from DEMI's merged fields, so a Track value wins over the raw Eagle one. Rows
sort by `Project GUID`, not in eagle-api's order.

Both responses are built whole, because the Functions host sends one buffered body.

---

## Project data model

Projects are a merge of two upstream sources, keyed by the Track project id:

- **`sources.track`** — EAO project attributes from EPIC.track (`epictrack-api`), authoritative.
- **`sources.eagle`** — legacy EAGLE portal records, which fill gaps Track does not carry.

Track wins and Eagle fills gaps, via an explicit field map rather than an object spread — a spread
overwrites with `undefined` and silently erases data. `src/merge/project.js` holds the rules and is
pure, because merge bugs are silent.

**Projects are never created from an ingest.** A row whose upstream id does not resolve to a project
already in the registry is dropped and counted, never given an invented parent. Auto-seeding them is
what produced 3,382 synthetic project rows in the old database.

---

## Deployment

**The environment model: Azure dev is a sandbox, test is staging, prod is prod** (decided
2026-08-10). Staging lives in `c4b0a8-test-rg` (subscription `c4b0a8-test`) as `demi-api-fc-test` plus
the `demiwebtest…` static-website storage account, deployed from `azure/main.test.bicepparam`.

`FRONTEND_STORAGE_ACCOUNT` has **no default and cannot be guessed** — the account name carries a
`uniqueString` suffix. Take it from the `frontendStorageAccountName` output of the newest
foundation deployment (`infra-fnd-<sha>-<hhmmss>`), because an application-only run emits it,
`frontendStaticSiteHostName` and `apimGatewayUrl` empty. The script aborts rather than inventing
one, and `all` therefore needs it too.

```bash
# API by hand (Flex publishes through config-zip; deploy-azure.sh is frontend-only):
BUILD_ID="$(git describe --tags --always)-$(date -u +%H%M%S)" python3 scripts/package-api.py . /tmp/api.zip
az functionapp deployment source config-zip -g c4b0a8-test-rg -n demi-api-fc-test --src /tmp/api.zip

FND=$(az deployment group list -g c4b0a8-test-rg \
  --query "[?starts_with(name, 'infra-fnd-') && properties.provisioningState=='Succeeded'] | sort_by(@, &properties.timestamp) | [-1].name" -o tsv)
FRONTEND_STORAGE_ACCOUNT=$(az deployment group show -g c4b0a8-test-rg -n "$FND" \
  --query properties.outputs.frontendStorageAccountName.value -o tsv) \
  ./scripts/deploy-azure.sh frontend c4b0a8-test-rg
```

Build the package from a checkout that already has `node_modules` installed — `ENABLE_ORYX_BUILD` is
`false`, so nothing installs dependencies on the Azure side.

Order matters when an infra deploy adds a setting that turns on a function, such as
`INTAKE_STORAGE_ACCOUNT` for `intakeScanSweep`. The function registers only when the API code
deploys again. After a successful apply, `infra.yaml` runs `scripts/check-api-functions.sh <env>`,
which warns and names the API workflow to re-run when a function is missing.

### Infrastructure deploy

`.github/workflows/infra.yaml` deploys `azure/main.bicep` with `azure/main.<env>.bicepparam`.

| Trigger | Environment | What runs |
|---|---|---|
| Pull request that touches `azure/**` (not `azure/search/**`) or the infra scripts | test | What-if, written to the job summary |
| Push to `main` | test | What-if and app settings check, then apply when the `test-infra` variable `INFRA_APPLY` is `true` |
| Manual run on `main` | test | What-if and app settings check, then apply |
| Manual run on a `v*` tag | prod | What-if and app settings check, then apply |

| Manual-run input | Default | Effect |
|---|---|---|
| `what-if-only` | `false` | Stops after the what-if |
| `foundation` | `false` | Deploys the foundation layer too |

```bash
# prod what-if, nothing is applied
gh workflow run infra.yaml --ref <tag> -f what-if-only=true

# prod apply
gh workflow run infra.yaml --ref <tag>
```

Before the apply, `scripts/infra-preflight.sh` checks that the vault holds every secret name the app
resolves and that the devbox key matches the live VM. It turns the extraction job off when the vault
lacks `extraction-job-api-key`, and it tells the deploy whether the devbox VM exists. An existing VM
is deployed without its OS disk type, so a deploy does not fail while the VM is starting or stopping.

After the apply, `scripts/infra-postdeploy.sh` checks that the Key Vault references resolve.

The application layer is the Function App, the secret sync, the availability test and the devbox.
A run also deploys the foundation when the `foundation` input is on, when no foundation deployment
has succeeded yet, or when a foundation file changed since the last one. Foundation files are
`azure/main.bicep`, the `main.*.bicepparam` files and these modules under `azure/modules/`:
`identity`, `key-vault`, `cosmos-nosql`, `cosmos-alerts`, `observability`, `audit-logs`, `foundry`,
`ai-search`, `search-existing`, `apim`, `static-site`, `document-storage`, `document-intake`,
`cost-budget`.

The workflow uses three GitHub environments. `test-infra-plan` runs pull-request what-ifs with an
identity that cannot apply. `test-infra` and `prod-infra` run the what-if and the apply; `prod-infra`
accepts only `v*` tags. Each of the three holds the variable `DEVBOX_SSH_PUBLIC_KEY`, a public key.

Anyone who can push a `v*` tag can apply prod. The repository admin sets two things in GitHub:

- required reviewers on the `prod-infra` environment
- a tag ruleset on `v*` that limits who creates those tags

`scripts/bootstrap-infra.sh` creates the identities, roles and federated credentials. A person with
rights to create identities on the resource group, and roles and role assignments on the resource
group and its subscription, runs it, with `gh` signed in. Each credential's subject is
the repository's OIDC subject prefix, read from GitHub, plus `:environment:<github environment>`.

The deploy identity's role cannot list storage, Cosmos,
search, Foundry or function keys, or API Management secrets.

The deploy identity grants and removes Azure role assignments only under a condition. The role must
be one the templates grant, and the principal one the templates grant roles to. The script reads
those principals from Azure, so rerun it after a deploy creates a new module identity.

On-upload malware scanning adds one exception. The first time it is turned on for an account,
Defender assigns the Defender Storage Malware Data Scanner role to the subscription's
`storageDataScanner` identity, on the deploy identity's behalf. The condition allows that role for
that identity only.

A role on the subscription gives the deploy identity `Microsoft.Security/datascanners/read` and
`write`. Without both, Azure accepts the setting and stores scanning as off. When the scanner does
not exist yet, the script says so; rerun it after scanning is first turned on in that subscription.

That condition does not cover Cosmos data-plane role assignments. The templates deploy them, so the
deploy identity can create one for any principal, itself included. The required reviewers on
`prod-infra` and the `v*` tag ruleset are the control for that.

On a new environment, deploy `azure/modules/identity.bicep` by hand before the first run.

An apply replaces each function app's whole app settings list, so it deletes any setting the
template does not name. Before the apply, `scripts/infra-appsettings-check.sh <env>` compares the
live setting names on `demi-api-fc-<env>`, `demi-pdf-title-<env>`, `demi-secret-rotator-<env>` and
`demi-secret-sync-<env>` with the names in their modules. It reads names only, never values.

A name that is live but not in the module fails the run, so nothing is applied. To clear it, add
the setting to the module's `appSettings` block, or remove it from the app. Pull requests skip the
check because the plan identity cannot list app settings.

The what-if summary does not show app settings. What-if does not evaluate a resource whose name or
condition depends on another resource in the same deployment. The summary lists it as Unsupported,
with its template expression and the reason.

These stay hand-run and are not in the workflow:
`azure/document-backup.<env>.bicepparam` (it writes a delete lock), `azure/ai-search.prod.bicepparam`
and `scripts/apply-cosmos-index.sh`.

### Prod infrastructure

`rg-demi-prod` in `c4b0a8-prod`, from `azure/main.prod.bicepparam`. It deploys no search service —
`demi-search-prod` already exists and also serves `eagle-search-api-prod`, so the template only
grants the DEMI identity Search Index Data Contributor on it and adds the shared private link it
needs to reach the new Cosmos account — and no Foundry account, no `wildfires` container and no
static site. The `boundaries` container IS deployed everywhere, empty in prod: it is reference data
that `GET /boundaries` and `GET /db/stats` read unconditionally.

That shared private link is created in `Pending`. **Approve it once after the apply** or every
indexer fails with a connectivity error, because `demi-cosmos-prod` is `publicNetworkAccess:
Disabled`:

```bash
az cosmosdb private-endpoint-connection list -g rg-demi-prod --account-name demi-cosmos-prod
az cosmosdb private-endpoint-connection approve --id <connection-id>
```

Approval opens the route but grants nothing: `demi-search-prod` runs its indexers as
`eagle-search-identity-prod`, so the template also gives that principal
(`existingSearchIndexerPrincipalId`) the Cosmos SQL Data Reader role. Without both, indexers get a
403 instead of a connection error.

The API is `demi-api-fc-prod` on its own FC1 plan — a Flex plan cannot be shared, so there is no
App Service plan to size or join. Data-plane work goes through `demi-devbox-prod`, the VM in the
landing-zone VNet; see "Running anything against the database".

Object-store credentials come from the `nr-object-store-credential` secret in `6cdc9e-prod`
(`user_account` / `password`). The credentials the app resolves by reference come from
`demi-kv-prod` — see "Secrets live in Key Vault" below.

Prod applies come from a manual `infra.yaml` run on a `v*` tag; see
[Infrastructure deploy](#infrastructure-deploy). Run it with `what-if-only=true` first and read the
summary before the apply.

### Cosmos indexing policy only

A change to one container's `indexingPolicy` in `azure/modules/cosmos-nosql.bicep` does not need a
foundation run (about 32 minutes on prod). `scripts/apply-cosmos-index.sh` applies just that
policy in about a minute.

```bash
# dry run: diff live against declared, apply nothing
./scripts/apply-cosmos-index.sh test documents
./scripts/apply-cosmos-index.sh prod documents

# apply, then re-read and check the live policy matches
./scripts/apply-cosmos-index.sh test documents --live
CONFIRM_PROD=yes ./scripts/apply-cosmos-index.sh prod documents --live

# print the declared policy only, no Azure login needed
./scripts/apply-cosmos-index.sh extract documents
```

It compiles `azure/modules/cosmos-nosql.bicep`, takes the named container's policy, and compares it
with the live one on `demi-cosmos-<env>`. It never changes throughput. Cosmos rebuilds the index in
the background after the update, so queries on a new path can scan until that finishes.

A dry run needs no `CONFIRM_PROD`, on prod too. `--live` refuses while `cosmos-nosql.bicep` has
uncommitted changes. Prod `--live` also needs `CONFIRM_PROD=yes`, a working `git fetch` of
`origin/main`, and a `cosmos-nosql.bicep` identical to the one on `origin/main`.

Dry run or not, it prints a warning when the declared policy drops indexing the live one has: a
removed included path, composite index or spatial index, a new excluded path, or `indexingMode:
none`. `--live` refuses a container that sets `analyticalStorageTtl` or `computedProperties`,
because `az cosmosdb sql container update` does not carry them over.

Exit codes: 0 no drift, or applied and confirmed; 1 failure, including a diff error and a live
policy that still differs after the update; 2 bad usage or refused; 3 dry run found drift.

It does not record a foundation deployment. The next `infra.yaml` run sees `cosmos-nosql.bicep`
changed since the last foundation run and deploys the foundation.

### Secrets live in Key Vault

`demi-kv-<env>` holds the credentials the API resolves at runtime as
`@Microsoft.KeyVault(SecretUri=...)`. The names it must hold:

| Secret | What it is | Where it is required | Action |
|---|---|---|---|
| `admin-api-key` | break-glass sysadmin credential | every environment | renew |
| `track-client-secret` | Keycloak client secret of the Track service account | every environment | renew |
| `role-sync-client-secret` | Keycloak client secret the team sync grants roles with | every environment | renew |
| `docling-api-key` | docling-serve key behind the `DOCLING_API_KEY` setting; no code sends it | every environment | renew; reissue by hand, date in `rotatorIssuerExpiry` |
| `minio-access-key` | object-store access key for the NRS store the corpus lives in | every environment | renew; reissue by hand, date in `rotatorIssuerExpiry` |
| `minio-secret-key` | object-store secret key paired with it | every environment | renew; reissue by hand, date in `rotatorIssuerExpiry` |
| `analytics-shared-header` | header APIM stamps on every analytics call, which that app demands | every environment | rotate |
| `analytics-audit-header` | second credential APIM stamps on `POST /analytics-machine/audit` alone | every environment | rotate |
| `notify-api-key` | function key eagle-notify accepts on `POST /api/events` | only where `notifyApiBase` is set | renew |
| `edge-secret` | value the eagle-edge Front Door rule set stamps as `X-Edge-Secret` | only where Front Door fronts the app | rotate |
| `apim-gateway-secret` | value APIM stamps as `X-Gateway-Secret`; written once through the ARM control plane, see `azure/modules/apim.bicep` | only where `deployApim` is true (both environments) | rotate |
| `access-gate-password` | password `POST /api/gate` accepts, gating the public site | only where the site runs a curtain; not prod | renew |
| `pdf-title-worker-api-key` | registry key the PDF title worker presents as `X-Api-Key` | only where `deployPdfTitleWorker` is true; see [PDF title worker](#pdf-title-worker) | renew; replace by hand before the key's own `expiresAt` |
| `eagle-sync-out-client-secret` | Keycloak client secret the Eagle sync-out consumer uses | only where `syncOutQueue` is set: test | renew |
| `core-client-secret` | Keycloak client secret of the CORE mines sync, issued by the MDS team | only where `coreSyncSchedule` is set: test | renew |
| `edge-ban-policy` | the edge ban policy JSON, config and not a credential | only where the ban timer runs | renew |
| `openshift-token-<env>` | ServiceAccount token the secret sync writes OpenShift Secrets with | `demi-kv-test` only; prod runs no sync | renew |
| `dev-openshift-token` | the same for `6cdc9e-dev`, which `demi-kv-test` also serves | `demi-kv-test` only | renew |
| any other secret with an expiry | | | renew |

**rotate** means the secret rotator mints a new value and hands it over without a gap, see
[Secret rotator](#secret-rotator). **renew** means the rotator writes the same value again as a new
version with a later expiry, so the policy and the `SecretNearExpiry` alert stay quiet. Renew does
not change the value, so for a secret that expires at its issuer it buys nothing; the Keycloak
secrets and the object-store keys are reissued at the issuer by hand.

The first eight are the required set, written down once in `requiredSecretNames` in
`azure/modules/key-vault.bicep`. The rest are optional per environment and are listed in that
environment's `optionalSecretNames` parameter, except `apim-gateway-secret`, which APIM reads and
neither list names. Naming one there says the vault holds it; an unnamed one leaves its app setting
empty, which is what a dark environment wants.

The two analytics headers are not read by the API app. APIM resolves them as Key Vault-backed named
values, so the gateway is no longer a second copy of them. eagle-analytics reads the same two
secrets from the vault itself, by `APIM_SHARED_HEADER_SECRET_URI` and `AUDIT_SHARED_HEADER_SECRET_URI`,
and accepts both the latest version and the `-standby` secret beside it. The rotator moves them
(see [Secret rotator](#secret-rotator)); neither side is recycled.

**First values are set by hand, from the devbox, and never through git, a workflow input or a
template parameter.** The Bicep has no parameter carrying a secret value, so an infrastructure
deploy cannot blank a live credential. The four rotated secrets need only that first version; the
rotator takes it from there. For any other secret, a new value is the same command as the first
write: a new version, then recycle the app (`stop` then `start` — `restart` does not re-read a
reference).

```bash
# on demi-devbox-<env>, which runs as demi-identity-<env>
az keyvault secret set --vault-name demi-kv-<env> --name admin-api-key --value '<value>'
az keyvault secret list --vault-name demi-kv-<env> -o table
```

The same list from anywhere else answers `ForbiddenByConnection`, owner or not: landing-zone policy
`Deny-PublicPaaSEndpoints` forces `publicNetworkAccess: Disabled`, so the only route in is the
vault's private endpoint. That failure is the control, not a problem to route around — it is also
why `peSubnetId` has no default in `azure/modules/key-vault.bicep`.

`scripts/infra-preflight.sh` checks the live vault against the expected names before `infra.yaml`
deploys anything. It refuses when one is missing, because a reference to a secret nobody set
resolves to nothing and reports no error.

Landing-zone policy refuses a secret write without an expiry date. Key Vault sends a
`SecretNearExpiry` event 30 days before that date. The subscription `secret-near-expiry` on the
Event Grid system topic `evgt-demi-kv-<env>` turns each event into an Azure Monitor alert that mails
the `demi-alerts-<env>` action group.

The topic and the subscription live in `azure/modules/key-vault.bicep`. The rotator starts at 40
days, so this alert fires only for a secret the rotator did not handle: it has no expiry, it is not
enabled, or the rotator is off or failing. To clear it, set a new version of the secret with a
later `exp`.

### Secret rotator

Four secrets rotate on their own, in test and prod: `edge-secret`, `apim-gateway-secret`,
`analytics-shared-header` and `analytics-audit-header`. The Function app `demi-secret-rotator-<env>`
does it. Its timer `secretRotatorHourly` runs at the top of every hour (`0 0 * * * *`). Code:
`src/secret-rotator/`. Infrastructure: `azure/modules/secret-rotator.bicep`. It never deletes a
secret and never logs a value.

It runs as `demi-rotator-identity-<env>`, which holds Key Vault Secrets Officer on `demi-kv-<env>`
(granted in bicep) and CDN Profile Contributor on the eagle-edge rule sets `rulesdemi`, `rulesapi`
and `rulesdemidocs` (granted by eagle-edge from its `rotatorPrincipalId` parameter).

| Secret | Who sends it | Probe after a change |
|---|---|---|
| `edge-secret` | Front Door. The rotator writes the value into the `stampedgesecret` rule of each rule set | `demi-edge`: `GET /demi/api/health/trust` answers `edge: true` |
| `apim-gateway-secret` | APIM named value, which APIM re-reads from the vault within 4 hours | `demi-gateway`: the same route answers `gateway: true` |
| `analytics-shared-header` | APIM named value | `analytics`: `POST` to `/analytics/events` answers anything but 401 |
| `analytics-audit-header` | APIM named value | `none` |

Each one has a companion secret `<name>-standby`. The state of a rotation sits in tags on the latest
standby version: `rotation-stage`, `rotation-at`, `rotation-attempts`, and `rotation-patched-at`
once Front Door was patched. Below, O is the old value and N the new one. Every new version expires
in 89 days and keeps the content type of the one it replaces (`text/plain` when it had none).

1. **Mint.** Starts when the latest `<name>` has no expiry or expires within 40 days, and the probe
   passes. Standby becomes N, 32 random bytes. The checkers now accept O and N.
2. **Promote.** At least 30 minutes after mint. Standby becomes O, then `<name>` becomes N.
3. **Retire.** Standby becomes N, so only N is accepted. APIM secrets wait at least 6 hours after
   promote. For `edge-secret`, at least 10 minutes after promote the rotator patches the
   `stampedgesecret` rule in every rule set listed in `rotatorEdgeRuleIds`. A `409` from Front Door
   is retried on the next run. Retire waits until every rule reads back `Succeeded` with N, 45
   minutes have passed since the last patch, and the probe passes.
4. **Verify.** At least 10 minutes after retire the rotator runs the probe again. On success the
   stage is `verified`. On failure it puts O back in standby, logs `FAILED`, and tries the retire
   again after 24 hours. After 2 attempts the stage is `failed`: both values stay accepted and
   `FAILED` is logged on every run until someone fixes it by hand.

A mint whose probe fails does not happen and logs `FAILED`. An `edge-secret` retire still waiting
after 24 hours logs `FAILED`.

**The checkers.** `demi-api` and eagle-analytics read `<name>` and `<name>-standby` from the vault
themselves, every 5 minutes: `EDGE_SECRET_URI` and `APIM_GATEWAY_SECRET_URI` on the API,
`APIM_SHARED_HEADER_SECRET_URI` and `AUDIT_SHARED_HEADER_SECRET_URI` on eagle-analytics. They keep
the read before the latest one for 5 more minutes, so a retired value stops working within about 10
minutes. The value of the app setting counts only until the first read succeeds. A failed read
keeps the last good values and logs a warning. App Service caches a Key Vault reference for up to
24 hours, which is why the apps read the vault directly. Nothing is stopped or started.

`GET /demi/api/health/trust` is public. It returns `{ "edge": bool, "gateway": bool }`: whether
the request's `X-Edge-Secret` and `X-Gateway-Secret` match what the checkers accept now. The
rotator calls it through Front Door, three tries 20 seconds apart.

**Renew.** With `rotatorRenew` true, every other enabled secret with an expiry within 40 days gets
a new version with the same value, an expiry 89 days out, and the same content type and tags. It
skips `-standby` secrets, secrets with no expiry, disabled ones, and any that changed since the
rotator listed them. The OpenShift sync compares values, so a renewed secret writes and restarts
nothing there.

**Issuer expiry.** `rotatorIssuerExpiry` is a comma list of `name=YYYY-MM-DD` for secrets whose real
value expires at the issuer: the object-store keys and the docling key. Neither param file sets it
yet. Within 30 days of a date the rotator logs `[secret-rotator] issuer-expiry <name> on <date>`
on every run, and the failed alert fires. Reissue the key at the issuer by hand, set a new version
in the vault, and move the date.

**Settings.** All of them are bicep parameters in `azure/main.<env>.bicepparam`:

| Parameter | App setting | Holds |
|---|---|---|
| `rotatorTargets` | `ROTATED_SECRETS` | `name:stamper:probe`, comma separated. Stamper is `frontdoor` or `apim` |
| `rotatorRenew` | `RENEW` | `true` turns renew on |
| `rotatorEdgeRuleIds` | `EDGE_RULE_IDS` | the `stampedgesecret` rule id in each of `rulesdemi`, `rulesapi` and `rulesdemidocs`. A rule left out keeps stamping O |
| `rotatorProbeDemiUrl` | `PROBE_DEMI_URL` | the public `/demi/api/health/trust` URL |
| `rotatorProbeAnalyticsUrl` | `PROBE_ANALYTICS_URL` | the public `/analytics/events` URL |
| `rotatorIssuerExpiry` | `ISSUER_EXPIRY` | issuer dates, above |

**Kill switch.** An empty `rotatorTargets` and `rotatorRenew = false` stop all rotation and
renewal; the app still runs and logs `run finished`. Redeploy infrastructure to apply it. The
prod deploy workflow does not roll the rotator back with the API: its rollback is this switch.

**Rotating early.** Only the rotator should write a new version of the four. Stampers and checkers
switch in a fixed order, and a value written by hand skips it. To rotate sooner, move the `exp` of
the latest version of `<name>` to a date within 40 days; the next hourly run mints. It cannot start
while the secret is mid-rotation.

**Deploying.** `.github/workflows/azure-deploy-staging-secret-rotator.yaml` deploys test on a push
to main that touches `src/secret-rotator/` or the two files `scripts/package-secret-sync.sh` copies
in beside it. The `deploy-secret-rotator` job of `azure-deploy-prod.yaml` deploys prod from the tag,
after the API, and skips when the tag has no `src/secret-rotator`. Both wait until
`secretRotatorHourly` is registered. Until `demi-cicd-<env>` holds Website Contributor on
`demi-secret-rotator-<env>`, granted by hand after the first infrastructure deploy, the workflow
skips with a notice. Alerts: `demi-secret-rotator-failed-<env>` and
`demi-secret-rotator-silent-<env>`, see [Alerts](#alerts).

### OpenShift secret sync

Some of the same credentials are also needed by workloads in OpenShift, which cannot read the vault
itself: the cluster cannot federate to Entra, and the vault answers only inside the VNet. So a
second Function app, `demi-secret-sync-<env>`, copies them out. It reads mapped secrets from the
vault, writes each one into the OpenShift Secret that consumes it, and stamps the pod template of
every workload that reads it so the pods pick up the new value.

**Test only.** `demi-secret-sync-test` is the one sync app, and it owns `6cdc9e-dev` and
`6cdc9e-test`. There is no prod sync app: the prod spoke has no route table and policy forbids
creating one, so an app there could not reach the OpenShift API on 6443. Prod OpenShift secrets
stay in OpenShift and are set by hand; `demi-kv-prod` holds only what Azure itself reads, through
Key Vault references from `demi-api-fc-prod`. `deploySecretSync` in `azure/main.prod.bicepparam` is
false, so a prod infrastructure deploy creates no sync app.

- Code: `src/secret-sync/`. Infrastructure: `azure/modules/secret-sync.bicep`. OpenShift RBAC:
  `openshift/secret-sync/`.
- The app routes ALL outbound traffic through the VNet (`outboundVnetRouting.allTraffic: true`), not
  just vault traffic. Its subnet also needs the landing-zone route table `openshift-public-endpoint`
  attached, or hub BGP routes swallow the OpenShift API's public range (`142.34.0.0/16`) and port
  6443 is dropped: `az network vnet subnet update -g c4b0a8-<env>-networking --vnet-name
  c4b0a8-<env>-vwan-spoke -n snet-demi-func-fc1-<env> --route-table openshift-public-endpoint`. Done
  on test 2026-09-11.
- Triggers: an Event Grid subscription on the vault (`SecretNewVersionCreated`, filtered to mapped
  names) and a daily timer at 06:00 UTC for drift. Both run the same reconcile.
- A run that finds nothing changed writes nothing and restarts nothing.
- A write overwrites the mapped keys and leaves every other key of that Secret as it is, so a key
  set by hand or by a Helm release is neither deleted nor treated as drift.
- A mapped secret missing or empty in the vault leaves the live OpenShift Secret untouched and
  fails the run, so a rotation half-done never lands as a Secret with a key deleted.
- It overwrites values, it never creates objects. The cluster Role grants `update` on the named
  Secrets and no `create`, because an unnamed `create` would let the ServiceAccount mint a Secret
  of any type, a service-account token for another account included. A mapped Secret the namespace
  does not have is logged and counted missing, and fails the run the same way.
- `SYNC_NAMESPACES` on the app is what decides which namespaces it writes to, and the app can only
  reach what its token opens: it holds no prod token.

**The mapping file** is `src/secret-sync/mapping.json`. It holds names only, never values, and dev
and test entries only. Each entry names one key: which vault secret feeds which key of which
OpenShift Secret, and which Deployments and CronJobs to roll when it changes.

An OpenShift Secret with several keys is several entries merged into one Secret object.
`eagle-api-mongodb` has five keys in dev and `rproxy-basic-auth` has four in dev.
Dev names carry a `dev-` prefix because `demi-kv-test` is the nonprod vault and serves both nonprod
namespaces.

**To add a secret**:

1. Set the value in the vault from the devbox
   (`az keyvault secret set --vault-name demi-kv-test --name <name> --value '<value>'`).
2. Create the OpenShift Secret once by hand if the namespace does not have it
   (`oc create secret generic <name> --from-literal=<key>=placeholder -n <ns>`). The first run
   overwrites the placeholder.
3. Add the Secret name, and any workload it rolls, to the matching
   `openshift/secret-sync/rbac-<env>.yaml`. Apply that file before the mapping merges, or the sync
   gets 403. The apply steps are in `openshift/secret-sync/README.md`.
4. Add one line per key to `mapping.json` and merge. The staging workflow deploys it on push to
   main, and the next event or daily run writes it.

**To force a run**: create a new version of any mapped secret, or run the timer by hand from the
portal (`demi-secret-sync-test` → Functions → `secretSyncDaily` → Code + Test → Run). The run logs
one line with its counts: `checked`, `updated`, `restarted`, `missing`.

**To disable it**: stop the function app
(`az functionapp stop -g <rg> -n demi-secret-sync-test`). Nothing else depends on it running — the
secrets it last wrote stay where they are, and deploys bind them by name.

### PDF title worker

`demi-pdf-title-<env>` is a third Function app, a Python timer app on Flex Consumption. On the
schedule in `PDF_TITLE_SCHEDULE` it runs `pdf-title/run.py`, which takes PDFs without a title from
the API's work list and sets one. It is a dry run, listing the work and writing nothing, unless
`PDF_TITLE_LIVE` is `true`.

The worker runs on test and prod. `azure/main.test.bicepparam` sets `pdfTitleLive = true`.
`azure/main.prod.bicepparam` keeps it `false` during the document store move, so the worker there
lists work and writes nothing.

- Code: `pdf-title/`. Infrastructure: `azure/modules/pdf-title-worker.bicep`. Workflows:
  `.github/workflows/azure-deploy-staging-pdf-title.yaml` for test, and the `deploy-pdf-title` job
  in `.github/workflows/azure-deploy-prod.yaml` for prod.
- It has its own identity, `demi-pdf-title-identity-<env>`, not `demi-identity-<env>`. The identity
  reads one vault secret and its own host storage, and nothing else.
- It calls the API Function app directly at `DEMI_API_URL`, not through APIM, with
  `DEMI_API_KEY` as `X-Api-Key`. `DEMI_API_KEY` is a Key Vault reference to
  `pdf-title-worker-api-key`.
- Other settings: `PDF_TITLE_MAX_ROWS` (rows per run), `PDF_TITLE_MAX_MINUTES` (after this many
  minutes a run starts no new row; must be set and below 15), `PDF_TITLE_CONCURRENCY`. The bicep
  parameters are `pdfTitleLive`, `pdfTitleMaxRows`, `pdfTitleMaxMinutes` and `pdfTitleSchedule`.

Backup gate: the API refuses every lease until `backupAccountName` is set for that environment
(app setting `BACKUP_ACCOUNT`). Even then it grants a lease only when the document's original is in
the `originals` container (`backupContainerName`, app setting `BACKUP_CONTAINER`), in Archive tier,
with matching size and MD5. Test and prod both set it.

Two API timers copy missing originals into that container:

| Timer | Setting | Test and prod | Reads |
|---|---|---|---|
| `backupSweep` | `BACKUP_SWEEP_SCHEDULE` | `0 */5 * * * *` | rows changed in the last 2 hours |
| `backupSweepFull` | `BACKUP_SWEEP_FULL_SCHEDULE` | `0 30 3 * * *` | every row with an `s3Key` |

- The sweep reads rows with system access, which never opens sealed rows. Sealed documents are
  not backed up by the sweep. The operator copy in `src/scripts/backup-originals.js` covers them.
- A row is held, not copied, when its title record for its current file is `titled` or
  `needs-review`, or when a lease or an in-flight write exists. The stored file may carry a title.
  Held files count as `held` and are logged as an error.
- The sweep refuses to run unless `STORAGE_BACKEND=azure`, or `STORAGE_BACKEND=minio` with an empty
  `MINIO_KEY_PREFIX`. With `azure` it reads the documents container, `AZURE_STORAGE_CONTAINER`.
- Each run has a time budget: 4 minutes for `backupSweep`, 25 minutes for `backupSweepFull`. Past
  the budget a run starts no new copy. The files it did not reach count as `deferred`.
- The bicep parameters are `backupSweepSchedule` and `backupSweepFullSchedule`. An empty
  `backupSweepSchedule` turns both timers off and attaches no sweep identity.
- The timers write as `eagle-backup-sweep-<env>`, attached to the API app as a second identity.
  `BACKUP_CLIENT_ID` holds its client id and is used for blob calls only. `AZURE_CLIENT_ID` stays
  `demi-identity-<env>`.
- That identity holds Storage Blob Data Contributor on `originals` only, with a condition that
  denies blob delete. `azure/modules/document-backup.bicep` creates it, so deploy that module
  before `main.bicep` sets the schedule.
- A refused lease with reason `no-backup` is retried after 1 hour. Other reasons wait 24 hours.
- Alert `demi-backup-sweep-<env>` fires when a `[backup-sweep]` summary line has `failed` above 0,
  or when no summary line arrives for 3 hours.

Two more API timers keep the NRS bucket and the Azure documents container in step, copying in both
directions:

| Timer | Setting | Test and prod | Reads |
|---|---|---|---|
| `storeSync` | `STORE_SYNC_SCHEDULE` | `0 */5 * * * *` | keys of rows changed in the last 2 hours |
| `storeSyncFull` | `STORE_SYNC_FULL_SCHEDULE` | `0 30 2 * * *` | every key in either store or in the sync-state container |

- A timer is registered only when its setting is non-empty. Schedules run in UTC.
- The bicep parameters are `storeSyncSchedule` and `storeSyncFullSchedule`. Both are set only where
  `deployDocumentStorage` is true. An empty `storeSyncSchedule` turns both timers off.
- Alert `demi-store-sync-<env>` (see [Alerts](#alerts)) is off until `deployStoreSyncAlert` is
  true. Set it in an environment only after that environment logs its first full pass.
- The job needs `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_CONTAINER`, `STORE_SYNC_STATE_CONTAINER` and
  an empty `MINIO_KEY_PREFIX`, plus the `MINIO_*` settings for the NRS bucket. Without them each
  run logs an error and does nothing.
- The sync-state container holds one zero-byte record per key. The record, not a clock, says which
  side changed since the last pass. A key that changed on both sides is not copied and is logged as
  a conflict.
- A key missing on one side is copied there. A delete follows only when a record shows the key was
  synced before.
- An original removed from Azure is not deleted from NRS while a document row names its key, sealed
  and deleted-flag rows included. The pass copies it back to Azure.
- An original DEMI wrote that no row names is deleted from NRS once it is gone from Azure, at most 5
  in a pass. The rest count as `failed`.
- A backup key removed from Azure is deleted from NRS, and one removed from NRS is deleted from
  Azure. Any other key removed from NRS stays in Azure and counts as `nrsDeleted`.
- A pass ends as `failed` when the documents or sync-state container does not exist.
- Keys under `zips/` and `DO_NOT_DELETE_restic_backup/` are skipped.
- Each run has a time budget: 4 minutes for `storeSync`, 25 minutes for `storeSyncFull`. The keys
  it did not reach count as `deferred`.
- Each run logs a `[store-sync]` summary line with `originalsRemoved=<n>`, ending in `failed=<n>`.

**To enable it in an environment**, in that environment's param file:

1. Set `deployPdfTitleWorker = true`. `apiFlexSubnetId` must also be set, because the worker reads
   the API host from the Flex API module.
2. Add `pdf-title-worker-api-key` to `optionalSecretNames`. `scripts/infra-preflight.sh` refuses
   to deploy until the vault holds the secret, and the app is created only when the flag, the secret and
   `apiFlexSubnetId` are all set.
3. Mint the key (below) and put its key id in `pdfTitleWorkerPrincipals`. Until then the API
   refuses the worker on every route.
4. Apply it through `infra.yaml` (see [Infrastructure deploy](#infrastructure-deploy)).
5. Grant `demi-cicd-test` Website Contributor on the new app (see
   the RBAC row in the CI identity table under Deployment), so the workflow can deploy it.

**To mint the key**, from the devbox, as a caller that holds `sysadmin`. The key has the role
`demi-service-write`, `allowWrite: true` and no project scope. The plaintext goes straight into the
vault and is never printed:

```bash
curl -sS -X POST "$DEMI_API/admin/api-keys" -H "X-Api-Key: $DEMI_KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"pdf-title-worker <env>","roles":["demi-service-write"],"allowWrite":true}' \
  | jq -j .key \
  | az keyvault secret set --vault-name demi-kv-<env> --name pdf-title-worker-api-key \
      --file /dev/stdin --encoding utf-8 --content-type text/plain \
      --expires "$(date -u -d '+89 days' +%Y-%m-%dT%H:%M:%SZ)" \
      --query attributes.enabled -o tsv
```

The landing-zone policy `Enforce-GR-KeyVault` refuses a secret with no content type or no expiry
date, so the command sets both.

The key must be stored without a trailing newline, which `jq -j` guarantees; a newline in the
secret breaks the worker's `X-Api-Key` header.

Read the key's id from `GET /admin/api-keys`; it is the value for `pdfTitleWorkerPrincipals`. To
check the secret, use `--query attributes.enabled`. Never use `--query value`: it prints the key.

**To rotate the key**, before its `expiresAt`, 90 days after it was minted unless the mint set
another date. The secret rotator only renews the vault copy; it cannot replace the key itself:

1. Mint a new key as above. `az keyvault secret set` writes a new version of the same secret.
2. In `pdfTitleWorkerPrincipals`, list both key ids, comma-separated.
3. Apply it through `infra.yaml` (see [Infrastructure deploy](#infrastructure-deploy)).
4. Recycle the app so it reads the new version: `az functionapp stop`, then `start`
   (`restart` does not re-read a reference).
5. Check that the next run succeeds, then revoke the old key with
   `DELETE /admin/api-keys/<old id>`.
6. Remove the old id from `pdfTitleWorkerPrincipals` and deploy again.

**To stop it**: either stop the app
(`az functionapp stop -g <rg> -n demi-pdf-title-<env>`), or set `pdfTitleLive = false` and deploy
infrastructure, which turns the next runs into dry runs. A run killed part way is safe: the next
run sweeps what it left.

**The deploy workflow** pushes the code on a push to main that touches `pdf-title/`. It first asks
Azure for the app. If the app does not exist, or CI does not hold Website Contributor on it, the
workflow prints a notice and skips the deploy instead of failing. Any other error fails the run.
After a deploy it waits until the function `pdf_title_run` is registered.

In prod the same steps run as the `deploy-pdf-title` job of the prod deploy workflow, after the API
job, from the tag being deployed. It also skips when that tag has no `pdf-title/function_app.py`.
The prod rollback job redeploys the API only, never the worker.

### `demi-frontend-test` is gone — decommissioned 2026-08-15

The App Service and the B1 plan it shared with eagle-public's preview were deleted once the Front
Door endpoint was verified in a browser. Two things from that generalise, and one is repo-specific:

- **Deleting a module stops ARM *managing* a resource; it does not delete it.** `what-if` reports
  the orphan as `Ignore` and it keeps running and billing. Complete-mode would remove it and is
  **not** an option here — it deletes everything in `c4b0a8-test-rg` absent from the template,
  Cosmos and AI Search included. Orphans go by hand or not at all.
- **Take the origin out of `frontendHostNames` before deleting the host.** An `*.azurewebsites.net`
  name returns to Azure's global pool on deletion, so an entry left in `CORS_ORIGIN` is a
  cross-origin position against `demi-api-fc-test` that someone else can register.
- `demi-api-fc-test` runs on its own plan `demi-plan-fc-test`. Check plan tenancy before any
  deletion here, because plan names differ by one token.

### Three manual steps the templates cannot do

Do these once per environment, in this order, or the frontend is a set of blobs nobody can reach.

Two things that used to be on this list are now automatic, and are recorded here only so nobody
re-adds them. `frontendUploaderPrincipalId` is **set** in `azure/main.test.bicepparam`
(`39682a03-…`, the object id of `demi-cicd-test` — not its client id), so `static-site.bicep`
assigns the CI identity both roles it needs. And **static website hosting is enabled by
`scripts/deploy-azure.sh frontend` on every deploy**, idempotently:

```bash
az storage blob service-properties update --account-name <frontendStorageAccountName> \
  --auth-mode login --static-website --index-document index.html --404-document index.html
```

Both documents are `index.html` because this is an SPA; skip it and every blob uploads fine while
the site 404s. That is a *service-properties* write, so it needs **Storage Account Contributor**,
which Blob Data Contributor does not imply — `static-site.bicep` now assigns it alongside the data
role. Handing CI a role carrying `listKeys` is only acceptable because the account sets
`allowSharedKeyAccess: false`, which makes those keys unusable; do not re-enable shared keys
without revisiting that grant. A missing grant fails the first step of
`scripts/deploy-azure.sh frontend` with a 403, before the build.

1. **Give eagle-search the origin hostname.** `main.bicep` outputs `frontendStaticSiteHostName`
   (`demiweb….z13.web.core.windows.net`) from a foundation run only; an application-only run
   emits it empty. It goes into eagle-search's `demiFrontendWebHostName`
   parameter, which is what adds DEMI's route to the shared Front Door profile.

2. **Add the AFD hostname to `frontendHostNames` BEFORE publishing the frontend to it.** An AFD
   endpoint is `<name>-<hash>.<zone>.azurefd.net` and **Azure assigns both the hash and the zone
   code**, so it cannot be composed, guessed or written ahead of the deployment. Take it from
   eagle-search's `edgeEndpointHostNames` output, append it to `frontendHostNames` in
   `azure/main.test.bicepparam`, and redeploy this template. That is what sets `CORS_ORIGIN` on
   `demi-api-fc-test`, and it also sets the Flex app's own platform CORS — **both layers, and the
   platform one answers the preflight first**, so neither alone is enough.

   The parameter is an ARRAY because a cutover has two frontends at once. A frontend published to an
   unlisted origin loads, then every request fails with *"No 'Access-Control-Allow-Origin' header
   is present"*, and neither deployment reports a problem. **List the new origin first, publish
   second, drop the old origin last.**

   An empty array sets `CORS_ORIGIN` to an empty string, which allows no browser origin. Prod uses
   it because no DEMI frontend calls the prod API cross-origin. Only an unset `CORS_ORIGIN`, as in
   local dev, falls back to `http://localhost:4200`.

3. **Register the AFD hostname with Keycloak, before decommissioning the old App Service.**
   Nothing fails loudly enough to point at this step. `registry-state.service.ts` derives both
   `redirectUri` and `silentCheckSsoRedirectUri` from `window.location.origin`, so a new hostname
   changes both. The client's registered URIs are **exact-host patterns**, so an unregistered host
   gets `400 Invalid parameter: redirect_uri` from the authorize endpoint, even with CORS correct.

   **This does not need another team.** `scripts/keycloak-add-redirect.sh <origin>` reads the
   client with the `demi-keycloak-admin` credentials in `6cdc9e-<env>`, appends to `redirectUris`
   and `webOrigins`, and PUTs the whole object back. Appending to what it just read is the only
   safe shape, because the admin API replaces each array it is given.

   You need an `oc` context that can read that secret. The script uses the `github-cicd` service
   account context by default; set `OC_CONTEXT` to use another, for example `OC_CONTEXT=epic-test`.
   `KC_ADMIN_SECRET` names a different secret, and `KC_URL_OVERRIDE` replaces its token host.

   The script targets client `eagle-admin-console` in realm `eao-epic` on test Keycloak. Set
   `KC_CLIENT_ID` for another client and `ENV=prod` for prod Keycloak; the realm stays `eao-epic`.
   Pass `--dry-run` anywhere on the command line to see the change without writing it.

   The script adds:

   - Valid Redirect URIs: `https://<afd-endpoint>/*` — covers both `/` and `/silent-check-sso.html`
   - Web Origins: `https://<afd-endpoint>` — the token and userinfo XHRs are checked against this

   **Remove any `demi-frontend-<env>.azurewebsites.net` entries by hand** in the Keycloak admin
   console; the script only adds. That name is back in Azure's global pool, so a redirect URI on it
   points at whoever claims it next.

   Failure signature if this is skipped: clicking Log In lands on Keycloak's
   `Invalid parameter: redirect_uri` error page. Worse, once a user has `isLoggedIn` set on the new
   origin the same rejection happens inside the hidden silent-SSO iframe, where it is invisible —
   the `Promise.race` times out after 5s and the app settles into public mode showing no staff-only
   data, with nothing in the console but a blocked navigation.

### Two accepted ceilings

- **The `$web` endpoint stays publicly reachable, so Front Door can be bypassed.** Accepted; the
  reasoning lives once in `eagle-search`'s README, which owns the Front Door profile and both
  storage accounts. The copy that used to be here had already drifted from it.
- **Nothing in front of the frontend authenticates.** `$web` is anonymous by definition, and an AFD
  rule-set rule can only rewrite and set headers — no action challenges a request for credentials.
  DEMI's own Keycloak login still gates staff data, since it is in the app, but the shell is open to
  anyone with the hostname. Note that login is not automatically carried over: the new origin has to
  be registered on the Keycloak client first — step 3 above. The upgrade that keeps this SKU is a **WAF custom rule** on the endpoint (match +
  Block, e.g. an IP CIDR); Standard supports custom rules, and only *managed* rule sets are
  Premium-only.

**CI deploys staging on every push to `main`.** It runs the same script — the
workflow installs dependencies, logs in, and calls `./scripts/deploy-azure.sh`, so CI and a manual
deploy cannot drift.

The frontend and the API are **separate workflows with separate triggers**, so a change to one does
not redeploy the other:

| Workflow | Deploys | Fires on a push to `main` touching |
|---|---|---|
| `azure-deploy-staging-frontend.yaml` | `$web` on the static-website storage account (repo variable `AZURE_FRONTEND_STORAGE_ACCOUNT`) | `frontend/**` |
| `azure-deploy-staging-api.yaml` | `demi-api-fc-test` | `src/**`, `api/**`, `index.js`, `host.json`, `package.json`, `yarn.lock`, `frontend/public/assets/geojson/**`, `azure/search/data-checks.json`, `azure/search/{indexes,indexers,datasources}/**` |
| `azure-deploy-staging-pdf-title.yaml` | `demi-pdf-title-test`, when it exists (see [PDF title worker](#pdf-title-worker)) | `pdf-title/**` except tests, `scripts/package-pdf-title.sh` |
| `azure-deploy-staging-secret-rotator.yaml` | `demi-secret-rotator-test`, when it exists | `src/secret-rotator/**`, `src/secret-sync/logger.js`, `src/utils/azure-credential.js`, `scripts/package-secret-sync.sh` |
| `azure-deploy-staging-secret-sync.yaml` | `demi-secret-sync-test` | `src/secret-sync/**`, `src/utils/**`, `src/config.js`, `scripts/package-secret-sync.sh` |
| `draft-release.yaml` | nothing — mints the tag and draft release for the same push (see [Releases](#releases)) | *any path* |

**The five staging workflows stay separate, and `draft-release.yaml` is a sixth.** Folding the deploys
into one "Deploy to Test" was considered and rejected: they have different path filters, different
concurrency groups, different Node versions, different Azure targets under different RBAC (Website
Contributor on a Function App vs Storage Blob Data Contributor on `$web`), and only the frontend
rewrites `env.js`. One workflow would have to re-derive "did the frontend change?" at runtime to keep
the current behaviour, which is the coupling the 2026-08-05 split removed. Tagging is the one thing
that must happen once per push regardless of paths, so it lives in the workflow that has no path
filter.

All six also accept `workflow_dispatch`. The API's paths mirror `scripts/package-api.py`, which decides
what actually ships. A test checks the script's re-include sets against these paths, but not a
new top-level directory that ships by default.

That script re-includes `frontend/public/assets/geojson/**` for the boundary seeder, and
`azure/search/data-checks.json` and `azure/search/{indexes,indexers,datasources}/**` for the search
code, because each is read at runtime. The geojson path sits under `frontend/`, so it fires both
workflows.

GitHub Actions authenticates as the user-assigned managed identity **`demi-cicd-test`** through a
federated credential, with no client secret anywhere:

| | |
|---|---|
| Identity | `demi-cicd-test`, in `c4b0a8-test-rg` |
| Federated credential | issuer `https://token.actions.githubusercontent.com`, subject `repo:digitalspace/eagle-demi:environment:test`, audience `api://AzureADTokenExchange` |
| RBAC | Website Contributor on `demi-api-fc-test`, `demi-pdf-title-test`, `demi-secret-sync-test` and `demi-secret-rotator-test`, each granted **individually** by hand, outside bicep (`demi-pdf-title-test` exists only once `deployPdfTitleWorker` is true), plus Storage Blob Data Contributor (publish the bundle) **and** Storage Account Contributor (enable static website hosting) on the static-website account — both assigned by `static-site.bicep` from `frontendUploaderPrincipalId`. Nothing at resource-group scope. Website Contributor gives nothing at all on a storage account, and the data role alone cannot turn `$web` on |
| Config | All four values live on the **`test` GitHub environment**, nothing at repo scope and nothing hardcoded: secrets `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`; variables `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` |

For a new Function app the order is: an `infra.yaml` apply creates it, then grant
`demi-cicd-<env>` Website Contributor on it, then its staging workflow deploys it. Until both are
done, the pdf-title and secret rotator workflows skip with a notice.

**Declaring `environment: test` changes the OIDC subject claim, and that is the trap.** With an
environment the claim becomes `repo:digitalspace/eagle-demi:environment:test` rather than
`repo:digitalspace/eagle-demi:ref:refs/heads/main`. The subject is the whole contract; it is not
derived from anything the workflow can set. Rename the environment, or delete the `gh-env-test`
federated credential, and Azure Login fails with `AADSTS700213: No matching federated identity
record found for presented assertion subject` — so always create the credential for the new subject
before renaming, prove a deploy green, and only then remove the old one. (The dev-era `demi-cicd-dev`
identity and its `gh-main`/`gh-env-staging` credentials go away with the dev teardown.)

**A managed identity, deliberately, not an app registration.** A UAMI carries federated credentials
just as an Entra application does, but creating and configuring one is pure ARM. The app-registration
route needs Microsoft Graph to create the service principal and the credential, and conditional
access blocks Graph here — browser sign-in has no browser on a server, and device-code flow is denied
tenant-wide. The landing zone points the same way: managed identity first, app registration only for
human sign-in, multi-tenant or M365 integration, and by request rather than self-service.

`demi-cicd-test` is separate from the runtime identity `demi-identity-test` on purpose. The runtime
identity holds Cosmos Data Contributor, Search Index Data Contributor and OpenAI User; a federated
credential on it would let any workflow on `main`, in a **public** repo, mint a token with full
database access.

The script carries no credential of its own — `az account get-access-token` returns a token for
whatever principal the CLI session holds, a human locally and the managed identity in CI. Its
`preflight_identity` prints that principal and refuses to run under `GITHUB_ACTIONS` as anything but
a service principal, so a deploy authenticated as a person fails instead of proceeding.

**`.github/workflows/azure-deploy-prod.yaml` deploys prod.** It runs on `workflow_dispatch` only,
takes a `version`, and checks out `refs/tags/<version>`: a tag verified on staging, never a branch.
Every Azure job declares `environment: prod`, which produces the OIDC subject
`repo:digitalspace/eagle-demi:environment:prod`; renaming the environment breaks the federated
credential.

`verify-search-schema` runs first, then `deploy-api`, then `deploy-pdf-title` and
`deploy-secret-rotator` side by side. Each of those two jobs skips with a notice if its Function
App does not exist. The `rollback` job runs only when `deploy-api` fails after publishing.

Its last job, `publish-release`, flips that version's draft release to published and marks it latest.
It runs only when every deploy job has succeeded, holds `contents: write` and nothing else, and
declares no `environment:` — it touches no Azure resource, and a second approval gate in front of
"record that the approved deploy finished" would be theatre. See [Releases](#releases).

Recreating them is not a copy job. Each environment needs its own managed identity, its own federated
credential — subject `repo:digitalspace/eagle-demi:environment:test` or `:environment:prod`, matching
its GitHub environment — its own role assignments, and for prod a decision about required reviewers
on the environment. Build them from the dev pair when that work actually starts.

**`azure/main.bicep` now describes and manages staging**, and was first applied to `c4b0a8-test-rg`
on 2026-08-13. It instantiates every module in `azure/modules/`; the landing zone owns the VNet, so
subnet ids are parameters rather than resources.

That first apply found two defects the template had carried for months, both invisible to
`what-if`:

- `documents` and `boundaries` declared `/id/?` in their Cosmos `indexingPolicy`. Cosmos rejects the
  whole policy — `id` is a system property, always indexed, and cannot be named in a policy — so the
  module could never deploy. `what-if` does not validate indexing rules.
- `main.bicep` did not pass `adminApiKey` or `doclingApiKey` to the API module, so the module's
  `''` defaults would have overwritten `ADMIN_API_KEY` and `DOCLING_API_KEY` in live app settings.
  `what-if` masks `@secure()` values, so it showed nothing.

The second one is the general lesson: **a clean `what-if` is not evidence that an apply is safe.**
It cannot see secure parameters and it does not validate resource-provider rules. Read the diff for
secrets by hand before applying. The credentials that used to be round-tripped through parameters
are vault-only now, so the template has nothing left to blank for those.

Only `infra.yaml` runs ARM deployments, under its own infra identities. The app deploy identity
`demi-cicd-<env>` is scoped to the Function apps plus a data-plane role on one storage account, so
it cannot run one. `pr.yaml` `validate-bicep` compiles the templates on every pull request.

Things that will cost you time if you rediscover them:

- **`az functionapp restart` does not recycle the Node worker.** Use `stop` then `start` — and even
  then, poll a discriminator until it flips. A warm worker served the old build after both, for
  minutes.
- **`config-zip` replaces the deployment package whole.** Flex has no `wwwroot` to merge into: each
  deploy uploads a new package to blob storage and the app starts from that package entirely, so
  there is nothing to prune and no stale-file trap. Verify by `BUILD_ID` in `GET /api/config`, then
  confirm the trigger synced by polling `az functionapp function list -g <rg> -n <app>` for `api` —
  that sync runs asynchronously after the package upload succeeds.
- **Never ship `.env`.** App settings supply every variable in Azure.

More in `/demi/operations/known-issues/`.

### Alerts

Everything below mails one action group, `demi-alerts-<env>`, created in
`azure/modules/observability.bicep`. There is exactly one per environment: `audit-logs.bicep` and
`availability.bicep` are passed its id rather than making their own.

| Resource | Reads | Severity | Fires when |
|---|---|---|---|
| `demi-logs-quota-<env>` | `Usage` | 2 | Billable ingest over 24h passed 80% of the workspace's daily cap |
| `demi-reconcile-drift-<env>` | `AppTraces` | 2 | The nightly reconcile line says `drift=` over 0. Prod only |
| `demi-bulk-download-failed-<env>` | `AppTraces` | 2 | A bulk download job failed after its retries. Test only |
| `demi-chunk-restamp-failed-<env>` | `AppTraces` | 2 | A chunk parent-field re-stamp job failed after its retries. Wherever `chunkRestampQueue` is set |
| `demi-sync-out-failed-<env>` | `AppTraces` | 2 | A `[sync-out] job failed`, `enqueue failed` or `enqueue timed out` line, or a `[document-resend]` line with `overdue=` over 0 or `run failed`. Wherever `syncOutQueue` is set: test only |
| `demi-intake-attention-<env>` | `AppTraces` | 2 | An `[intake] attention` line with any number over 0. Checked every 15 minutes, wherever `deployDocumentIntake` is true |
| `demi-store-sync-<env>` | `AppTraces` | 2 | No `[store-sync] pass=full` line in 26 hours; in the last 2 hours `failed`, `conflict` or `originalsRemoved` over 0, or a full pass with `deferred` over 0; or `nrsDeleted` rose between the last two full passes. A failed or deferred full pass can log a low or zero `nrsDeleted`, so the next good pass can report a rise: compare with the last `deferred=0 failed=0` pass before acting. Needs `deployStoreSyncAlert` true |
| `demi-track-projects-poll-<env>` | `AppTraces` | 2 | No `[track-projects-poll] mode=live` line in 20 minutes, or one with `failures=` over 0, or `run failed`. Checked every 5 minutes, wherever `syncProjectsSchedule` is set |
| `demi-track-teams-<env>` | `AppTraces` | 2 | No `[track-teams] mode=live` line in 26 hours, or one with `failures=` over 0, or `nightly run failed`. Checked hourly, wherever `syncTeamsSchedule` is set |
| `demi-sync-core-<env>` | `AppTraces` | 2 | No `[sync-in] source=core mode=live result=written` line in 26 hours, or a CORE line with `failures=` over 0. Checked hourly, wherever `coreSyncSchedule` is set: test only |
| `demi-track-push-<env>` | `AppTraces` | 2 | In any 30 minutes, checked every 15: a `[demi-api] Track refused apim:` line or a `track` subscription with no registry row. Also an error-level `[track-push]` line that is not retryable, or 2 or more retryable lines for one project id. APIM 401, 429 and 504 write no app line and show only in the Track log |
| `demi-track-drift-<env>` | `AppTraces` | 2 | The last `[track-teams] mode=live` line with `trackProjects=` over 0 shows `created=` or `updated=` over 0, or more `orphaned=` than the line before it. Checked hourly. Needs `deployTrackDriftAlert` true (default false) and `syncTeamsSchedule` set |
| `demi-chunk-ingest-failures-<env>` | `AppTraces` | 2 | Five or more `chunk write incomplete`, `chunk ingest rejected` or `Chunk ingest failed` lines in an hour |
| `demi-cosmos-ru-<env>` | Cosmos `TotalRequestUnits` metric | 2 | Cosmos used more than `cosmosRuPerHourAlert` RU in the last hour: 3M on test and prod |
| `demi-search-failures-<env>` | `AppTraces` | 1 | Three or more search errors in five minutes: `[search] … failed`, `[search/summary] … failed`, or `[ai-search] … retried without it` |
| `demi-search-5xx-ratio-<env>` | `AppRequests` | 1 | Over 20% of `/search` requests answered 5xx in five minutes, over at least five requests |
| `demi-search-availability-<env>` | `availabilityResults` | 1 | The web test below dropped under 90% over fifteen minutes |
| `demi-audit-drop-<env>` | `AppTraces` | 1 | Audit rows stopped landing — see `audit-logs.bicep` |
| `demi-secret-rotator-failed-<env>` | `AppTraces` | 1 | A `[secret-rotator] FAILED` or `[secret-rotator] issuer-expiry` line in the last 2 hours. Checked hourly |
| `demi-secret-rotator-silent-<env>` | `AppTraces` | 1 | No `[secret-rotator] run finished` line in 26 hours |

The two chunk and Cosmos rules are the answer to a retry loop in September 2026 that held
`demi-cosmos-test` at 4-8M RU an hour, about 70 CAD a day, for five days. The budget alert was the
first to notice, and its cost data lags 24-48 hours. The metric rule checks every fifteen minutes.
Serverless Cosmos in canadacentral lists at 0.3812 CAD per million RU, so 3M RU an hour is about
1.1 CAD an hour. Both environments use 3M: prod's busiest hour in the 30 days to 2026-09-21 was
1.73M RU, test's p99 hour 1.4M, and the loop ran 4-8M. The metric rule lives in `azure/modules/cosmos-alerts.bicep`, not in
`observability.bicep`: Cosmos already depends on observability through the audit workspace, so
passing the Cosmos id back the other way would create a cycle.

The two search rules are the answer to 2026-09-08, when every `dataset=Document` query returned 502
for 65 minutes and the only record of it was a log line nobody was reading. They overlap on purpose:
the trace rule still fires when traffic is too thin for a ratio to mean anything, and the request
rule still fires when the process dies before it can log. Expect both to page on one real outage.

Not every branch the trace rule watches is a 502. `[ai-search] … retried without it` is the
schema-drift degrade: the live index cannot answer a field the deployed build asked for, so the
request drops that field, retries, and is answered 200 with `meta.degraded` — the site stays up and
the page is missing a column. Nothing else notices that, which is why it pages. Each tag is matched
closed, so `[search-schema]`, written by the anonymous `/health/search-schema` probe, cannot raise a
page of its own.

`demi-search-availability-<env>` is the standard web test in `availability.bicep`, deployed only
where `availabilityUrl` is set (both environments today). It GETs the public search URL every five
minutes from five probe locations and requires a 200 whose body contains `searchResultsTotal` — the
key the API attaches only when it actually measured a total, so a 200 that is not really an answer
fails the test.

---

## Releases

**Two workflows, and the tag is cut at test time.** This is the paradigm the other Azure repos are
meant to copy, so the shape matters more than the details:

| | Workflow | Does |
|---|---|---|
| **test** | `draft-release.yaml` + the five `azure-deploy-staging-*.yaml` | Every push to `main` **mints a git tag**, refreshes the single draft release for it, and deploys that push to staging |
| **prod** | `azure-deploy-prod.yaml` | Dispatched with a version, deploys `refs/tags/<version>`, and **publishes that release as its last step** |

**The tag exists before anything is deployed.** That is the change: a draft release mints no git ref,
so under the previous model the build running on staging had no name and "deploy the tag you verified
on staging" could not be obeyed until a human had already published it. Publishing therefore meant
"somebody intends to ship this". Now the tag is minted alongside the draft, the prod workflow deploys
it, and **publishing means the version is in production**. Nothing else publishes — do not click
Publish in the UI.

The cost is deliberate: **a version is spent on every push to `main`**, and tags accumulate for
candidates that never reach prod. A tag is a 40-byte ref, and the payoff is that every staging build
is addressable — including for a rollback, which is just a dispatch naming an older tag.

**Versions are computed, never typed.** `scripts/next-version.js` reads the commit messages between
the **highest existing tag** and the commit being built, then applies conventional-commit rules to
the whole set: a breaking change bumps major, otherwise any `feat` bumps minor, otherwise patch. A
breaking change is `!` before the `:`, or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer line in the
body; both spellings are normative and both are honoured. **While the major is `0` a breaking change
bumps the minor instead** — a stray `refactor!:` must not mint `v1.0.0` on a product that has never
shipped to prod.

The base is the highest **tag**, not the latest published release. With a tag per push, a base that
only saw published releases would recompute the same number every push and collide with the tag it
had just created. A side effect worth knowing: ticking *Set as the latest release* on an older
release no longer moves the version base backwards, which used to be a live trap.

The bump range and the **release-notes** range are therefore different, on purpose.
`--generate-notes` infers its own start, which is the last *published* release — the last version
that actually reached production. So the notes on the candidate that ships carry the work of every
candidate that did not, which is the right answer to "what is new in prod".

`draft-release.yaml` maintains **exactly one draft release**, deleting and recreating it each run, so
**any hand-edit to the draft body is lost on the next push**; write release prose in the commits
instead. Deleting a draft never deletes its tag — `gh release delete` is run without `--cleanup-tag`,
and that flag must never be added, since it would destroy the previous candidate's tag on every push.
A tag whose draft has been superseded is still deployable; if prod deploys one, the publish step
creates the published release itself.

Once a first release exists, `git describe --tags` resolves and the deploy script stamps
`BUILD_ID` as `v0.1.1-3-gabc1234-121314`, reported at `GET /api/config`. Before that it is a bare
SHA, exactly as today.

**Before any of this can run, the seed release must exist.** It is created once, by hand, and
deliberately without `--generate-notes` — with no prior release GitHub has no start boundary for
note generation and would emit notes for all ~296 commits in the repository:

```bash
gh release create v0.1.0 --repo digitalspace/eagle-demi \
  --target main --title "v0.1.0" \
  --notes "Baseline: the state of staging as of the first tagged release."
```

Create it **before** this automation lands on `main`, or the first *Tag and draft release* run fails:
the script has no first-run path at all, by design. Every later version is computed against a real
predecessor, which is what removes the untestable "no previous release" branch from the script.
Publishing that seed is what puts the `v0.1.0` tag in place; from there the workflow tags on its own.

`release-drafter` was the closest off-the-shelf fit and was rejected on a specific point: its
`version-resolver` reads **pull-request labels** and its notes are assembled from **merged PRs**.
This repository sometimes pushes straight to `main`, and such a commit carries no PR — it would
affect neither the notes nor the version bump, silently.

---

## Repository security

Enabled 2026-08-05. The repo is **public**, so all of this is free — none of it needs an Advanced
Security licence.

| | |
|---|---|
| Secret scanning | Scans the full history on every branch. Zero alerts |
| **Push protection** | Blocks a push containing a recognised credential, instead of reporting it once it is already public |
| Dependabot alerts + security updates | Opens PRs for advisories; no config needed for that part |
| Code scanning | CodeQL default setup — `actions`, `javascript-typescript`, `python` |

**Push protection is the enforcement behind "never ship `.env`".** That rule was previously a
convention, and this repository has already shipped a `.env` carrying `MONGODB_PASSWORD`,
`TYPESENSE_API_KEY`, `MINIO_SECRET_KEY` and `DOCLING_API_KEY` into `wwwroot` once.
`scripts/package-api.py` excludes `.env` at every depth; push protection stops it a step earlier, at
the commit. Note it only blocks pattern types with low false-positive rates — it is a backstop, not
a substitute for keeping secrets in app settings.

`secret_scanning_validity_checks`, `non_provider_patterns` and `ai_detection` are deliberately off:
unlike push protection, those sit behind paid Secret Protection.

**Reading the Dependabot count.** The raw number overstates the exposure. Only `frontend/dist` is
deployed, never `frontend/node_modules`, so advisories on the frontend build toolchain are a CI
supply-chain concern and not a production one. The API is the opposite — its package includes
`node_modules`, so a root-lockfile advisory does reach `demi-api-fc-test`. Group by
`dependency.manifest_path` and `dependency.scope` before deciding anything:

```bash
gh api "repos/digitalspace/eagle-demi/dependabot/alerts?state=open&per_page=100" \
  --jq '[.[]|{man:.dependency.manifest_path,scope:.dependency.scope,
              fixable:(.security_vulnerability.first_patched_version!=null)}]
        |group_by(.man+.scope)|map({manifest:.[0].man,scope:.[0].scope,n:length})'
```

Grouping and routine version updates come from `.github/dependabot.yml`. Minor and patch updates
are grouped for each lockfile. Majors arrive one per pull request.

**GitHub Code Quality is not enabled.** It went GA on 2026-07-20 and bills $10 per active committer
per month, counted org-wide, and it is not in the free public-repo set. It is also UI-only, with no
REST API, so it cannot be scripted. CodeQL above provides the same analysis engine at no cost.

---

## Frontend

React app under `frontend/`, built with Vite to `frontend/dist`. Every route requires a Keycloak
session with `staff`, `sysadmin` or `demi-admin`; there is no anonymous screen. Screen list, routes
and backend calls: `/demi/frontend/`.

```bash
cd frontend
yarn dev                  # dev server on :4200, proxies /api and /notify-api (vite.config.ts)
yarn lint && yarn test && yarn build
yarn preview --host 127.0.0.1 &
node scripts/e2e-smoke.mjs   # every screen and old URL against the build, plus one signed-in form
```

The smoke script needs Playwright 1.45 or newer where Node can find it, or `PLAYWRIGHT_MODULE` set
to its `index.mjs`. It is not a dependency of the app. It rewrites `env.js` in flight and serves
every API call from `parity/fixtures/`, so nothing on disk changes and no API is called.

Keycloak is off for every check but the last. That one signs in through a stand-in realm the script
serves under `/smoke-auth/`, then opens the short URL form on a project page. It needs no account and
saves nothing.

- **Interactive map explorer** over project coordinates and administrative overlays.
- **Static boundary GeoJSON** — `regional_districts.geojson`, `municipalities.geojson`,
  `electoral_districts.geojson` in `frontend/public/assets/geojson/`, checked in. Regenerate with
  `node scripts/export-topological-boundaries.js`, which uses Mapshaper Visvalingam-Whyatt arc
  simplification so adjacent areas share edges with no slivers or overlaps. These files are also read
  at seed time by `src/seed/sources.js`, and `scripts/package-api.py` hard-fails without them.
- **Deep text search** over extracted document chunks, via Azure AI Search.

---

## Related repositories

- [eagle-api](https://github.com/bcgov/eagle-api) — reads read-only cached project/document entries
