# eagle-api port tracker

Goal: DEMI owns every EPIC object with its own create, read, update and delete routes, so eagle-api can be retired. This is a rewrite, not a copy: route shapes, validation, storage and auth follow DEMI conventions. Business rules do not change.

Scope: DEMI is the EAO platform API for every EAO application and future project, not only eagle-public and eagle-admin. Design each object and route for any consumer. Use no field names, filters, response shapes or endpoints that exist for one screen, and decide public and staff behaviour by role and visibility, not by the calling app.

Business rules measured 2026-10-14 against eagle-api `origin/develop` and eagle-admin `origin/develop` 593e910ec; recheck upstream before trusting a rule here. The Caller lines describe eagle-admin tag v2.5.42 (develop 0dde13aab).

## How to work this file

1. Take the next object whose status is `todo`. One object per branch and pull request.
2. Before writing any route, read the eagle-api handler, Mongoose model, swagger definition and eagle-admin caller for that object. Fill in or confirm its "Business rules" list below, one line per rule naming its source file and handler. If a rule looks wrong or accidental, record it under "Questioned" and ask before dropping it.
3. Design the DEMI shape from the rules, not from the eagle-api route, and reuse DEMI routes and fields that already serve the need. Use plural REST under `src/http/routes.js`, guards from the route table, visibility from `src/vis/catalog`, reads through `src/helpers/access-sql.js` and writes through `src/repositories/`. Keep the error envelope of the other DEMI routes, and follow "Layering" below.
4. Every new route needs `node --test` tests, a catalog entry for any new field, a `src/swagger/swagger.yaml` entry, and a README line under "Parity with eagle-api".
5. Field ownership runs in three phases for every object.
   - Dark: the DEMI routes are merged and staff-only. A DEMI write on a row Eagle mirrors takes that row over, and a later push changes only its Eagle copy. Each object's Ownership line says what a write takes over.
   - Flip, one release window covering both repos: the eagle-admin caller moves to DEMI, and DEMI ingress stops taking that object's fields. Project-embedded fields such as pins and CAC move out of `EAGLE_ONLY_FIELDS` into `DEMI_ONLY_FIELDS` (`src/ownership/project.js`). For a whole kind, `/eagle/<kind>/:eagleId` answers the push 2xx and ignores the fields DEMI owns, so eagle-api's echo of a DEMI write does not fail.
   - The sync-out consumer is turned on only if an Eagle reader still needs the data; decide and record that per object. Deploy the DEMI tag first and eagle-admin right after, then compare the nightly reconcile drift report for that object. Each flip ships a test that an Eagle push leaves DEMI-owned fields unchanged.
   - Retire: delete the eagle-api handler, `controllers/nosql/<kind>.js` and the mirror route.
6. Set the row status in the same diff as the code: `todo`, `in progress (branch)`, `done (demi sha, admin sha)`. Record all shas on the row.
7. A retire PR for an eagle-api handler may merge once that object's Flip is live on test. The retire tag reaches prod only after that Flip is live on prod. Retirement rows are at the end.

## Work plan

- Claim rule: a developer sets their row to `in progress (feat-port-<slice>)` in its first push. The branch named in the slice's row (default `feat-port-<slice>`) is the claim. If it exists locally or on origin, the slice is taken.
- Each slice's brief, rules and file lists are in `docs/eagle-api-port-plan.md`.
- Swagger rule: add methods inside the object's existing path block. Use anchors only for new paths.

| id | objects | owns (main files) | after | size | status |
|---|---|---|---|---|---|
| 0 | Scaffold and work plan | `domain/_schema.js`, `domain/_write.js`, `controllers/native/write.js`, `middleware/require-roles.js`, route-inventory test | none | M | done (b9e4685f) |
| 1 | Organizations + pins | `domain/organizations.js`, `controllers/native/organizations.js`, `repositories/lists.js`, `repositories/users.js` (orgName cascade) | 0 | M | done (b9e4685f); staff-only; publish/unpublish added (86c68044) |
| 2 | Comment periods | `domain/comment-periods.js`, `controllers/native/comment-periods-write.js`, `repositories/comment-periods.js` | 0 | M | done (ab0292ec); staff-only |
| 3 | Comments | `domain/comments.js`, `controllers/native/comments-write.js`, `repositories/comments.js` | 2 | M | done (b3ebe499); staff-only |
| 4 | Project groups + members | `domain/groups.js`, `controllers/native/groups-write.js`, `controllers/native/groups.js`, `repositories/groups.js` | 0 | M | done (5ccd2bf3); staff-only |
| 5 | Updates (recent activity) | `domain/updates.js`, `controllers/native/updates-write.js`, `repositories/updates.js`, `test/helpers/access-coverage.test.js` | 0 | L | done (dda7c901); staff-only |
| 6 | Project notifications | `domain/notifications.js`, `controllers/native/notifications-write.js`, `repositories/notifications.js` | 0 | S-M | done (251ab222); staff-only |
| 7 | Users | `domain/users.js`, `controllers/native/users.js`, `vis/catalog/users.js` | 1 | S-M | done (b506a134); staff-only |
| 8 | Extensions | `domain/extensions.js`, `controllers/native/extensions.js`, `vis/catalog/projects.js` | 0 | M | done (99c9045c); staff-only |
| 9 | Project publish legislation-year switch | `domain/project-legislation.js`, `controllers/nosql/project.js`, `merge/project.js`, `vis/catalog/projects.js` | 0 | M | done (47412c65); Dark: `setLevel` year switch staff-guarded; blocks stored and returned on reads |
| 10 | Sitemap | `controllers/sitemap.js` | 0 | S | done (591f9cf9); 10b (`robots.txt`) code done, not merged |
| 10b | `robots.txt` repoint (eagle-public `develop`, `react`) | eagle-public `robots.txt`, one slice per line | 10 | - | code done, not merged: eagle-public #985 (`develop`, e0ace912) and #986 (`react`, d3a06031), both draft; Front Door rewrite live on test; prod order under Sitemap |
| 11 | CAC | `domain/cac.js`, `controllers/native/cac.js`, `src/services/notify.js`; eagle-notify route PR first | 0 (8 if a catalog edit is needed) | M | done (eagle-notify e1c389b, eagle-demi 05ffdb67); Dark: staff-only, no caller; both deployed to test; member-remove proven on test (measured 2026-10-19) |
| T | Parity-map tidy | `src/scripts/parity-map.js` | 4, 5 | S | done (591f9cf9) |
| A0 | eagle-admin DEMI write client | `demi-api.service.ts` and spec | none | S | done (eagle-admin 51b4e13af) |
| A2 | eagle-admin project legislation read | `full-project.resolver.ts` and spec | none | S | done (eagle-admin 13305c76); prod precondition under Project |
| FS | Sync-out generalization | `sync-out/index.js`, `sync-out/kinds.js`, `domain/_write.js`, `src/controllers/nosql/engage-comment-period.js` | 0 | M | done (359611b4) |
| F1 | Flip: pins + organizations | `domain/project-pins.js`, `controllers/nosql/project.js`, `merge/project.js`, `ownership/project.js`, eagle-admin pins and org services | 1, 9, FS, A0 | - | DEMI half built (pins c661dfb2, organizations f8a9c3dd); eagle-admin half (PR 995); flip live on test and prod |
| F2 | Flip: comment periods | `controllers/nosql/comment-period.js`, `sync-out/eagle.js`, eagle-admin `commentperiod.service.ts` | 2, FS | - | DEMI half built (4529a818); eagle-admin half (PR 1005); flip live on test and prod |
| F3 | Flip: comments | `controllers/nosql/comment.js`, eagle-admin `comment.service.ts` | 3, F2 | - | DEMI half built (83912121); eagle-admin half (PR 1002); flip live on test and prod |
| F4 | Flip: groups | `controllers/nosql/group.js`, eagle-admin `user.service.ts` and project groups components | 4, F8 | - | DEMI half built (1980d570); eagle-admin half (PRs 1000, 1004); flip live on test and prod |
| F5 | Flip: updates | `controllers/nosql/update.js`, eagle-admin `recent-activity.ts` | 5 | - | DEMI half built (6d72fb04); eagle-admin half (PR 1003); flip live on test and prod |
| F6 | Flip: notifications | `controllers/nosql/notification.js`, eagle-admin `notification-project.service.ts` | 6 | - | DEMI half built (20fdf282); eagle-admin half (PR 1001); flip live on test and prod |
| F7 | Flip: users | `controllers/nosql/user.js`, eagle-admin `user.service.ts` | 7 | - | DEMI half built (c9b2a878); eagle-admin half (PR 1000); flip live on test and prod |
| F8 | Flip: extensions | `ownership/project.js`, eagle-admin `project.service.ts` | 8, F1 | - | DEMI half built (fe41a6aa); eagle-admin half (PRs 1006, 1007); flip live on test and prod |
| F9 | Flip: project writes | `controllers/nosql/project.js`, eagle-admin `project.service.ts` | 9, F4 | - | DEMI half built (8e724347, f30f6b8e, 5ceb0912); eagle-admin half (PRs 1006, 1008 to 1010); flip live on test and prod |
| F10 | Flip: documents | document mirror, eagle-admin `document.service.ts` and components | FS, A0 | - | in progress (feat-port-f10-takeover) |
| F11 | Flip: CAC | `ownership/project.js` (`DEMI_ONLY_FIELDS`) | 11, F8 | - | done (530bf0cc); no sync-out: neither eagle-public line reads the CAC fields, so no eagle-api write path |
| R1 | Retire in eagle-api: dead handlers | topic, vc, materialized-view refresh, `/public/comment`, `/public/document`, `/task`, `listJobs`, `login` | none | - | done (eagle-api 681b483): topic, vc, `GET /jobs` list removed; `protectedRefresh`, `/task`, `/public/comment`, `/public/document` gone; `login` kept (eagle-admin local login when Keycloak is off) |
| R2 | Retire in eagle-api: per object | the write methods listed under "Retire in eagle-api" | the object's Flip live on test (retire tag: live on prod) | - | todo |
| R3 | Retire in DEMI: mirror lines | mirror lines and each kind's `upsertFromEagle`; drop the two `scripts/` layering exemptions | the kind's Flip live on prod | - | todo |

A flip is live in an environment when both halves run there. F1 to F9 are live on prod with DEMI v0.388.1 and eagle-admin v2.5.46 (measured 2026-12-30).

Prod sync-out is off (`syncOutEagleEnabled = false` in `azure/main.prod.bicepparam`). So on prod, project edits and other DEMI edits do not reach Eagle.

### Decisions

1. CACUser search dataset: dropped, because it has no caller and members live in eagle-notify. `parity-map.js` marks it dropped.
2. Materialized-view status: no caller. The DEMI admin app was its only caller and is retired.
3. Jobs: no port until a caller appears.
4. Inspections: the inspection mirror lines in `routes.js` stay as a frozen import path, with no Dark slice.
5. CAC member store: eagle-notify is the member store and never hard-deletes. Members sign up in eagle-notify, and DEMI holds no member store.
   - eagle-notify half: a staff or service-key route that unsubscribes one CAC member, and one that unsubscribes every member of a project's CAC. Both soft delete with the existing TTL and log through the existing logger.
   - eagle-demi half: `src/services/notify.js` makes those two calls. In `domain/cac.js`, remove-member calls the first and CAC delete calls the second, and a failed eagle-notify call fails the DEMI write.

## Layering

Import direction: `routes.js` -> `controllers/native/<kind>.js` -> `domain/<kind>.js` -> `repositories/<kind>.js` -> `db/cosmos-nosql` and `_sql`. `test/domain/layering.test.js` checks the rules below by a text scan of `src/`.

### The four layers

1. Route entry decides who may call, by role only. Guards come from the eagle-api `x-security-scopes` through `requireRole(...names)` in `src/middleware/require-roles.js`, which admits any listed role and keeps the list on the guard as `roles`.

   Each ported route sits under its slice's `// port: <kind>` anchor in the "Ported objects" section at the end of the route table. Add no new staff guard. `requireAdmin` is not reused, because it admits `demi-admin` (`access-sql.js`).
2. Controller, `src/controllers/native/<kind>.js`, is an HTTP adapter. It builds the read `SPEC` and uses `listHandler` and `getHandler`, as `controllers/native/organizations.js` does. Each write is one line, `writeHandler(domainFn, { entity })` from `src/controllers/native/write.js`, where `entity` is the catalog entity that redacts the saved row.

   `writeHandler` calls `resolveAccess` and the domain function, then runs `redactForAccess` and `serverError`. It maps `ok`, `invalid`, `forbidden`, `not-found` and `conflict` to 200 or 201, 400, 403, 404 and 409. It maps `busy`, meaning the etag retries of `writeGuarded` ran out, to 503 with the body the project writes answer: `{ error: 'The record is being written by another request. Try again.' }`.

   Every refusal logs a warning through `src/utils/logger.js`, and an invalid body logs field names, never values. A native controller that imports `domain/` never writes `res.status` or `res.json` and never imports `db/*`. It imports a repository only for the read `SPEC`.
3. Domain, `src/domain/<kind>.js`. It is not `src/services/`, which holds outbound clients. It exports plain functions: `create(ctx, input)`, `update(ctx, id, changes)`, `remove(ctx, id)` and named actions such as `publish` and `setStatus`.

   `ctx` is `{ access, req }`; `req` is used only for the audit identity. Each function runs these steps in order: check the `SCHEMA` allowlist (unknown key gives 400); load the row through the repository with `access` (an unreadable row is not-found). Then it calls `refusedWriteKeys`, applies the named rules and writes through `_write.js`.

   It reads and writes rows through repositories. It never imports `http/*` or `db/*`, and never touches `res`.

   A `SCHEMA` or defaults that a sync-out consumer reads lives in a leaf module with no requires. The module sits beside the domain file and is named with the singular kind plus `-fields.js`, as in `src/domain/notification-fields.js` and `src/domain/organization-fields.js`. The domain module and the consumer both import it from there, so sync-out never loads `domain/_write`.

4. Repository. Storage only. Reads go through `cosmosKind` (`helpers/native-query.js`) or `nativeKind` (`repositories/lists.js`).

   Writes go through `_sql`. It never imports the domain, controllers, `utils/audit` or `vis/redact`. Specs are `{query, parameters}` only.

The Eagle-shaped controllers `controllers/nosql/project.js` and `controllers/nosql/document.js` keep their handlers and their own `res` answers. Their write rules live in the domain: `project-compose.js`, `project-rows.js`, `project-cascade.js` and `project-push.js` for projects, `documents.js` and `document-ingest.js` for documents. Neither controller imports `db/*`, and the layering test fails if a moved rule is defined in either one again.

Only files under `src/controllers/` and `src/http/` import a controller. A rule that a script, a timer or a domain module needs lives in `src/domain/`, as `update-announce.js`, `public-config.js` and `users.js` `storedRead` do.

Push stamping that every mirror controller shares lives in `domain/eagle-push.js`.

### Where authorization lives

- Who may call: the route table.
- Which rows exist for this caller: `access-sql` in the repository.
- What may change on this row: the domain module (readable-row load, `refusedWriteKeys`, schema allowlist, named rules).
- Visibility changes only through an explicit publish or level action, never through a PUT body, as in `controllers/nosql/document.js`.

A separate auth layer would have to load the row twice or copy the rules, so there is none.

### Validation

`src/domain/_schema.js` is a hand-rolled module of about 60 lines with no dependency. It covers string (max length), boolean, enum, ISO date, id, array of ids, and required. Field errors return in one envelope.

The allowlist replaces the denylists in eagle-api `project.js`, and unknown keys return 400. Move to ajv against the swagger components only if nested schemas spread.

### Audit

`src/domain/_write.js` exports `writeRow({ ctx, repo, existing, reread, build, audit })`. It wraps `writeGuarded`, calls `auditEvent(ctx.req, audit(saved, from))` once on success, then logs the action and row id at info. A call without `audit` throws, and when every etag retry loses it returns `busy` and writes no audit row.

The backstop is a route inventory, one file per object under `test/controllers/route-inventory/`, where `existing.js` holds the routes from before the port. The test `test/controllers/route-inventory.test.js` loads every file there and checks that every non-GET route in `routes.js` has an audit action or an exempt entry with a reason.

Each ported route's entry also carries a role column, which the test checks against the route's `requireRole` guard. It lists the roles from eagle-api's `x-security-scopes`, plus `sysadmin` and `staff` where DEMI's guard grants them (see Organizations).

### Sync-out

- `writeRow` raises `syncVersion` on every write, one past the stored row it rebuilt from (`nextSyncVersion` in `src/sync-out/kinds.js`, which the ENGAGE ingest uses too). It does not queue anything. `queued(written, kind)` in `src/domain/_write.js` queues a landed write through `enqueueQuietly`.

  `src/domain/comment-periods.js`, `notifications.js` and `organizations.js` call it after create, update, publish and unpublish. `updates.js` calls it after create, update and remove, before its image bookkeeping. `comments.js` calls it after create, update and status.
- `src/sync-out/kinds.js` maps each kind to its repository and the names of the consumers that send it; `HOOKS` in `src/sync-out/reconcile.js` holds each kind's reconcile hook. Seven kinds are registered: `comment`, `commentPeriod`, `document`, `notification`, `organization`, `project` and `update`. The `reconcileEngage` timer in `api/index.js` runs every kind's hook on `RECONCILE_ENGAGE_SCHEDULE`.
- Every kind reconciles through the pending hook in `src/sync-out/pending.js`. The hook lists the kind's rows holding a version a consumer has not sent, a send claim (`creating`) whose lease lapsed included.
- `commentPeriod` first runs the ENGAGE checks in `src/scripts/reconcile-engage.js`, then the pending hook, which alone sees DEMI-native periods. When the ENGAGE pass throws, the hook logs an error and runs the pending pass anyway. A row both passes queue gets two messages; the worker skips the second as current, so the row is sent once.
- With `{ repair: true }` the hook queues each again as a repair message of that kind (`sync-out-pending.js --kind document --repair`, which runs the kind's hook, so `--kind commentPeriod` runs the ENGAGE checks too). The timer only lists them. From the devbox the command needs settings exported with it, and `--id` limits it to chosen rows: see [Queue named rows again](#queue-named-rows-again).
- Every kind has a consumer named `eagle`, so `index.js` keeps a consumer list per kind and a message finds its consumer through its `kind`.
- Each kind except `commentPeriod` sends only when `SYNC_OUT_EAGLE_ENABLED` and its own switch are both `true`. Every switch is off by default.

| Kind | Consumer | Switch | Sends |
|---|---|---|---|
| `comment` | `src/sync-out/eagle-comment.js` | `SYNC_OUT_EAGLE_COMMENT_ENABLED` | rows with `sourceSystem: 'demi'` |
| `commentPeriod` | `src/sync-out/eagle.js` | none | ENGAGE rows, and DEMI rows (see `SYNC_OUT_EAGLE_NATIVE_ENABLED` below). A period taken over from Eagle sends a POST under its Eagle id, then a PUT after the 409. |
| `document` | `src/sync-out/eagle-document.js` | `SYNC_OUT_EAGLE_DOCUMENT_ENABLED` | rows with `sourceSystem: 'demi'` |
| `notification` | `src/sync-out/eagle-notification.js` | `SYNC_OUT_EAGLE_NOTIFICATION_ENABLED` | rows with `sourceSystem: 'demi'` |
| `organization` | `src/sync-out/eagle-organization.js` | `SYNC_OUT_EAGLE_ORGANIZATION_ENABLED` | rows with `sourceSystem: 'demi'` |
| `project` | `src/sync-out/eagle-project.js` | `SYNC_OUT_EAGLE_PROJECT_ENABLED` | rows made by `POST /projects` (`isNativeProject`), and rows DEMI owns (`demiOwnedAt`) that hold an `eagleId`, which get a PUT and never a POST |
| `update` | `src/sync-out/eagle-update.js` | `SYNC_OUT_EAGLE_UPDATE_ENABLED` | rows with `sourceSystem: 'demi'` |

- The document consumer PUTs a row whose `eagleId` was linked by staff, or whose create has landed. A minted row whose create has not landed is POSTed again.
- A document with no `eagleId` is POSTed to eagle-api's `POST /document/stored` under a minted id, as JSON, only when `SYNC_OUT_EAGLE_NATIVE_ENABLED` is `true`. The body holds the PUT fields plus `project`, `internalURL`, `documentFileName`, `internalExt` and `passedAVCheck`. eagle-api points its record at the object DEMI stored, so no bytes are sent.
- The create body holds the row's `documentSource` when it is set. A blank, `null` or absent source sends no key. eagle-api's PUT ignores the field, so the create is its only send.
- eagle-api answers 400 for an unknown source, a source that does not fit the parent, or a notification parent with no source.
- A document under a notification also sends its `documentAuthor`, because eagle-api's PUT ignores the field and cannot add it later. A comment attachment sends none, because there the field holds the commenter's name.
- `documentFileName` is the row's `documentFileName`, else its `displayName`, else the `s3Key` file name. `internalExt` is `fileExt`, else the `s3Key` extension. A row with no `s3Key`, or no type in `fileExt` or the `s3Key`, makes no call and fails.
- The create body never holds `edrmsRecordNumber`, because eagle-api's unique sparse index on it would collide on two empty strings.
- A document's parent must be in Eagle first. A notification parent wins over a project, as on intake (`parentOf`), and resolves as an Update's does. A parent whose Eagle id sync-out minted counts once its own create recorded `sentVersion`.
- A parent not yet in Eagle stops the send before its claim, and the engine retries. A project parent logs the warn line `parent project <id> not yet in Eagle`; that covers a missing parent, a native parent with no `eagleId`, and a minted parent whose create has not landed. A notification parent logs `document <id> waits:` with what it waits on.
- A Track parent with no `eagleId` stops the send with the error line `has no eagleId, nothing sent`.
- The project, organization and document consumers read Eagle's level from the saved record. That is the PUT answer, or the POST answer after a create, or the answer to the PUT that follows a 409 or a POST answer with no `_id`. A document send makes no GET.
- The project and organization consumers call publish or unpublish when the saved record's public level differs from DEMI's `read`, and when the answer holds no `read` list.
- The document consumer calls publish or unpublish when the saved record's level differs from the document's own level. It also calls them when `eaoStatus` is `Published` or `Rejected` and matches that level. It calls feature or unfeature only when the saved `isFeatured` differs.
- A document answer with no `read` list fails the send, because an unpublish it did not need would mark the record `Rejected`. `sentVersion` does not move. The engine retries, then marks the row failed and moves the message to the poison queue.
- Intake release (`src/intake/handler.js`) calls `enqueueQuietly` after the write. A comment period DELETE queues only the deleted row it keeps for a period with an `eagleId` (see Comment periods); a hard delete queues nothing. The document pending hook also lists DEMI documents never recorded as sent that have no `eagleId` or one sync-out minted.
- A staff write to an Eagle document takes the row over. `PUT /documents/:id`, `PUT /documents/:id/level` (and its `/published` alias) and `DELETE /documents/:id` set `sourceSystem: 'demi'`, raise `syncVersion` by 1 and set `levelThreeReleasedAt` to null. The log line is `[Document Controller] document <id> taken over from Eagle`.
- The sync-out switches gate sending only. A save made while `SYNC_OUT_EAGLE_DOCUMENT_ENABLED` is off still takes the row over, and its version stays owed for the pending hook. Eagle's later push to a taken-over row writes only `sources.eagle` and the `eagleDeleted` mark.
- The consumer sends the document's own level: `ownRead` when it is an array, else `read`. `read` is lower than that while the project is closed, and eagle-api hides the child itself.
- `eaoStatus`: a level move writes `Published` for level 4 and `Rejected` for any request for level 1 to 3, even when `read` does not change. The consumer carries these two only on eagle-api's publish and unpublish calls, because the PUT would set `read` from them. Other `eaoStatus` values go in the PUT body.
- A `Rejected` row that is not public always gets the unpublish call, because that call marks Eagle's copy `Rejected`. A `Published` public row gets the publish call again for the same reason, so Eagle's `eaoStatus` matches even when its level was right.
- Only a 404 on the PUT shows Eagle holds nothing. A row with a minted id then fails, and any other row is skipped with the warn line `Eagle has no <id>, not sent`.
- A deleted row targets "not public, not featured", so a staff delete of an Eagle document unpublishes Eagle's copy. A deleted row whose minted id has no recorded create is sent only to narrow; when Eagle holds nothing under the id, the send answers `held`.
- A sealed document (`heldSealed`: level 0 with DEMI's seal) with no confirmed Eagle copy is held and never created in Eagle. One with a confirmed copy is still sent, so that copy is narrowed. A held row logs a warn line when it holds an `eagleId` from a create never recorded.
- The seed (`buildBatch` in `src/seed/document-write.js`) skips an Eagle document when a DEMI-owned row names its id as `id` or `eagleId`, under any project. It would otherwise overwrite the staff saves or add a second, Eagle-owned row. The run reports these as `demiOwned`.
- The seed also leaves every sealed document (`read` holds `compliance`) as stored, whoever owns it, and reports the Eagle-owned ones as `sealedKept`. It reads only their ids. An Eagle push still reopens a level-0 row with no `sealedAt`, so re-push the document to repair one.
- The nightly reconcile reads every DEMI-owned document and counts it as the copy of its `eagleId`, so Eagle's record is not `eagleOnly`. An owned row stays out of `aclMismatch`, because DEMI sets its read.
- `src/scripts/sync-out-first-send.js` shows what the next send of each owed row does in Eagle. Run it before a kind's switch goes on (see "List the first sends").
- The organization consumer PUTs a row that holds an `eagleId`. Eagle answers an unknown organization with 200 and a `null` body, which leads to a POST of the same id.
- The project consumer PUTs an Eagle id it minted itself (`syncOut.eagle.mintedId`), and the Eagle id of a row DEMI owns. A DEMI-created project linked by staff to an Eagle project that already existed is skipped with the warn line `which sync-out did not create; not sent`, because Eagle staff own that project.
- An unknown project answers the PUT with 404, which leads to a POST of the same id. A row DEMI owns is never created in Eagle: it is logged as `Eagle has no project ... for DEMI-owned ...` and skipped.
- The notification consumer PUTs a row that holds an `eagleId` to `/projectNotification/<id>`. An unknown notification answers 404, which leads to a POST of the same id.
- Each notification call carries the row's level as `?publish=`, which eagle-api reads on the POST and the PUT, so no publish call follows.
- A row with no `eagleId`, or one Eagle lacks, is POSTed only when `SYNC_OUT_EAGLE_NATIVE_ENABLED` is `true`. Until then the send answers `held`.
- The update consumer PUTs a row that holds an `eagleId` to `/recentActivity/<id>`. An unknown Update answers 404, which leads to a POST of the same id. eagle-api sets the level from `status`, so no publish call follows.
- The update body names its parent, `pcp`, `projectNotification`, images and attachments by their `eagleId`.
- An Update is stored under its project's Eagle id, or under the DEMI id when the project had none at the last save. A DEMI id is never sent: the consumer looks up the project's `eagleId` and sends that.
- A named DEMI or ENGAGE record that sync-out has not sent, or a document still in the intake scan, holds the Update. So does any project with no Eagle id. The warn line `held:` names it, and the version stays owed.
- When that project, document, notification or comment period is sent, the engine queues the Updates held on it (`queueHeldOn` in `src/sync-out/index.js`). Otherwise the pending hook lists them and `--repair` queues them.
- That wake-up skips a stray Update and one whose send failed at its current version. Only a new write or `--repair` sends those again.
- A project that gets its Eagle id from Track or a staff edit is not sent, so it queues nothing. An Update held on it goes with its next save or `--repair`.
- So the update kind needs the project, document and notification kinds on as well (`SYNC_OUT_EAGLE_PROJECT_ENABLED`, `SYNC_OUT_EAGLE_DOCUMENT_ENABLED`, `SYNC_OUT_EAGLE_NOTIFICATION_ENABLED`). With one off, an Update that names a DEMI record of that kind stays held.
- Some named records fail the send before any call, with the error line `not sent:` naming them. These are a record DEMI does not hold, one deleted in DEMI, ENGAGE or Eagle, a document the intake scan rejected, or an Eagle-owned non-project with no `eagleId`. The engine retries twice more, then moves the message to the poison queue.
- An Update archived before Eagle held it is not sent.
- eagle-api stores every new Update unpinned, so a pinned Update's create ends with a PUT.
- Every Update write in `domain/updates.js` (create, edit, archive) calls `enqueueQuietly` once it lands, before the image publish and release that follow it.
- The comment consumer PUTs a row that holds an `eagleId` to `/comment/<id>`. For an unknown comment eagle-api answers 200 with a zero match count, which leads to a POST of the same id.
- eagle-api's PUT sets Eagle's read from `eaoStatus`, as `PUT /comment/<id>/status` does. So a status change is sent as that PUT, and no status call follows.
- The comment body names its period and documents by their `eagleId`. A period or document sync-out has not sent holds the comment with the warn line `held:`.
- When that period or document is sent, the engine queues the DEMI comments held on it (`queueHeldOn` in `src/sync-out/index.js`). Otherwise the pending hook lists them and `--repair` queues them.
- So the comment kind needs `SYNC_OUT_EAGLE_DOCUMENT_ENABLED` on as well. With it off, a comment that names a DEMI document stays held.
- A period or document DEMI does not hold, or one deleted, fails the send before any call, with the error line `not sent:`. So does a valued component that is not an Eagle id.
- A comment row with no `eaoStatus`, stored before create defaulted it, is sent as `Pending`, so Eagle's copy reads staff-only and shows in the moderation lists.
- A notification, Update or comment taken over from Eagle holds an id sync-out did not mint. When its PUT finds no record, the send is skipped with a warn line and not POSTed.
- eagle-api's POST does not copy `submittedCAC`, so the create of a comment with `submittedCAC: true` ends with a PUT.
- eagle-api's POST numbers each comment from its period's `commentIdCount`, and the echo copies that `commentId` onto the DEMI row. Until the echo lands, DEMI's own number from `nextCommentId` can be one Eagle already gave another comment.
- eagle-api publishes every new organization, so a staff-only organization's create ends with an unpublish call.
- eagle-api stores every new project staff-only, so a public project's create ends with a publish call. A failed publish is made by the next delivery's level check.
- An organization POST is refused when the minted id already names an Eagle-owned DEMI row: the mirror reads by id first, so that row would take every echo.
- The organization a body names (a project's proponent, an organization's `parentCompany`) is sent by its `eagleId`. Sync-out finds it by DEMI id or, after an echo, by Eagle id.
- An organization with no `eagleId` there stops the send before any call, with the error line `has no eagleId, nothing sent`.
- A send that answers `held` records nothing on the row, so its version stays owed and a later delivery or the pending hook sends it.
- Queue messages and resends carry `kind`. A message with no `kind`, queued before the field existed, is read as a comment period.
- `enqueueQuietly(row, { kind })` in `src/sync-out/index.js` queues a write that has landed and logs a failure instead of throwing. A message lost that way leaves the row's version unsent: the pending hook lists it, and `sync-out-pending.js --repair` queues it again. It waits at most 5 s, then logs `[sync-out] enqueue timed out`.
- A Flip that needs sync-out adds its kind to `kinds.js`, its consumers to that kind's list in `index.js`, and calls `enqueueQuietly` after its write.
- The Eagle mirror keeps a DEMI-created row when eagle-api pushes the record under the row's `eagleId`, and makes no second row. Organizations (`controllers/nosql/organization.js`), notifications (`controllers/nosql/notification.js`) and Updates (`controllers/nosql/update.js`) take only `sources.eagle`, through `upsertKeepingDemiRows` in `domain/eagle-push.js`.
- Comments (`controllers/nosql/comment.js`) take `sources.eagle` and Eagle's `commentId` the same way, and a comment echo finds a DEMI or ENGAGE period by its `eagleId`. Comment periods (`controllers/nosql/comment-period.js`) take the Eagle staff fields except the ones DEMI writes.
- Users (`controllers/nosql/user.js`) keep a DEMI-owned row the same way, after the secrets are dropped.
- A notification created in DEMI is stored under its own id. `admitParent` finds it by its Eagle id when no project or notification holds that id. A record Eagle files under it is admitted.
- The echo of a DEMI-created or DEMI-owned Update sends no eagle-notify mail. The `announceUpdates` timer mails its publish and its withdrawal, as it does for any due row.
- The nightly reconcile counts an Eagle notification or Update that a DEMI row names by `eagleId` as that row's copy, not as `eagleOnly`.
- A project made by `POST /projects` (no `sources.track`) gets its `eagleId` from a staff `PUT` or from sync-out, and the next Eagle push for that id lands on it (`mergeEaglePush` in `controllers/nosql/project.js`). DEMI owns its id, `sourceSystem`, `trackProjectId`, `centroid`, `createdAt` and Track-owned fields, empty ones included, except `proponentName` and `isActive`, which follow Eagle's `proponentId` and `activeStatus`; Eagle fills the other fields. `syncOut` and `syncVersion` stay as they were.
- On a project whose Eagle id sync-out minted (`syncOut.eagle.mintedId`), the push also keeps DEMI's `read` and `isPublished`. Eagle's level stays in `sources.eagle.read`, and sync-out moves Eagle to DEMI's level.
- `test/sync-out/sync-out.test.js`, `eagle-organization.test.js`, `eagle-project.test.js`, `eagle-document.test.js`, `eagle-notification.test.js`, `eagle-update.test.js` and `eagle-comment.test.js` hold the echo tests. Each runs a sync-out send (a create, or a document PUT) and eagle-api's echo through the mirror, answered 2xx, with the DEMI fields and `syncVersion` unchanged and no second send.
- Comment periods and documents created in DEMI are sent only when `SYNC_OUT_EAGLE_NATIVE_ENABLED` is `true`. Sync-out POSTs them under an id it mints and stores as `eagleId`. A 409 means an earlier POST landed, so it PUTs instead.
- The switch also stops queued and retried sends. Turn it on only when eagle-api's POST keeps the `_id` DEMI sends and answers a duplicate `_id` with 409. With `SYNC_OUT_EAGLE_DOCUMENT_ENABLED` on, it also needs eagle-api's `POST /document/stored` deployed, or every document create fails.
- `SYNC_OUT_EAGLE_NOTIFICATION_ENABLED` is `true` on test and `false` on prod. Turn it on only where eagle-api answers a duplicate `_id` on `POST /projectNotification` with 409. On a 400 a retried create fails instead of falling through to the PUT.
- `SYNC_OUT_EAGLE_UPDATE_ENABLED` is `true` on test and `false` on prod. Turn it on only where eagle-api answers a duplicate `_id` on `POST /recentActivity` with 409, for the same reason.
- `SYNC_OUT_EAGLE_COMMENT_ENABLED` is `true` on test and `false` on prod. Turn it on only where the deployed eagle-api keeps the `_id` DEMI sends on `POST /comment` and answers a duplicate with 409 (eagle-api develop e1e4a6a or later). An older build stores a new id, so every create ends as a stray.
- If eagle-api stores a native row under another id, the row gets `syncOut.eagle.strayEagleId` and the error line `not re-keyed`. Sync-out then sends nothing for that row. To clear it:
  1. For a staff-only organization, check that the stray is unpublished in Eagle. Sync-out unpublishes it before it stops; the error line `stray Eagle id ... not cleaned up` means that call failed.
  2. Delete the Eagle record `strayEagleId` through eagle-api.
  3. Delete the DEMI row its echo created: id `strayEagleId`, or `eagle-<strayEagleId>` for a project. The error line names it.
  4. Remove `strayEagleId` from the DEMI row and queue the row again. The next delivery POSTs the row's own `eagleId`.
- If `strayEagleId` is `null`, eagle-api answered without an id and the error line reads `stored the period under an unknown id` (or the organization or project). In eagle-admin, find the record for step 2: a period by its project and dates, an organization or project by its name. Step 3 does not apply.

#### List the first sends

`src/scripts/sync-out-first-send.js` shows what the next send of each owed row does in Eagle. It runs each kind's real sender with every write blocked and answered from Eagle's live record, so it writes nothing. It reads Eagle through `/search?dataset=Item`, because eagle-api has no GET by id for Updates or notifications.

| Option | Effect |
|---|---|
| `--kind <kind>` | One kind: `comment`, `commentPeriod`, `document`, `notification`, `organization`, `project` or `update`. Default: all seven. |
| `--eagle-notification-documents` | Set it when the deployed eagle-api accepts a notification as a document's parent and stores the sent `documentSource`. With it, a document stores its sent source. One with an unknown source, a source that does not fit its parent, or no source under a notification is `would-fail`. Without it a document under a notification is `would-fail`, and one under a project stores a blank source. |
| `--json` | Prints one JSON array on stdout, one entry per kind. |
| `--help` | Prints the usage and exits 0. |

It needs `EAGLE_PROTECTED_API_BASE`, `EAGLE_KC_CLIENT_ID`, `EAGLE_KC_CLIENT_SECRET` and the `KEYCLOAK_URL` of the same environment. Without `KEYCLOAK_URL`, config falls back to the dev realm. Comment periods also need `EAGLE_ENGAGE_MILESTONE`.

The script exits 1 when a setting is missing, and when any row is in `failed`.

Each row lands in one class:

| Class | Meaning |
|---|---|
| `would-publish` | The send makes a staff-only Eagle record public. |
| `would-unpublish` | The send makes a public Eagle record staff-only. |
| `would-create` | Eagle holds no record, and the send creates one. |
| `would-change` | The level stays. The send changes fields or has side effects. |
| `no-change` | The send changes nothing. |
| `would-hold` | The sender answers `held`, and the version stays owed. `waitsFor` names the records it waits for. |
| `would-fail` | The send fails, or eagle-api refuses it. `reason` says why. |
| `would-skip` | The sender skips the row and records its version as sent. |
| `absent or not readable by the sync-out client` | The row holds an Eagle id, and the client finds no record. The entry gives `demiLevel`, `ifAbsent` (the class if Eagle holds nothing) and `sends`. |
| `failed` | The row was not checked, and the script exits 1. |

Entries carry these fields where they apply:

| Field | Content |
|---|---|
| `changes` | Each field the send changes, with its old and new value. |
| `eagleKeeps` | Fields where eagle-api ignores DEMI's value, so Eagle ends with another one. |
| `levelNotSent` | DEMI asks for one level and Eagle ends at the other. It should not appear for projects, organizations and documents. |
| `doneBeforeFailure` | What the send already did to Eagle before it failed or held. |
| `waitsFor` | The records a held send waits for. |
| `sideEffects` | What else the send moves, such as Update images or the rows queued after it. |

- Documents Eagle owns that DEMI holds down (`levelHeldAt`), a released one included, are checked against Eagle's current level. The next staff write takes such a row over and sends DEMI's level. Its entry carries `notTakenOver`.
- Sealed documents are only counted, under `sealed`. Their DEMI and Eagle ids print as `[sealed]`, wherever another entry names them.
- It does not find another document in the project that points at the same file, to which eagle-api answers 409. It does not replay eagle-api's text checks on an Update.
- Read every `would-publish`, `would-unpublish` and `levelNotSent` entry before a kind's switch goes on.

#### Queue named rows again

`src/scripts/sync-out-pending.js --repair` queues every pending row of a kind. A repeatable `--id <row id>` limits it to the rows named.

```
scripts/demi-devbox.sh run --env <env> -- 'AzureWebJobsStorage__accountName=<account> SYNC_OUT_QUEUE=<queue> SYNC_OUT_EAGLE_ENABLED=true SYNC_OUT_EAGLE_PROJECT_ENABLED=true node src/scripts/sync-out-pending.js --kind project --repair --id <id> --id <id>'
```

- An id that is not on the pending list fails the run before anything is queued, and the error names it.
- `--id` with no value is refused, because dropping it would repair every row.
- `--id` without `--repair` queues nothing. It fails when a named row is not pending, so it works as a check before the send.
- `--kind commentPeriod` refuses `--id`, because its ENGAGE checks queue rows of their own.
- With the kind's switch off, the chosen rows are reported as failed and nothing is queued.

The devbox run sets none of the settings in the command. `<account>` is the API's storage account, and `<queue>` its `SYNC_OUT_QUEUE`. A kind other than `project` needs its own switch (see the kind table under Sync-out), and rows with no Eagle id need `SYNC_OUT_EAGLE_NATIVE_ENABLED=true`.

Queued is not sent. The worker drops the message while its own switch for the kind is off, and the row stays pending.

#### Release taken-over documents to Eagle

`src/scripts/release-document-takeover.js` returns documents DEMI took over to Eagle's ownership, so eagle-api can be the writer again. It keeps every level Eagle cannot hold. It works on rows whose `id` equals their `eagleId`; documents DEMI created are never touched.

1. Check that nothing is owed. If it lists rows, run it again with `--repair` and wait for the send:
   ```
   scripts/demi-devbox.sh run --env <env> -- 'node src/scripts/sync-out-pending.js --kind document'
   ```
2. Dry run. It lists each row with its class and writes nothing:
   ```
   scripts/demi-devbox.sh run --env <env> -- 'node src/scripts/release-document-takeover.js'
   ```
3. Release. Use an unused prefix under `/home/demi`, because only `/home` survives a devbox stop:
   ```
   scripts/demi-devbox.sh run --env <env> -- 'node src/scripts/release-document-takeover.js --live --out /home/demi/<prefix>'
   ```
4. Copy `<prefix>.ids` into the eagle-api pod, for example to `/tmp/<prefix>.ids`. Run the re-push as a dry run, then with `--live`. It rebuilds each row from Eagle's record with its labels:
   ```
   oc --context <context> -n <namespace> exec deploy/eagle-api -- node scripts/demi-repush.js --kind document --ids-file /tmp/<prefix>.ids
   oc --context <context> -n <namespace> exec deploy/eagle-api -- node scripts/demi-repush.js --kind document --ids-file /tmp/<prefix>.ids --live
   ```
5. Verify. Exit 1 means a row is listed:
   ```
   scripts/demi-devbox.sh run --env <env> -- 'node src/scripts/release-document-takeover.js --verify --release-file /home/demi/<prefix>.release.json'
   ```

A release sets `sourceSystem: 'eagle'` and drops `sources`. In `syncOut.eagle` it drops the send state (`published`, `featured`, `status`, `claim`, `claimedAt`, `error`, `failedAt`, `failedVersion`, `eagleDeleted`) and keeps `sentVersion`, `sentAt` and `droppedIds`. `<prefix>.ids` holds one id per line for the re-push. `<prefix>.release.json` records each released row and its hold, and `--verify` reads it.

Each row gets the first class that matches:

| Class | Row state | What happens |
|---|---|---|
| `kept: sealed` | own read holds `compliance` | nothing; an Eagle push never reopens a row DEMI owns |
| `kept: deleted in DEMI` | deleted in DEMI, not in Eagle | nothing; it stays owned and flagged |
| `refused: not sent` | send claim open, or `sentVersion` differs from `syncVersion` | nothing |
| `refused: no echo yet` | sent, but no `sources.eagle` yet | nothing |
| `released: deleted in Eagle` | Eagle deleted it | stored deleted and capped at staff; not in `.ids` |
| `released: hold kept (team)` | level 1 with `team` | released, hold kept or stamped with the reason `release: level Eagle cannot hold` |
| `released: hold kept (idir)` | level 3 | the same, and `levelThreeReleasedAt` is set, so the re-push keeps level 3 |
| `refused: Eagle level differs` | own read not the same access as Eagle's. A held level-2 row is the exception: with an eagle-admin hold it is refused only when Eagle's copy is public or IDIR; with any other hold it is not refused when Eagle's copy has no ladder token and no privileged name | nothing |
| `released` | no hold, or a hold with an eagle-admin reason; also a level-2 row with an eagle-admin hold whose Eagle copy is neither public nor IDIR | released; that hold is dropped |
| `released: hold kept (takedown)` | any other hold, or a hold with no reason; also a level-2 row with such a hold whose Eagle copy has no ladder token and no privileged name, as old imported documents keep their project roles after an unpublish | released; the hold stays |
| `refused: row changed during the run` | the row moved while the script ran | nothing |

Own level is `ownRead`, else `read`. Eagle's level is what the re-push rebuilds from `sources.eagle.read`. A takedown hold survives release, so a later publish in Eagle cannot open the document.

The re-push keeps a held level when Eagle's copy has no ladder token and no privileged name.

Only the reasons `Unpublished in eagle-admin` and `Comment attachment rejected` drop a hold. They are eagle-admin's own reasons, and a takedown must never use either.

- `refused: not sent`: run `sync-out-pending.js --kind document --repair` as in [Queue named rows again](#queue-named-rows-again), with `SYNC_OUT_EAGLE_ENABLED=true` and `SYNC_OUT_EAGLE_DOCUMENT_ENABLED=true`. Wait for the send, and run the release again.
- `refused: no echo yet` and `refused: Eagle level differs`: the row is already sent, so `--repair` queues nothing. Save the document in DEMI, which raises the version and sends it again, or re-push its id from the eagle-api pod while DEMI still owns the row, which refreshes only `sources.eagle`. Then run the release again.
- `refused: row changed during the run`: run the release again with an unused prefix.
- A document deleted in Eagle and edited later in DEMI stays `refused: not sent` and stays owned.
- If nothing but `released: deleted in Eagle` rows were released, `.ids` is empty and `demi-repush.js` refuses it; skip step 4.
- Both files are updated after each row. A write error stops the run and names the row to check by hand; run again with an unused prefix. Keep both files until verify passes, because a later run cannot list released rows.
- Exit codes: 0 done, 1 `--verify` listed a row, 2 error. Refused rows do not change the exit code, so read the summary line.

Rollbacks, by piece:

- Sync-out switches off: supported at any time. Saves still take rows over, and the versions stay owed. After the switch is back on, `sync-out-pending.js --kind <kind> --repair` sends them, run as in [Queue named rows again](#queue-named-rows-again) with that kind's switches; the timer only lists them.
- eagle-admin back to a tag that writes documents through eagle-api: supported with the steps below. The release runs before that tag is deployed, so no eagle-api write lands on a row DEMI owns.
  1. Document sync-out is on and `sync-out-pending.js --kind document` lists nothing. If it lists rows, run it with `--repair` as in [Queue named rows again](#queue-named-rows-again) and wait.
  2. Run the dry run, then the live release (release steps 2 and 3). Keep `<prefix>.ids`, `<prefix>.release.json` and the dry-run listing.
  3. Run the re-push (release step 4).
  4. Run `--verify` (release step 5). It must list nothing before the older eagle-admin is deployed.
  5. Run the dry run (release step 2) again. It must list no `refused:` row, because `--verify` does not show refused rows and they do not change the exit code.
     - Retry a refused row once with the remedies above. If it is still refused, stop and raise it with the DEMI owner before the deploy.
     - One refusal does not stop the deploy: a document Eagle does not hold. Its PUT answers 404, sync-out records the version as sent and logs `Eagle has no <eagleId>, not sent`.
     - That row stays `refused: no echo yet`, because a new save sends it to the same 404 and a re-push has no Eagle record to push. It stays DEMI-owned; list it for the DEMI owner.
     - A test environment seeded from another Eagle can show such rows.
     - Skipping this step leaves such a row owned by DEMI. Edits made to it in the older eagle-admin then land in Eagle and do not show in DEMI.
  6. Deploy the older eagle-admin tag.
  7. Run the dry run again. A browser still on the newer eagle-admin between steps 2 and 6 may have taken a row over again. Once sync-out has sent such a row, repeat steps 2 to 5 for it with an unused prefix.
- A save made before step 2 is sent before the release. A save by the older eagle-admin after step 6 lands in Eagle and reaches DEMI through the normal push, capped by any kept hold.
- DEMI back to a build without document take-over: supported only after the eagle-admin rollback has finished. Roll forward instead. While an eagle-admin that writes documents to DEMI is live, the older build:
  - answers a delete of an Eagle document with 409;
  - refuses a publish above a closed project with 409;
  - opens a sysadmin-only document to staff on a level-2 request;
  - lets Eagle's next push overwrite DEMI's edits;
  - has no level-3 hold rule.
- eagle-edge: while an eagle-admin that writes documents to DEMI is live, the edge write list `demiApiWritePrefixes` must hold `/demi/api/documents/`. Without the entry Front Door refuses the write and the caller gets a 404. The list is append only.
- Rows deleted in DEMI, sealed rows, held `team` and `idir` rows and takedown holds stay with DEMI after a release. Raising one needs DEMI's level route.

`test/sync-out-triggers.test.js` sits at the test root beside `test/sync-out/sync-out.test.js`.

### The generic base stays thin

Shared code is the read `SPEC`, `writeHandler`, `_write.js` and `_schema.js`. Each object's creates, updates and actions are explicit, with no "patch any catalogued field" path. Read-only objects such as the sitemap get no domain module.

### Checklist: add an object

1. Tracker row: rules with eagle-api `file:line`, role scopes per route, field ownership per phase.
2. New fields in `src/vis/catalog/<entity>.js`, and `catalog/index.js` if the entity is new.
3. `src/repositories/<kind>.js`.
4. `src/domain/<kind>.js`: `SCHEMA`, write functions, rules, and `writeRow` with audit actions. Fields that a sync-out consumer reads follow the rule in "The four layers" under Layering.
5. `src/controllers/native/<kind>.js`: read `SPEC` and `writeHandler` wrappers.
6. `src/http/routes.js` entries under the slice's `// port: <kind>` anchor, with guards per route.
7. `src/swagger/swagger.yaml`.
8. Tests: `test/domain/<kind>.test.js`, a new `test/controllers/native/<kind>-write.test.js`, and `test/controllers/route-inventory/<kind>.js`.
9. README line under its `port: <kind>` anchor in "Parity with eagle-api".
10. Flip slice: ownership move in the ingress, the push-does-not-overwrite test, and sync-out if needed. It ships with the eagle-admin caller move.
11. Retire slice.

### Trade-offs

1. The router stays a catch-all (`src/http/router.js`). The cost is that every pull request touches `routes.js`, swagger and the inventory table.
2. Only mechanics are shared. Rules are explicit per object, because a generic update path caused the ACL bypass.
3. With about 15 objects the cost is three helpers plus up to 13 domain modules, each with real rules. Read-only objects get none, and so do the dropped topic and vc.
4. The hand-rolled schema needs no dependency. Switch to ajv only if nested schemas spread.
5. The layering test, `test/domain/layering.test.js`, is a text scan. It catches forgetting, not intent (same stance as `router-source.js`).

## Rules that hold for every object

- Visibility is a level on the document, read through the catalog (`src/vis/catalog/*.js`) and predicates (`src/vis/predicates.js`). A publish or unpublish is a level change, not a boolean, except where a rule below says otherwise.
- Direction flips per object. Before its flip, eagle-api pushes the object into DEMI through the `/eagle/<kind>/:eagleId` mirror routes (`requireEagleMirror`).
- After the flip, DEMI is the source of truth: `src/sync-out` pushes the object to eagle-api, its mirror ingress retires, and eagle-api is a read replica until retired. Never leave an object with two writers, and record the owner of every field during the flip.
- Order per object: Dark, Flip, Retire, as defined in How to work this file.
- Nothing writes into Eagle Mongo directly. While eagle-api is live, a DEMI write that Eagle still needs goes back through eagle-api's API from `src/sync-out`, as comment periods do.
- Field-level redaction happens at the response boundary, never in `getById`.
- Audit log on every staff write, through the existing path used by `src/controllers/nosql/document.js`.
- Public reads stay anonymous and cached as the existing read routes are. Staff writes carry the same role gates eagle-api applied (sysadmin, staff, project-specific) unless a rule below records a deliberate change.

## Objects

### Pins

Status: DEMI half of F1 built (c661dfb2; Dark slice b9e4685f, rules 38950fd4). `PUT /projects/:id` applies the pin rules in `src/domain/project-pins.js`.

Storage: `pins` is a field on the project document, holding organization ids. Project reads return each pin as `{_id, name, province}` through `labelPins` in `src/domain/project-pins.js`. Anonymous callers see `pins` when `pinsRead` includes `public` (`pinsPublished` in `src/vis/predicates.js`).

`pinsRead` has maxVis 0 (`src/vis/catalog/projects.js`). eagle-public react reads pins through `GET /demi-projects/:id` (`src/app/api/api.ts`).

Design: a pin is an organization, so DEMI has no pin routes. A pin is only the link "organization X is pinned to project Y" plus a published flag, and that link lives on the project.
- Organization create and update: the Organizations section below. This section adds no organization rules.
- `PUT /projects/:id` accepts `pins` (a list of organization ids) and `pinsPublished` (boolean). The route keeps its project guard, `[authMiddleware, requireWrite]`.
- Every id in `pins` must exist in the organizations table. Otherwise the PUT returns 400 and lists the unknown ids. This is a foreign-key check.
- DEMI has no `POST`, `DELETE` or `PUT` route under `/projects/:id/pins`. eagle-api's `/project/:id/pin` sub-routes edit an array; DEMI does not copy them.
- Reads: eagle-public and eagle-admin get pins from the project read, `GET /projects/:id`. There is no `GET /projects/:id/pins`.

Rules:
- `pins` replaces the stored list. De-duplicate the ids before the check and the write. Order is kept.
- The stored value is the id list. The project read returns each pin as `{_id, name, province}`, resolved from the organizations table.
- `pinsPublished` true adds `'public'` to `pinsRead` and false removes it, for the whole list, not one pin (eagle-api `pins.js`).
- When the list is unpublished, the public response is `[]`. This deliberately differs from eagle-api's `[{total_items: 0}]`.
- Publishing a pin requires its organization to be published, else 409. For `pinsPublished` true, every organization in `pins` must be published (`src/domain/project-pins.js`).
- The publish check covers only the ids being added, or the whole list when it goes from unpublished to published. So a list holding an organization unpublished later can still shrink. The unknown-id 400 and the 403 role rule from (c) below are built in the same module.

Ownership per phase:
- Flip: `pins`, `pinsRead` and `pinsHistory` are in `DEMI_ONLY_FIELDS` in `src/ownership/project.js`, so an Eagle push or re-seed keeps the stored list. A row with no stored copy starts from the pins Eagle sent.
- A PUT that sends back what the caller's read shows changes nothing. Stored ids the caller cannot read stay on the list.
- PUT copies `pins` and `pinsRead` onto the other row of a Track and `eagle-<id>` pair, as it copies `tags`.
- Sync-out: none. No client reads pins from eagle-api: eagle-admin reads them from DEMI's project (`pins.resolver.ts`, `showPins` in `pins-list.component.ts`), and so does eagle-public (`api.ts`).

Open before build:
- (a) Resolved: the label read exists as `listOrganizationLabels` in `src/repositories/lists.js`, selecting `c.id, c.name, c.province` with key `id`; the domain maps `id` to `_id`.
- (b) Resolved: DEMI never returns `pinsRead` (maxVis 0), so eagle-admin reads `pinsPublished` from `GET /projects/:id` (`showPins` in `pins-list.component.ts`).
- (c) The eagle-api pin publish and unpublish guard is `staff, sysadmin`. In DEMI the flag rides on project PUT, whose `requireWrite` guard admits the `demi-service-write` service key, which pin edits keep out on purpose.
- (c) rule: the domain policy for project PUT rejects a change to `pins` or `pinsPublished` with 403 unless the caller holds `sysadmin`, `staff` or `project-system-admin`. A service key may update other project fields but never pins. eagle-api pin routes retire after F1.

Guard note, checked against eagle-api `origin/develop` `swagger.yaml`: `PUT /project/{projId}` lists `project-system-admin` alone. Of the pin sub-routes, `POST /project/{projId}/pin` and `DELETE /project/{projId}/pin/{pinId}` list it, and `pin/publish` and `pin/unpublish` do not. So the role is already on the project PUT and needs no pins-only rule.

The `project-system-admin` role is kept. DEMI route guards accept it only on the routes where eagle-api's `x-security-scopes` lists it, copied per route into the route-inventory table. It never bypasses route scopes or record-level access the way `sysadmin` and `staff` do.

`AUTHENTICATED_ROLES` in `src/helpers/access-sql.js` does not include it, and `src/middleware/auth.js` only calls `isAuthenticatedRole`. The role is held by 23 of 26 active prod users and 2 of 11 test users, measured 2026-10-14 from 90 days of eagle-api audit rows. Every holder also has `sysadmin`, so the role admits no extra user; revisit only if Keycloak is cleaned up.

Caller: eagle-admin `ProjectService` pins methods (add, delete, publish, unpublish). Each reads the project fresh, then sends one project PUT carrying `pins` or `pinsPublished`.

### Comment periods

Status: done (ab0292ec)

Reads and the mirror write routes (Eagle, and the ENGAGE ingest for ENGAGE-sourced periods) sit in `routes.js`. Dark: the five write routes are served under the `port: comment-periods` anchor, rules in `src/domain/comment-periods.js`. Handlers sit in `src/controllers/native/comment-periods-write.js`, apart from the reads because the summary read answers `res` itself.

`src/sync-out/eagle.js` calls eagle-api `GET`, `PUT`, `DELETE` and `POST /commentperiod` to write back into Eagle.

Target routes: `POST /comment-periods`, `PUT /comment-periods/:id`, `DELETE /comment-periods/:id`, `PUT /comment-periods/:id/publish`, `PUT /comment-periods/:id/unpublish`. Then rewire `src/sync-out/eagle.js` so DEMI is the writer and Eagle receives the mirror (F2).

Guards: every route is `[authMiddleware, requireRole('staff', 'sysadmin')]`, from eagle-api `swagger.yaml`.

Business rules (eagle-api `api/controllers/commentperiod.js`):
- Create copies isMet, metURL, metURLAdmin, metBannerImageUrl, dateCompleted, dateStarted, instructions, informationLabel, commentTip, milestone, openHouses, relatedDocuments and project from the body. DEMI takes `projectId` (required, a project DEMI holds, else 400) for `project`, and stores `''`, `null` or `[]` for an omitted field.
- Create sets `commentIdCount` 0, `addedBy` and `dateAdded`. DEMI also sets `updatedBy` and `dateUpdated`, `sourceSystem: 'demi'`, `eagleId: null` and a UUID id, and answers 201.
- Create reads staff and sysadmin, plus `public` when `isPublished` is true. DEMI caps that under the project's read like the mirror does, answers 409 when `isPublished` is true under a non-public project, and ignores `read` in the body.
- The uncapped read is kept in `sources.demi.read`, which the project ACL cascade reads for a DEMI row (`aclRowsForProject`).
- PUT copies commentTip, dateCompleted, dateStarted, isMet, instructions, informationLabel, metURL, metBannerImageUrl, milestone, openHouses and relatedDocuments, and stamps `updatedBy` and `dateUpdated`. It never moves `project`; in DEMI a `projectId` key is a 400. DEMI keeps `dateAdded`, answers 404 for a missing row, and 400 for an empty body.
- DELETE is a hard delete (`findOneAndDelete`). DEMI removes the row on the revision it read, after narrowing the period's comments to staff (`DELETED_CEILING`). A period with an `eagleId` is kept instead, as a DEMI-owned row with `isDeleted: true`, `isPublished: false` and `read` capped at `DELETED_CEILING`, and queued, so sync-out deletes Eagle's copy.
- The comment period reads by id, by project and by id list leave `isDeleted` rows out. An Eagle comment push and a staff comment status change read the period with `includeDeleted`, so a comment under a deleted period is still stored and vetted at staff level. The reconcile walk lists and counts every period, deleted ones included (`listEveryByProject`, `countEveryByProject`).
- Publish and unpublish act on the period's own `read` and `isPublished` only (eagle-api `actions.js`).
- Each write records an action (`Post`, `Put`, `Delete`, `Publish`, `Unpublish`). DEMI writes `commentPeriod.create`, `.update`, `.delete`, `.publish` and `.unpublish`, with `detail.fields` holding field names only.
- `openHouses` (objects of strings) and `relatedDocuments` (strings) are checked in the domain module, since `_schema.js` has no type for them.

Decisions:
- PUT ignores `read` and `isPublished` from the body, from which eagle-api recomputes `read`. Visibility moves only through publish and unpublish, per "Where authorization lives" above.
- A staff write to an ENGAGE period (`sourceSystem: 'engage'`) is a 409, `conflict` in `controllers/native/write.js`. The refusal comes from the row's state, not the caller's role.
- Publish does not change the comments' own ACL, as in eagle-api. It re-derives their stored `read` from the period's through `comments.setAclForPeriod`, as the Eagle mirror does on every eagle-api publish (`cascadeToComments`).
- Without that cascade, comments of an unpublished period stay readable through `/search?dataset=Comment`. A failed cascade answers 500 and the period stays written; a retry runs the cascade again.
- Publishing above the project's level is a 409, rather than a silent cap.
- Ownership: a DEMI update, publish, unpublish or delete of an Eagle-mirrored period sets `sourceSystem: 'demi'` and stores the period's own read in `sources.demi.read`. The project ACL cascade derives the row from that read, and the stored read stays capped under the project's.
- Eagle push onto a DEMI-owned period (`eagleOwnedOnto` in `controllers/nosql/comment-period.js`): 200, and only `eagleId`, `sources.eagle`, Eagle's staff-side fields other than `metURLAdmin`, `milestone` and `dateUpdated`, and a higher `commentIdCount` change. Fields DEMI writes stay as DEMI wrote them.
- Before sync-out first sends a taken-over period, an Eagle publish, unpublish or delete echo applies to it and raises `syncVersion` (`takenOverUnsent`, `echoedRead`). Only eagle-api writes produce an echo. After the first send, echoes change none of them.
- Sync-out sends the period's own level as `isPublished`. A period under a notification parent, or whose project row is gone, takes its Eagle parent id from `sources.eagle.project`.
- Accepted gap: sends of DEMI rows need `SYNC_OUT_EAGLE_NATIVE_ENABLED`, which is `false` on prod. A taken-over or DEMI-created period stays unsent while it is off, so DEMI edits do not reach Eagle. Eagle text edits to a taken-over period stop landing on it.
- `nextCommentId(periodId, projectId?)` in `repositories/comment-periods.js` is the atomic counter comment create calls. It is a Cosmos patch increment conditioned on `commentIdCount` being a number, else a set to 1 conditioned on it not being one, retried three times.
- It answers the count after the increment, as eagle-api's `$inc` does.

Caller: eagle-admin `CommentPeriodService` (`add`, `save`, `delete`, `publish`, `unPublish`) writes to `comment-periods` through `DemiApiService`. DEMI's PUT ignores `isPublished`, so `save` then sends the `publish` or `unpublish` action when the saved row differs from the requested state.

### Comments

Status: done (b3ebe499)

Reads, the export and the Eagle mirror write route sit in `routes.js`. Dark: the three write routes are served under the `port: comments` anchor, rules in `src/domain/comments.js`, handlers in `src/controllers/native/comments-write.js`. `POST /public/comment` has no caller and is not ported.

Target routes: `POST /comments`, `PUT /comments/:id`, `PUT /comments/:id/status`.

Guards: every route is `[authMiddleware, requireRole('staff', 'sysadmin')]`, from eagle-api `swagger.yaml`.

Business rules (eagle-api `api/controllers/comment.js`):
- Status sets read: `Published` adds `public`; `Pending`, `Deferred` and `Rejected` are staff only; `Reset` is stored as `Pending`, staff only. Any other status leaves `read` alone in eagle-api; DEMI answers 400 for it.
- Create copies author, comment, dateAdded, dateUpdated, documents, eaoNotes, eaoStatus, isAnonymous, location, period, proponentNotes, proponentStatus, publishedNotes, rejectedNotes, rejectedReason and valuedComponents, and sets `write` and `delete` to staff and sysadmin.
- DEMI takes `periodId` (a period DEMI holds, else 400) for `period`, stamps `dateUpdated`, and defaults `dateAdded` to now and `isAnonymous` to true. It answers 201 with a UUID id, `sourceSystem: 'demi'` and `addedBy`/`updatedBy`. DEMI rows carry no `write` or `delete` list; the route guards hold that rule.
- With no `eaoStatus`, eagle-api leaves the model's `read` default (`project-system-admin`); DEMI stores `eaoStatus: 'Pending'` and reads staff only, so the comment shows in the Pending lists.
- `commentId` is the period's `commentIdCount` after an atomic increment. DEMI calls `commentPeriods.nextCommentId` after the body and period check, so a refused body takes no number.
- `datePosted` is kept only when the comment is created `Published`.
- `documents` and `valuedComponents` entries must be ids. eagle-api's check returns from a `forEach` callback, so a bad id does not stop the save; DEMI answers 400 naming the field.
- PUT copies isAnonymous, datePosted, eaoNotes, eaoStatus, submittedCAC, proponentNotes, proponentStatus, publishedNotes, rejectedNotes and rejectedReason, and stamps `dateUpdated`. Documents are not updated; in DEMI a `documents` key is a 400. DEMI also stamps `updatedBy` and answers 404 for a missing row and 400 for an empty body.
- Status sets `eaoStatus`, read, `dateUpdated` and `updatedBy`. The eagle-api body is `{status: {status}}`; DEMI's is `{status}`.
- Each write records an action (`Post`, `Put`, `Status`). DEMI writes `comment.create`, `.update` and `.setStatus`, with `detail.fields` holding field names only.

Questioned:
- PUT moves read through `eaoStatus`, so two routes set the status. Kept for parity.

Decisions:
- A comment's read is its status read capped under its period's (`eagleReadUnder`), as the mirror does: a `Published` comment under an unpublished period reads staff only, without a 409. A DEMI row keeps its own read in `sources.demi.read`, and `comments.aclRowsForPeriod` hands that to the period cascade, so publishing the period opens it.
- Ownership: a DEMI update or status change of an Eagle-mirrored comment sets `sourceSystem: 'demi'` and stores the comment's own read in `sources.demi.read`: the Eagle copy's read, else the read its status gives. A missing `eaoStatus` becomes `Pending`.
- Eagle push onto a DEMI-owned comment (`upsertKeepingDemiRows` in `controllers/nosql/comment.js`): 200, and only `eagleId`, `sources.eagle` and Eagle's `commentId` change. Text, status and read stay as DEMI wrote them.
- The nightly reconcile does not count a taken-over comment as `eagleOnly`, and leaves it out of `aclMismatch`, because DEMI sets its read.
- Accepted gap on prod: `SYNC_OUT_EAGLE_COMMENT_ENABLED` is `true` on test, so a DEMI moderation or a comment created in DEMI reaches Eagle there. On prod it is `false`, so neither reaches Eagle.
- Attachments do not use the comment switch: a staff level move takes the attachment over, and the document kind sends it. That works on test. On prod `SYNC_OUT_EAGLE_ENABLED` is `false`, so nothing is sent.
- With the switch on, the queued DEMI row PUTs over newer Eagle edits.

Caller: eagle-admin `CommentService`. `add` uploads attachments to eagle-api, then creates the comment in DEMI with their ids in `documents`. `save` PUTs the comment to DEMI. DEMI moves an attachment on `PUT /documents/:id/level`, level 4 for `Published` and level 2 for `Rejected`, and writes its `eaoStatus` (see Documents).

### Project groups

Status: done (5ccd2bf3). DEMI half of F4 built (8b926aa6).

`GET /groups`, `GET /groups/:id` and the Eagle mirror route sit in `routes.js`. Dark: the six routes are served under the `port: groups` anchor, rules in `src/domain/groups.js`. Write handlers sit in `src/controllers/native/groups-write.js`, the members read in `src/controllers/native/groups.js`.

Target routes: `GET /groups/:id/members`, `POST /groups`, `PUT /groups/:id`, `DELETE /groups/:id`, `POST /groups/:id/members`, `DELETE /groups/:id/members/:userId`.

Guards: every route is `[authMiddleware, requireRole('project-system-admin', 'sysadmin', 'staff')]`, from eagle-api `swagger.yaml`.

Business rules (eagle-api `api/controllers/projectGroup.js`):
- A group belongs to one project and reads `project-system-admin`, `sysadmin` and `staff`. DEMI takes `projectId` (a project DEMI holds, else 400) in the body and caps that read under the project's (`eagleReadUnder`, as the mirror does), never opening it to `public`.
- DEMI keeps the uncapped read in `sources.demi.read` for the project cascade (`groups.setAclForProject`). The row carries no `write` or `delete` list; the route guards hold that rule.
- `name` defaults to an empty string (Group model). Create answers 201 with a UUID id, `sourceSystem: 'demi'`, no members, and `addedBy`/`updatedBy`/`dateAdded`/`dateUpdated`.
- DELETE is a hard delete (`findOneAndDelete`); DEMI removes the row on the revision it read. A group with an `eagleId` is kept instead, flagged `isDeleted`, DEMI-owned, at level 2.
- Removing a member is a `$pull`. An id the group does not hold answers 200 and writes nothing.
- The members read returns the group's members through the users read: DEMI runs `GET /users` limited to the member ids, so sort keys, paging, `count`, redaction and the `users.list` audit are the users read's. A missing group is a 404 where eagle-api answers `[{ total_items: 0 }]`.
- Each write records an action (`Add`, `Put`, `Delete`, `Add GroupMember`, `Delete GroupMember`). DEMI writes `group.create`, `.update`, `.delete`, `.addMembers` and `.removeMember`; update carries field names only, the member writes the user ids.

Decisions:
- PUT applies the whole body in eagle-api. DEMI takes `name` only; members move through the member routes, and any other key is a 400.
- Adding members allows duplicates in eagle-api. DEMI adds only ids the group does not hold, recomputed on the re-read row after a lost etag race; a body that adds nothing writes nothing. The body is `{ members }` (at most 100 ids), not a bare array.
- Ownership: any DEMI write sets `sourceSystem: 'demi'` and copies Eagle's own read, less `public`, into `sources.demi.read`, or the default group read when Eagle sent none. The project cascade and the reconcile both derive a DEMI-owned row from that read.
- Eagle push onto a DEMI-owned group (`upsertKeepingDemiRows` in `controllers/nosql/group.js`): 200, only `sources.eagle` and the push stamp change. Name, members, read and the delete flag stay as DEMI wrote them.
- An Eagle delete of a DEMI-owned group changes only the raw copy. A group DEMI created has no `eagleId`, so no Eagle push ever reaches it.
- Flip: eagle-admin writes groups through DEMI, so each group it edits is DEMI-owned, and a late eagle-api push cannot undo that edit. Untouched groups keep following Eagle.
- Sync-out: none. Neither eagle-public line (`react`, `develop`) reads groups, and eagle-admin reads them from DEMI.
- Tests: `test/controllers/nosql/eagle-new-kinds-push.test.js` (push leaves DEMI fields, DEMI write then a later Eagle push keeps members), `test/domain/groups.test.js` (takeover, flagged delete), `test/scripts/reconcile-eagle.test.js` (taken-over group read).

Caller: eagle-admin `UserService` (`addGroup`, `renameGroup`, `deleteGroup`, `addGroupMembers`, `removeGroupMember`), called from the project groups screens. Member adds go in bodies of at most `DEMI_MAX_IDS` (100) ids, one after another.

### Updates (recent activity)

Status: done (dda7c901)

Reads and the Eagle mirror route sit in `routes.js`. Dark: the three write routes are served under the `port: updates` anchor, rules in `src/domain/updates.js`, handlers in `src/controllers/native/updates-write.js`. Guards: `[authMiddleware, requireRole('project-system-admin', 'sysadmin', 'staff')]`, eagle-api's `swagger.yaml` scope plus `sysadmin` and `staff`.

Target routes: `POST /updates`, `PUT /updates/:id`, `DELETE /updates/:id`.

Business rules (eagle-api `api/controllers/recentActivity.js`, `api/helpers/updateRules.js`):
- The read follows the status alone: `published` is public plus staff and sysadmin, anything else staff and sysadmin, capped under the parent project or notification (`update-parent:readUnder`). With no status, `active: true` publishes, as `applyStatus` derives it; no status and no `active` is a draft.
- Publishing with no `publishDate` stamps now, unless the row was already live; a null `publishDate` on PUT keeps the stored one.
- Create starts unpinned and ignores `_id`, `read`, `notifiedAt` and `pinned`; `notificationName` is kept only on the type `Project Notification Public Comment Period`.
- Field checks are `updateRules.validate`. A published update's documents must be public (anonymous `documents.listByIdsUnscoped`), except its own uploads, and except on a pin toggle.
- Image cascade (`src/domain/update-images.js`, eagle-api `updateImages.js`): publishing an update first publishes its own uploads (`documentSource: 'UPDATE'`, same parent), and a failed save reverts them. This runs only when the update's parent-capped read is public. An image never rises above its project: `setLevel` keeps a widen above the project in `ownRead` and caps `read` at the project. eagle-api has no cap.
- After a save, uploads no published update shows (`updates.listShowingDocuments`) go back to level 2. On a live update that is only the images it dropped; otherwise, and on DELETE, it is all of its images.
- Each move also corrects the search index and chunks, and is audited as `record.widen` or `record.narrow`. Dark: the next Eagle push of such a document carries Eagle's level, held below a DEMI narrow by `levelHeldAt`.
- PUT `_etag` is the client's loaded version: a moved row is a 409. A body with neither `status` nor `active` keeps the status.
- DELETE archives: status `archived`, `active` false, `public` pulled.
- A DEMI row keeps its own read and status in `sources.demi`. The project cascade (`helpers/update-acl.js`) re-derives such a row from them, not from `sources.eagle`, and publishes the own uploads of one it leaves public. Going private, `documents.setAclForProject` caps those images.
- Ownership: a DEMI edit or archive of an Eagle-mirrored Update sets `sourceSystem: 'demi'` and stores its own read and status in `sources.demi`. A later Eagle push (`upsertKeepingDemiRows` in `controllers/nosql/update.js`) changes only `eagleId` and `sources.eagle`, so the headline and the other fields stay.
- The ACL drift check leaves a taken-over Update out, because DEMI owns its read.
- A published DEMI row is announced by `announce-updates.js` once due, like a mirrored one.

Open:
- `parity-map.js` `recent-activity-top` sorts on `publishDate`; Eagle's pinned-first order needs a second sort key `/updates` does not take.

Caller: eagle-admin `RecentActivityService` in `recent-activity.ts` (`add`, `save`, `togglePin` as a PUT of `pinned`, `archive` as the DELETE, which sets status `archived`).

### Documents

Status: in progress (feat-port-f10-takeover)

Documents are DEMI rows made by intake, the seed, Eagle's push and staff upload. Staff write them through `PUT /documents/:id`, `PUT /documents/:id/level` (`PUT /documents/:id/published` is a deprecated alias) and `DELETE /documents/:id`, all `requireWrite`.

- A staff write takes an Eagle row over, as described under Sync-out. The 409 for a row Eagle holds is gone.
- `DELETE` flags the document and narrows it to staff. It never purges a row; `?purge=true` is sysadmin only (see `/demi/runbooks/takedown/` "2. Purge the search index"). It needs no parent check, because a delete only narrows.
- A level move stores the requested level in `ownRead` and writes `eaoStatus`. The route answers 409 only when a widen has a missing parent.
- A narrow stamps `levelHeldAt` and stores the reason in `levelHeldReason`. An Eagle push can lower a held row but not raise it, and a widen to level 4 clears both. A reason from eagle-admin never replaces another reason on a held row.
- A request for level 2 or below, on a read with no ladder token such as `['sysadmin']`, whose reason is `Unpublished in eagle-admin` or `Comment attachment rejected`, leaves `read` and `ownRead` as stored and sets `Rejected`. Any other reason widens the read as usual.

A widen above the parent's level answers by parent:

| Parent | Result | What reopens it |
|---|---|---|
| Project at or above the level | 200; `read` and `ownRead` hold the level | not capped |
| Project below the level | 200; `ownRead` holds the level, and `read`, the index entry and the chunks are capped at the project | a project publish through the cascade reopens the row and index entry; the chunks follow through the re-stamp queue, with no second request |
| Notification | 200; not capped, and every document reader except the file link (`/documents/:id/download`) of a public document hides the row from a caller who cannot read the notification. A hidden notification hides records filed under its DEMI id and under its Eagle id | the notification's own `read` |
| Missing | 409; a narrow works | none |

The consumer sends `ownRead` in every case, so Eagle's copy is public while eagle-api hides it under a closed parent. Every eagle-admin document screen sits under a project or notification route, so staff cannot reach a document with a missing parent.

### Project notifications

Status: done (251ab222)

`GET /notifications`, `/notifications/:id` and the Eagle mirror route sit in `routes.js`. Dark: the four write routes are served under the `port: notifications` anchor, rules in `src/domain/notifications.js`, write handlers in `src/controllers/native/notifications-write.js`.

Target routes: `POST /notifications`, `PUT /notifications/:id`, `PUT /notifications/:id/publish`, `PUT /notifications/:id/unpublish`.

Guards: every route is `[authMiddleware, requireRole('staff', 'sysadmin')]`, from eagle-api `swagger.yaml`; publish and unpublish borrow the PUT's.

Business rules (eagle-api `api/controllers/projectNotification.js`):
- A notification reads, writes and deletes as SECURE_ROLES, `sysadmin` and `staff` (eagle-api `constants.js`). DEMI stores that read, and the route guards replace the `write` and `delete` lists. No project caps the read: `associatedProjectId` is a loose reference (`repositories/notifications.js`).
- Create copies the body and answers 201. DEMI answers with a UUID id, `sourceSystem: 'demi'`, `eagleId: null`, and `addedBy`/`updatedBy`/`dateAdded`/`dateUpdated`.
- PUT replaces every field, each defaulted when missing: `value || default`, and `isMet ?? false`. A missing row is a 404. DEMI changes only the fields the body names; see Decisions.
- `?publish=true` on POST or PUT adds `public`, `false` on PUT removes it, absent keeps the read.
- Each write records an action (`Post`, `Put`). DEMI writes `notification.create`, `.update`, `.publish` and `.unpublish`, with field names only.
- A write that moves the read drops the Update parent cache (`updates.forgetParents`), as the mirror does, since an Update under a notification follows its read.

Decisions:
- Publish is two actions, `/publish` and `/unpublish`, in place of the `?publish=` flag, as organizations do. PUT ignores `read` and `isPublished`. Create takes `isPublished` (default false), so a ported notification is never public unless asked.
- PUT stores the defaults the Eagle push stores for eagle-api's `''` (`controllers/nosql/notification.js`): `null` for text and dates, `centroid` `[]`, `pcp` `none`, `isMet` false, `metURL` `''`. A DEMI row and a mirrored one read the same.
- `notificationReceivedDate` is never stored null, because the list sorts on it and Cosmos cannot page past a null sort value. Create and PUT fall back to `dateAdded`; the push falls back to the time in the Eagle id.
- A PUT body with no field besides `read` and `isPublished` is a 400; eagle-api would blank the row.
- `notificationThresholdValue` must be a number and `centroid` at most two numbers or strings (Number and Mixed array in the model); any key not in the model is a 400.
- Ownership: a DEMI PUT, publish or unpublish of an Eagle-mirrored notification sets `sourceSystem: 'demi'`. A later Eagle push (`upsertKeepingDemiRows` in `controllers/nosql/notification.js`) changes only `eagleId` and `sources.eagle`, so DEMI's fields stay.
- The nightly reconcile leaves a DEMI-owned notification out of the ACL check, because DEMI sets its read.
- Accepted gap on prod: `SYNC_OUT_EAGLE_NOTIFICATION_ENABLED` is `true` on test, so a DEMI notification write reaches Eagle there. On prod it is `false`, so the write never reaches Eagle. After a DEMI write, a save through eagle-api stays out of the DEMI row (`upsertKeepingDemiRows`).

Questioned:
- PUT blanks `pcp`, `isMet`, `metURL`, `dateStarted` and `dateCompleted` when the body leaves them out, though eagle-admin's edit form does not send them. DEMI does not port this: the PUT keeps any field the body leaves out, so a save from eagle-admin never blanks the comment-period fields DEMI owns. A field sent empty still goes to its default, and there is no separate endpoint.

Caller: eagle-admin `NotificationProjectService` (`save`, `add`, `publish`, `unpublish`). Notification documents attach through the document routes; the eagle-admin screen builds eagle-api fetch URLs (`project-notification-documents.component.ts`), move those too.

### Organizations

Status: done (b9e4685f); publish/unpublish added (86c68044)

`GET /organizations`, `/organizations/:id` and the mirror route sit in `routes.js`. Dark: `POST /organizations`, `PUT /organizations/:id`, and its publish and unpublish are served under the `port: organizations` anchor in `routes.js`, rules in `src/domain/organizations.js`.

Target routes: `POST /organizations`, `PUT /organizations/:id`, `PUT /organizations/:id/publish`, `PUT /organizations/:id/unpublish`. Pins are organizations, so these are also the only routes that create or edit a pin's organization (see Pins).

Visibility: organizations keep a row-level visibility choice, though eagle-api's publish and unpublish have no caller. Create defaults to unpublished. eagle-admin's add sends `isPublished: true`; its save leaves publish state alone.

Stored rows keep their `read[]` and `isPublished`; there is no backfill. The Eagle mirror (`controllers/nosql/organization.js`) keeps both on every push, so only DEMI publish and unpublish move them. A row the mirror creates starts from Eagle's `read[]`.

Ownership: a DEMI update, publish or unpublish of an Eagle-mirrored organization sets `sourceSystem: 'demi'` and queues the organization for sync-out. A later Eagle push (`upsertKeepingDemiRows`) changes only `eagleId` and `sources.eagle`, so name and `read[]` stay. The row keeps no `sources.demi.read`, because no cascade reads an organization's own read.

Guards: `POST` is `[authMiddleware, requireRole('staff', 'sysadmin')]`. `PUT` is `[authMiddleware, requireRole('project-system-admin', 'sysadmin', 'staff')]`, from the eagle-api `swagger.yaml` scope `project-system-admin`.

eagle-api's auth admits `sysadmin` and `staff` on every route (`api/helpers/auth.js`), so each DEMI guard carries the route's `x-security-scopes` plus those two. The route-inventory `roles` entry lists the same names.

Business rules (eagle-api `api/controllers/organization.js`):
- Create copies optional body fields: name, description, country, postal, province, city, address1, address2, companyType, parentCompany, companyLegal, company. eagle-api leaves an omitted one unset; DEMI stores `''` (`null` for `parentCompany`). `website` is not writable.
- Create stores a `parentCompany` that is not an id as `null`, without an error. DEMI does the same on create; on update an invalid `parentCompany` is a 400, because eagle-api's update fails the cast there.
- Create stamps `addedBy` and `updatedBy` with the caller's `preferred_username` and sets `dateAdded` and `dateUpdated` to now.
- Create sets read to `public`, `staff` and `sysadmin`. DEMI takes `isPublished` from the body, default false: `read[]` is `staff` and `sysadmin`, plus `public` when `isPublished` is true. A `read` in the body is ignored, and the route guards replace the `write` and `delete` arrays.
- Publish and unpublish (eagle-api `Actions.publish` and `unPublish` in `actions.js`) add or remove `public` on `read[]` and set `isPublished` to match. Other `read[]` entries are kept, and an unpublish that would leave `read[]` empty leaves `staff` and `sysadmin`.
- No project ceiling applies, so neither route has a 409. Organizations are never ENGAGE-owned (`sourceSystem` is `eagle` or `demi`), so there is no ENGAGE refusal. Audit actions are `organization.publish` and `organization.unpublish`.
- Guards on publish and unpublish match `PUT`, for the same reason: `[authMiddleware, requireRole('project-system-admin', 'sysadmin', 'staff')]`.
- `PUT /organizations/:id` ignores `read` and `isPublished`; only publish and unpublish change visibility.
- Create answers 200. DEMI answers 201 with a UUID id, `sourceSystem: 'demi'` and `eagleId: null`.
- Update with an id that is not an ObjectId is 400. DEMI also takes UUIDs, so any unknown id is 404.
- Update of a missing organization answers 200 with `null`. DEMI answers 404.
- Update rewrites `orgName` on that organization's users, in eagle-api and DEMI alike. DEMI rewrites only users whose `orgName` differs from the organization name, so any later PUT repairs a failed cascade.
- The cascade skips deleted users and logs a failed user write without failing the update. It writes users through `users.upsert` with no audit row per user; only `organization.update` is audited, matching eagle-api.
- Each write records an action, `Post` or `Put`. DEMI writes the audit actions `organization.create` and `organization.update`, with `detail.fields` holding field names only.
- A body field outside the list is ignored by eagle-api. DEMI answers 400 naming it, except the ignored `read` and `isPublished` above, and an empty update body is 400.

Questioned:
- PUT writes the raw `obj` instead of the cleaned map, so any body key reaches the row and `updatedBy` is never set. Not copied: DEMI writes only the allowlisted fields and stamps `updatedBy` and `dateUpdated`.
- PUT resets `dateAdded`. Not copied: DEMI keeps the original `dateAdded`.
- Publish and unpublish have no caller. Ported anyway as `PUT /organizations/:id/publish` and `PUT /organizations/:id/unpublish`, per the visibility decision above.

Caller: eagle-admin `OrgService.save` and `add`.

### Users

Status: done (b506a134)

`GET /users`, `/users/:id`, `GET /me` and the mirror route sit in `routes.js`. Dark: `POST /users` and `PUT /users/:id` are served under the `port: users` anchor, rules in `src/domain/users.js`. Write handlers sit in `src/controllers/native/users.js`; the reads stay with the mirror in `controllers/nosql/user.js`.

Target routes: `POST /users`, `PUT /users/:id`.

Guards: both are `[authMiddleware, requireRole('project-system-admin', 'sysadmin', 'staff')]`. That is eagle-api's `swagger.yaml` scope `project-system-admin` plus `sysadmin` and `staff`, which its auth admits on every route.

Business rules (eagle-api `api/controllers/user.js`):
- POST and PUT copy the same 20 optional body fields: firstName, middleName, lastName, displayName, email, org, orgName, title, phoneNumber, salutation, department, faxNumber, cellPhoneNumber, address1, address2, city, province, country, postalCode, notes.
- A key outside the list is ignored by eagle-api; DEMI answers 400 naming it. The `org` field must be an id (an ObjectId in the model), not checked against the organizations, as in eagle-api.
- PUT replaces every field with `value ? value : ''`. DEMI stores the defaults the Eagle push stores (`controllers/nosql/user.js`): `''`, and `null` for `middleName` and `org`. POST stores the same defaults for a field left out.
- A PUT body with no field besides `read` and `isPublished` is a 400; eagle-api would blank the row.
- Read is staff and sysadmin, plus `public` when `orgName` is exactly 'Environmental Assessment Office', recomputed on every PUT. The row carries no `write` or `delete` list; the route guards hold that rule.
- Create answers 200. DEMI answers 201 with a UUID id, `sourceSystem: 'demi'`, `eagleId: null`, and `addedBy`/`updatedBy`/`dateAdded`/`dateUpdated`, catalogued at level 2.
- Update with an id that is not an ObjectId is 400, and a missing user answers 200 with `null`. DEMI answers 404 for any id it does not hold, a deleted user included.
- Each write records an action. DEMI writes `user.create` and `user.update`, with field names only.

Decisions:
- Visibility: a ported object never defaults to public. `isPublished` is the switch and the orgName rule a ceiling: create defaults to staff-only, and `isPublished: true` is a 400 unless `orgName` is 'Environmental Assessment Office'.
- A PUT that leaves `isPublished` out keeps the current visibility, but drops `public` when `orgName` moves off that organization. On save, eagle-api would make every such user public. The eagle-admin client sends `isPublished: true` for an EAO contact that should show.
- There are no publish and unpublish routes, so PUT carries `isPublished`. Other `read[]` entries are kept.
- F7 writes name and email from the request body, as eagle-api's full field set does. They also live in Keycloak, nothing syncs them either way, and DEMI does not read them from the token.
- Not ported: `auth.setPassword`. Keycloak holds sign-in, eagle-api's User model has no `password` or `salt` field so the hash is never saved, and the mirror drops both. A `password` in the body is a 400.
- Not copied: POST audits as 'Put'. DEMI writes `user.create`.
- Ownership: a DEMI update of an Eagle-mirrored user sets `sourceSystem: 'demi'` and rebuilds the read from the Eagle copy under the mirror rule, else keeps the stored read. A later Eagle push (`upsertKeepingDemiRows` in `controllers/nosql/user.js`) stores only the raw copy, with `password` and `salt` stripped, so the DEMI email and read stay.
- The nightly reconcile and `backfill-eagle-ladder --reverse` leave a DEMI-owned user alone. A DEMI-created user has no Eagle copy, so they skip it too.
- Users have no sync-out kind, so a DEMI edit never reaches eagle-api's User collection. A build of eagle-admin that saves users to eagle-api but reads them from DEMI never shows its saves after a DEMI edit.

Caller: eagle-admin `UserService.save` and `add`. `toDemiUserBody` (`models/demi/user.ts`) sends the writable fields plus `isPublished`, true when `orgName` is the Environmental Assessment Office.

### CAC

Status: done (eagle-notify e1c389b, eagle-demi 05ffdb67), Dark. Both deployed to test. DEMI owns the three CAC fields (F11-d).

`projectCAC`, `projectCACPublished` and `cacEmail` are top-level project fields in `DEMI_ONLY_FIELDS` (`CAC_FIELDS` in `src/ownership/project.js`, catalogued in `src/vis/catalog/projects.js`). Public sign-up and remove-member live in eagle-notify (`subscriptions.js`, `codes.js`). eagle-api has no admin CAC handlers.

DEMI serves the routes under the `port: cac` anchor in `routes.js`. Rules are in `src/domain/cac.js`, handlers in `src/controllers/native/cac.js`.

Routes, all six served and all [staff, sysadmin]: `GET`, `POST` and `DELETE /projects/:id/cac`, `PUT /projects/:id/cac/publish` and `/unpublish`, and `POST /projects/:id/cac/members/remove` with `{ "address" }`. eagle-notify keys members by email, so there is no id route. Member sign-up stays in eagle-notify.

Business rules (eagle-api `api/controllers/cac.js` at `b072e79^`, the last version with the handlers):
- Create sets `projectCAC` true, `cacEmail`, and `projectCACPublished` false.
- Publish sets `projectCACPublished` true; unpublish sets it false.
- Delete removes the members and sets `projectCAC` false. DEMI keeps no `cacMembers`, so the members are removed in eagle-notify (`POST /api/cac/{eagleId}/unsubscribe`).
- Removing a member pulls it and deletes it. In DEMI that is eagle-notify `POST /api/cac/{eagleId}/members/unsubscribe` only; no project field changes.
- eagle-notify is the member store and never hard-deletes (decision 5). Both calls run before the DEMI write, and a failed call fails it (502). Unset `NOTIFY_API_BASE` or `NOTIFY_API_KEY` fails it closed (503), and a 404 `not_found` on member removal counts as already removed.
- `GET` and every write answer `projectCAC`, `projectCACPublished` and `cacEmail` only (`bodyOf` in `src/domain/cac.js`). eagle-notify has no list route and DEMI holds no member store.
- Sign-up in eagle-api at `b072e79^` is anonymous and unconfirmed. A confirm step belongs in eagle-notify, not here.

Deviations: delete also sets `projectCACPublished` false, so a deleted CAC's `cacEmail` stops showing to the public. Publish refuses with 409 a project with no CAC or no `cacEmail`, and `cacEmail` and `address` must be email addresses. An unknown project is 404, where eagle-api answers 400 on create.

Test use: `demi-kv-test/notify-api-key` holds eagle-notify's limited function key named `demi`. It opens only `recordEvent`, `cacUnsubscribeMember` and `cacUnsubscribeAll`, and the same value is set on those three functions of `notify-api-test` and `notify-api-fc-test`. The vault answers only through its private endpoint. Its policy refuses a secret without an expiry date or without a content type (`text/plain`).

After a key rotation, the Function App's floating Key Vault reference keeps the old value through a plain restart. Re-save the `NOTIFY_API_KEY` app setting with its same reference: that restarts the app and resolves the new value.

Front Door passes the CAC write routes on test and prod, because the eagle-edge write list `demiApiWritePrefixes` holds `/demi/api/projects/`.

Ownership:
- An Eagle push or re-merge keeps the stored CAC fields. Each CAC field the row lacks takes Eagle's value once; `false` seeds, an empty string does not (`seedEagleFields` in `src/merge/project.js`).
- A re-seed drops all three from a row that lost its Eagle id (`src/seed/project-carry.js`). Its members sit under `cac:<old Eagle id>` in eagle-notify, so the row loses the CAC.
- The fields are top-level in Eagle's Mongo model too (`helpers/models/project.js`), never in a `legislation_<year>` block, so no block strip is needed.
- `PUT /projects/:id` ignores all three (`PUT_IGNORED_FIELDS`). A PUT setting `projectCAC` false would skip ending the members in eagle-notify, and one setting `cacEmail` would skip the email check.
- Each CAC write queues the project for sync-out, as the extension routes do. The project consumer sends only native rows, and no CAC field. eagle-public never reads the fields on `react` (29451c1c) or `develop` (5f191b4b), and no eagle-api route writes them.

### Extensions

Status: done (99c9045c). DEMI half of F8 built (1ef05689, ac66bb8c).

`reviewExtensions` and `reviewSuspensions` are arrays on the project, in `DEMI_ONLY_FIELDS` (`src/ownership/project.js`). The four routes are served under the `port: extensions` anchor in `routes.js`, rules in `src/domain/extensions.js`, handlers in `src/controllers/native/extensions.js`.

Target routes: `GET` and `POST /projects/:id/extensions`, `PUT` and `DELETE /projects/:id/extensions/:extId`.

Guards: every route is `[authMiddleware, requireRole('staff', 'sysadmin')]`, from eagle-api `swagger.yaml`. GET borrows them, because eagle-api has no list route.

Business rules (eagle-api `api/controllers/project.js`, the extension handlers):
- `type` `Extension` goes to `reviewExtensions`; anything else, a missing `type` included, goes to `reviewSuspensions`.
- Add pushes the body onto the list. Delete pulls every item equal to the `item` query parameter. Update pulls `old`, then pushes `new` at the end of its list.
- Nothing on the review timeline is recalculated; `review180Start` and the rest stay as stored.
- A project id that is not an ObjectId is 400. DEMI takes its own project ids, so any unknown project is 404.
- An unknown project, or an item not found, is 404, and so is any thrown error, a bad `item` JSON included.
- Each write records an action (`Post`, `Delete`, `Put`, kind `Extension`). DEMI writes `extension.create`, `.update` and `.delete`, with `detail` `{ list, extensionId }`, on the project.
- The block field is `Mixed` in `helpers/models/project.js`, but the routes write a top-level path. eagle-admin sends `type`, `appliedTo`, `start`, `end` (`extension.component.ts` `onSubmit`).

Decisions:
- DEMI gives each item an `id`: a UUID for an item DEMI adds, kept across a PUT. An Eagle item carries none, since eagle-api matches the whole object, so its id is a hash of its content, the same on every read.
- Equal Eagle items share an id, and a delete removes them all, as `$pull` does. DEMI never stamps an id onto an untouched Eagle item, so the nightly parity check sees no change it did not make.
- PUT and DELETE name the item in the path; there is no `old` body or `item` query.
- The body takes only `type`, `appliedTo`, `start` and `end` (dates ISO 8601, nullable). Any other key, `id` included, is a 400, and so is an empty body, which eagle-api would push as `{}` into `reviewSuspensions`. PUT replaces the item whole, as eagle-api's pull-then-push does.
- POST answers 201. The GET and every write answer `{ reviewExtensions, reviewSuspensions }` only (`bodyOf` in `src/domain/extensions.js`), redacted as a project. A list a per-project dial hides from the caller is left out of the GET and is a 400 to write.
- The write is one etag-guarded project upsert, so the remove and add of a PUT land together. eagle-api's two updates can drop the old item and then fail the push.
- `vis/catalog/projects.js` needs no extension entry: both lists are catalogued, and the redactor does not descend into arrays.
- An Eagle push or re-merge keeps the stored lists. A row with no stored list takes the one Eagle sent (`seedEagleFields` in `src/merge/project.js`), as pins do.
- The lists are project-wide, not per Act: a `/level` year switch keeps them. eagle-api keeps one pair per `legislation_<year>` block.
- The merged `legislation_<year>` blocks hold neither list (`pickEagleBlocks` in `src/merge/project.js`), and each extension write drops both from stored blocks; `sources.eagle` keeps Eagle's.
- `PUT /projects/:id` ignores both lists (`PUT_IGNORED_FIELDS`), so only these routes move them.
- Sync-out: each write queues the project (`queued` in `src/domain/_write.js`), but the lists never reach Eagle. eagle-api's project PUT writes neither list, and the project consumer does not send them. No client shows them from eagle-api: eagle-public on `react` and `develop` never reads them.

Questioned:
- Delete removes every equal copy, not one. Ported as is through the shared content id.
- A `type` other than `Extension` lands in `reviewSuspensions` with that type. Ported as is; eagle-admin only sends `Extension` and `Suspension`.

Caller: eagle-admin `ProjectService` (`addExtension`, `editExtension`, `deleteExtension` in `project.service.ts`), from `extension.component.ts`.
- Each call reads the project fresh, then writes under `projects/<demi id>/extensions`. The route id may be a DEMI or an Eagle id.
- The edit page lists both lists with `ProjectService.getExtensions`, an uncached `GET /projects/:id/extensions`.
- Add and edit send `type`, `appliedTo`, `start` and `end`; delete sends no body.
- No screen links to the extension routes (`edit/add-extension`, `edit/edit-extension` and the suspension pair in `app-routing.module.ts`).
- No edit is lost between the DEMI tag and the eagle-admin tag, because eagle-api stores none. Its routes write a top-level path its strict schema lacks, so Mongoose sends no update.
- On test, a POST and a DELETE each answered 200 `{"acknowledged":false}` and changed nothing (measured 2026-11-03).

### Project

Status: done (47412c65). PUT lock, publish year switch and every block on reads done. DEMI half of F9 built (8e724347, f30f6b8e, 5ceb0912).

Create, update, delete and level routes sit in `routes.js`, and publish goes through `PUT /projects/:id/level`. Rules are in `src/domain/project-legislation.js`, applied by `updateProject` and `setLevel` in `src/controllers/nosql/project.js`.

Business rules (eagle-api `api/controllers/project.js` and `api/helpers/constants.js`, origin/develop 3723e8c):
- The registry holds 1996, 2002, 2018 and 2025, each with the `legislation` label eagle-public matches on. 2025, the Building Canada Act, is `locked`.
- PUT naming another year on a project under a locked Act is a 409 `Project is under the Building Canada Act`. Ported.
- PUT re-checks the lock at write time, so a project that moved under a locked Act after the read is a 409. Ported: the check runs inside each `writeGuarded` try, so a reread after a lost etag race is checked again.
- Publish with a `legislationYear` is ported to `PUT /projects/:id/level` at level 4, with the same guards:
  - a locked Act and another year is a 409;
  - a year outside the registry is a 404;
  - naming the current year changes nothing;
  - a year not in `legislationYearList`, or whose block has no `name`, is a 409;
  - the write-time guard is the per-try check against the etag-guarded reread;
  - `currentLegislationYear` is set, and DEMI lifts that block to the top level by merging `sources.eagle` again as a push would.
- Publish is `[project-system-admin]` in eagle-api `swagger.yaml`. `setLevel` keeps its own guards (`requireWrite`), so it stays the only route that widens.

Decisions:
- DEMI's PUT stores `legislationYear` and `legislation` as sent, where eagle-api ignores a blank year and derives the label from the year. So on a locked project DEMI also refuses a null year and another label; both would move it off the Act.
- The year switch lives in `setLevel` as an optional `legislationYear`, taken only with level 4, since eagle-api switches on publish only. With a lower level it is a 400.
- DEMI stores every legislation block. Both merges put every `legislation_<year>` block, less both extension lists, plus `currentLegislationYear` and `legislationYearList`, on the row (`pickEagleBlocks`, `merge/project.js`).
- `flattenEagleProject` keeps the blocks whole in `sources.eagle` for a switch to merge again. The row's top level is the current block. Cosmos indexes none of them, because the projects container indexes named paths only.
- Reads return them redacted (`src/vis/catalog/projects.js`). A block is withheld whole (0/0) and published field by field, each `legislation_<year>.<field>` at the entry of the same-named top-level field.
- `type`, `status`, `location`, `shortName`, `activeStatus` and `proponent` follow `projectType`, `projectState`, `address`, `abbreviation`, `isActive` and `proponentId`. A dial (`PATCH /projects/:id/visibility`) on the top-level field, on the block, or on the block field itself reaches the block field, and the strictest wins (`childVis`, `src/vis/redact.js`). A block field with no top-level counterpart is withheld from every caller. `currentLegislationYear` and `legislationYearList` are public, like `legislationYear`.
- PUT ignores `currentLegislationYear`, `legislationYearList` and every `legislation_<year>` key, so a GET body sent back is not refused and cannot rewrite Eagle's blocks.
- Delete keeps the row, as eagle-api's flag-only delete does (`Actions.delete`). An Eagle push with `isDeleted: true` and DEMI `DELETE /projects/:id` both set `isDeleted` and cap `read` at staff (`DELETED_CEILING`), so the anonymous `GET /projects/:id` is a 404.
- The visibility cascade narrows the index row, documents, engagement, groups, inspections and updates. The `eagle-<id>` twin beside a Track row takes the same flag, so `setLevel` refuses it too.
- A push with `isDeleted: false` restores Eagle's `read`, but eagle-api never sends that flag. A push that omits it restores only a delete Eagle made (`sources.eagle.isDeleted`), so a DEMI delete stays.
- `DELETE /projects/:id` on a project Eagle or the seed deleted clears that marker, which makes the delete DEMI's. `PUT /projects/:id/level` refuses a deleted project with a 409.
- `PUT /projects/:id/restore` (`requireWrite`, audited as `project.restore`) drops the delete flag and sends nothing to Eagle. A project that is not deleted answers 409. When DEMI deleted a Track row, restore also clears the delete DEMI gave its `eagle-<id>` twin.
- Restore returns a project DEMI owns and deleted to Eagle's level, so the first send after it neither publishes nor unpublishes Eagle. It keeps the stored `read` when Eagle deleted the project, when the row holds a `levelHeldAt`, or when it has no Eagle copy. DELETE and an Eagle push stamp `levelHeldAt` when they leave a deleted row below Eagle's level, so a hold set before the delete survives it.
- Restore takes a project over only when Eagle deleted it, because Eagle's next push would delete it again. A project DEMI deleted while it was unowned stays unowned and returns to Eagle's level on Eagle's next push unless held. Raising the level stays with `PUT /projects/:id/level`.
- `seed-nosql --reconcile` retires a project gone from the public feed the same way, and also sets `sources.eagle.isDeleted`, because gone may only mean unpublished. Its documents stay, capped by the cascade, as do those of a deleted Track row the feed lacks. A later seed or push that finds the project restores it and runs the cascade again.
- `DELETE /projects/:id` stays under `requireWrite`, the gate the hard delete had, while a level-4 takedown through `setLevel` is sysadmin only.
- Ownership: a project row carries `demiOwnedAt` once DEMI owns it (`isDemiOwnedProject` in `src/merge/project.js`). An Eagle push or re-merge of an owned row keeps its Eagle fields, its `read` and its legislation blocks, and ignores Eagle's `isDeleted`. Eagle's copy goes to `sources.eagle`.
- On a Track row, Track and Eagle still feed the Track fields, blanks included, except a field staff saved. Where both have a value, `SOURCE_FIRST` in `src/ownership/project.js` names the winner: Eagle for `projectState`, Track for the rest.
- A `PUT /projects/:id` stamps each held field it changes in `staffEditedAt`, a map of field to time. Held fields are the fields Track feeds, `centroid`, `currentPhaseName` and `phaseHistory`.
- A PUT stamps nothing for an empty value sent for a field the row lacks. It stamps nothing for a `description` that differs only by escaped newlines.
- A PUT stamps nothing for a `centroid` that is not a valid point. Clearing a stored valid `centroid` is stamped.
- A stamped field keeps its stored value, an absent one included, on every push, seed and Track sync, owned row or not. No route clears a stamp, and a `staffEditedAt` in the body is ignored.
- One exception: a re-seed that unlinks a row from its Eagle project drops the Eagle reference fields, and a stamped `phaseHistory` goes with them. No other held field is dropped.
- A `POST /projects` over a stored row stamps again only fields that are already stamped, and stamps no other field.
- `src/scripts/backfill-eac-number.js` skips a row whose `eaCertificate` is stamped.
- A `PUT /projects/:id` that changes an Eagle field takes the project over, and so do `PUT /projects/:id/level`, `DELETE /projects/:id` and the restore of a project Eagle deleted. An Eagle field is any field only Eagle supplies, such as `sector`, `region`, `eaStatus` and the lead and EPD contacts. On a row with no Track record, `name`, `description`, `projectType`, `abbreviation`, `address`, `proponentName`, `projectState`, `isActive` and `centroid` count too.
- Sending a stored value back, or changing only `dateAdded`, `dateUpdated`, `tags` or `pins`, takes nothing over. A PUT to a deleted project takes nothing over.
- A level move on a project mirrored from Eagle takes it over like a field edit, a same-level call included. The move sets `demiOwnedAt`, raises `syncVersion` and queues the project for sync-out, so later Eagle pushes change only its Eagle copy, apart from the Track fields above. The exceptions in the next line apply to it as to PUT.
- Two kinds of row are never taken over. One is the `eagle-<id>` twin beside a Track row, because sync-out would send two rows to one Eagle project. The other is a row with no stored Eagle record, because its send would blank Eagle's fields.
- When the Track sync relinks a Track row to its twin, the Track row takes `demiOwnedAt` from the twin but not its sync-out state, because the Track row was never sent. Once the Track row is saved, the sync strips `demiOwnedAt` and the sync-out state from the twin if the twin is DEMI-owned. The twin row stays.
- A taken-over row is versioned and queued for sync-out like a DEMI-created one. A PUT that changes `eagleId` on an Eagle-mirrored or owned row answers 409, because sync-out would write this project's values to another Eagle project. `POST /projects` over an owned row answers 409.
- Sync-out: the project consumer PUTs an owned row that holds an `eagleId`, then calls `syncLevel`. It POSTs a DEMI-created row under a minted id once `SYNC_OUT_EAGLE_NATIVE_ENABLED` is on, and never creates a taken-over project.
- eagle-api's PUT clears every field the body leaves out. So the sync-out body takes a field the row lacks from the current block of its Eagle copy. The body carries the `[lng, lat]` centroid mirrored rows store, because eagle-api clears a centroid the PUT leaves out.
- A `/level` year switch on an owned row keeps Eagle's real year on the row's Eagle copy. Sync-out sees the year move and skips the row with a warn line for as long as the years differ, because Eagle's PUT cannot carry a year. A deleted owned row is not sent.
- Existing rows get their blocks on their next Eagle push, which sends every block (`demiPush.js`). No DEMI backfill script: DEMI has no other source for the blocks, as the seed feed hoists only the current one.
- A re-seed keeps the blocks a stored row holds and refreshes the current one from the feed (`src/seed/project-carry.js`).
- A row DEMI does not own loses its blocks in a re-seed when its Eagle id changed. It also loses them when its Eagle project is missing from the feed, or the feed names no known legislation year. Those last two cases are logged and counted in `blocksSkipped`, and the next Eagle push restores the blocks.
- A row seeded for the first time has no blocks. Until a row without blocks is pushed, a switch to another year is a 409 (no content), never a wrong write.
- To fill all at once, run eagle-api `scripts/demi-repush.js --kind project --concurrency 1 --ids-file <ids> --state <state> --live --rate 60` from the eagle-api pod with `LOG_LEVEL=info`. Dry run without `--state`, `--live` and `--rate`. The docs site page `/eagle-api/runbooks/demi-re-push-and-backfill/` lists the flags and the ids to remove from the id file first.
- Backfill state: every project is re-pushed on test (377 of 377, 0 failed) and prod (365 of 365, 0 failed). Prod leaves out 4 nameless Eagle projects DEMI never held and 1 hidden notification carrying a Track project id.
- eagle-admin v2.5.35 or later needs DEMI prod on a tag containing 47412c65 and the prod re-push above. Prod meets both from v0.230.0. Without them, project edit pages show the load-failed toast.

eagle-admin project writes (`project.service.ts`, v2.5.42):
- Edit save: `ProjectService.save` reads the row fresh and compares the form with the row it was built from. It sends `PUT /projects/:id` holding only the fields the user changed, so DEMI keeps every other stored value. When nothing changed, no PUT is sent.
- A cleared field outside the saving tab is left out, and a cleared value is sent as null. The `intake` field goes as the stored intake with the changed keys laid over it, because DEMI's PUT replaces `intake` whole.
- Publish and unpublish call `PUT /projects/:id/level`: level 4 with `confirm`, `reason` and the project's `legislationYear`, or level 2.
- Create: `ProjectService.add` makes four calls in order:
  1. `POST /projects` with name, description, sector, region, `projectState` and centroid.
  2. `PUT /projects/:id/level` at 2.
  3. `PUT /projects/:id` with the full form.
  4. `PUT /projects/:id/level` at 4, when the user publishes.
- DEMI mints the id, so a new project needs no Track id.
- A failed step after the POST raises `ProjectCreatedPartlyError`, which names the new id. A 5xx or no answer (status 0) on the POST is reported as possibly made.
- Only the 2018 tab creates: the project list's add button opens it. Save on the 1996/2002 tab of the add page toasts "New projects are created on the 2018 Act tab." and sends nothing.
- Edit tabs key on the route project id, a DEMI or Eagle id, not on `eagleId`, which Track-only and DEMI-created rows lack. The resolver loads any row from `GET /projects/:id`, including rows with no stored legislation blocks.
- Save and Publish on an edit tab for another Act than the project's are refused with a toast and send nothing. DEMI's PUT writes the current Act's fields only. Moving a project from the 2002 Act to the 2018 Act has no write path.
- Documents stay on eagle-api.

Questioned:
- eagle-api's PUT 404s a year outside the registry; DEMI's PUT takes any four-digit year. Not ported: only the lock is in scope, and the machine writer also calls this PUT.
- A year switch on an owned project lifts the chosen block over the row's top-level Eagle fields, so top-level edits are lost. Sync-out then skips the row, as above.

A2 (done, eagle-admin #984, 13305c76; `full-project.resolver.ts` reads `GET /projects/:id`):
- `_id`: reads return `eagleId`, not `_id`; `toLegacyProject` (`models/demi/project-legacy.ts`) sets the current block's `_id` from `eagleId`.
- `read[]` is withheld from every caller, so four screens read `isPublished` instead.
- Of the block fields in eagle-api's model (`api/helpers/models/project.js`), only `groups` has no top-level counterpart, so it is withheld from every caller.
- Joined objects: inside each stored block the push resolves `eacDecision`, `currentPhaseName` and `CEAAInvolvement` to `{_id, name, type, legislation}` (`demiPush.js`). It resolves `applicableRegulation` to its List entry.
- The `proponent` field stays an id with `proponentId` and `proponentName` beside it. The populated Organization is not on the row, and eagle-admin fetches the proponent organization from DEMI.

Eagle push and a DEMI-set level (`merge/project.js`, `repositories/documents.js`):
- `setLevel` sets `levelHeldAt` only on a narrow; a widen to level 4 clears it. A held row DEMI does not own keeps the lower of Eagle's and its stored `read` on every push, so Eagle can narrow it but not widen it. An Eagle read with no ladder token and no privileged name counts as level 2 there, when the stored own read holds a ladder token.
- On a project `/level` does not take over (the `eagle-<id>` twin, a row with no Eagle record), a DEMI publish holds nothing, so the next Eagle push replaces `read` with Eagle's. A DEMI publish of a project Eagle still has private is undone by the next push.
- A DEMI-set `legislationYear`, or a DEMI year switch, on such a row is also replaced by the next push (`legislationYear` is in `EAGLE_ONLY_FIELDS` in `ownership/project.js`; the push sends its own `currentLegislationYear`).
- On an owned project, DEMI holds `read`, `legislationYear` and the current year, and an Eagle push changes none of them. Eagle's level stays in `sources.eagle.read`.

Accepted gaps, live on test where project sync-out is on, latent on prod where it is off:
- Before `SYNC_OUT_EAGLE_PROJECT_ENABLED` goes on in an environment, list the owned rows whose `read` and `sources.eagle.read` differ on publicness. The first send of each publishes or unpublishes the Eagle project. A restored row DEMI deleted while unowned joins that list once an Eagle-field PUT takes it over.
- eagle-admin edits made while DEMI holds a delete are dropped. The next send after a restore carries the values from delete time, so once sync-out is on it reverts Eagle edits made in between.
- Eagle's own copy of a DEMI-deleted project stays live, because a deleted owned row is not sent.
- Restoring a project Eagle deleted is DEMI-only. The next send PUTs the project Eagle still holds as deleted.
- Restore cannot bring back a level above staff for a held row, a row Eagle deleted, a DEMI-created row, or a row deleted while unowned. `PUT /projects/:id/level` does that. Public needs `confirm` and a reason.
- A re-seed that rebuilds `sources.eagle` on a deleted owned row skips the push stamp. The result matches Eagle's live public state, so the next send changes nothing.
- An Eagle-field edit to an unowned deleted project is overwritten by the next Eagle push and never sent. A project DEMI deleted while unowned and then restored stays Eagle's, so if Eagle deleted it meanwhile its next push deletes it again.

### Search

Status: done (eagle-admin 13305c76)

`GET /search` has no `CACUser` dataset; it is dropped, not ported, and `parity-map.js` marks it dropped. eagle-admin does not call eagle-api `/search?dataset=Project`.

### Sitemap

Status: done (591f9cf9); no prod caller until slice 10b (`robots.txt`) is released

`GET /sitemap.xml` (anonymous) is served under the `port: sitemap` anchor in `routes.js` by `src/controllers/sitemap.js`. Prod Angular `robots.txt` points at `https://projects.eao.gov.bc.ca/api/public/sitemap.xml`; slice 10b repoints it.

Slice 10b: eagle-public #985 (`develop`, e0ace912) and #986 (`react`, d3a06031), both draft, set `Sitemap: https://projects.eao.gov.bc.ca/demi-search/sitemap.xml`. The Front Door rewrite `demisitemap` (eagle-edge #79, 69dc275) is live on test: `https://test.projects.eao.gov.bc.ca/demi-search/sitemap.xml` answers 200.

Prod order for slice 10b:
1. Dispatch eagle-edge `deploy.yaml` from a `v*` tag.
2. Deploy a DEMI prod tag containing 591f9cf9.
3. Confirm DEMI prod's public site URL setting is `https://projects.eao.gov.bc.ca`. The sitemap `<loc>` host comes from it; on test it is the React beta host.
4. Merge and release both eagle-public PRs.

Business rules (eagle-api `api/controllers/sitemap.js`):
- Public projects only: `read: 'public'`. DEMI reads with `resolveAccess({})`, the anonymous `read[]` predicate, whoever asks, since one cached answer serves every caller.
- `lastmod` is the current legislation block's `dateUpdated` as `YYYY-MM-DD`, left out when missing or unreadable. DEMI's top-level `dateUpdated` is that block's, flattened on ingest (`merge/project.js` `flattenEagleProject`).
- A row whose dial hides `dateUpdated` from anonymous readers gets no `lastmod`.
- Host defaults to prod. DEMI uses `LINK_BASE_URL`, per-environment and defaulting to prod, through `short-links.defaultProjectUrl`.
- Built at most once an hour per instance, concurrent misses share one build, and a failed build is not kept. `Cache-Control: public, max-age=3600`.
- At most 50,000 entries, cut with a warning, sorted by id.
- Each loc is `/p/<id>`.

Decisions:
- Loc is `/p/<eagleId>`. The Eagle id resolves on both lines and keeps every URL search engines hold.
  - eagle-api emits the Mongo `_id`.
  - Both eagle-public lines route `p/:projId` (develop `app.routes.ts`, react `routes.tsx`).
  - Both read the project from DEMI `GET /projects/:id` (develop `api.ts`, react `api/project.ts`).
  - `getProject` in `controllers/nosql/project.js` resolves a 24-hex id as an Eagle id and anything else as a DEMI id.
  - The develop line also keys its comment period read on the route id. It maps the project `_id` to `eagleId ?? id` (`api.ts`).
  - DEMI short links point at `/p/<eagleId>` (`short-links.js`).
- An Eagle id read answers the Track row when the id has both a Track row and its `eagle-<id>` twin (`pickByEagleId` in `src/repositories/projects.js`). The twin answers only when it is the one row.
- A public project with no Eagle id (Track only) is not listed, as eagle-api never listed it.
- A Track row and its `eagle-<id>` twin carry the same `eagleId` and are one entry, with the later `lastmod`.

Questioned:
- Track-only public projects have a page at `/p/<DEMI id>` through DEMI's project read, but whether the develop line's child reads (comment periods, documents) answer for a DEMI id is unverified. List them once a line serves them by DEMI id.

Callers to move: eagle-public `robots.txt` on `develop` and `react` (slice 10b).

### Materialized view status

Status: no caller.

The retired DEMI admin app was the only caller of eagle-api `/materialized-views/status`. DEMI has nothing, and `parity-map.js` marks it internal to Eagle.

Target: none. EPIC.centre 2 (planned) replaces the admin app.

### Jobs (bulk export)

Status: no port until a caller appears.

`/bulk-downloads` in `routes.js` replaces eagle-api `/jobs` with a document id list capped at 2500 (`src/config.js`). It has no whole-project `includeAll` export (eagle-api `export-docs-helper.js`). No caller uses eagle-api `/jobs`.

Target: add whole-project export and a list route only if someone needs them.

### Topic and valued components

Status: dropped, not ported.

Reason: no caller in eagle-admin or eagle-public, eagle-api has no write handlers for them, and they hold no data.

Retire: eagle-api has no topic and vc routes (R1, 681b483). The models stay because search and item reads use them.

## Consumer cutover

Status: todo

eagle-admin v2.5.42 calls eagle-api for these writes, which DEMI already serves. Move them with their objects, or as one task:
- Document create, update, delete, publish, unpublish, feature, unfeature (`document.service.ts`).
- Document fetch URLs built from eagle-api in `document.service.ts`, used in `update-images.ts`, `update-image-picker.component.ts`, `project-documents.component.ts` and `project-notification-documents.component.ts`.
- DataBC pulls the eagle-api report CSV from prod (external, unverified), so keep eagle-api `/reports` until DataBC is repointed.

Document feature: eagle-api caps featured documents at `MAX_FEATURE_DOCS = 5` (`constants.js`) and refuses with a 403 (`document.js`). The cap is a business rule, so DEMI enforces it from config in the document PUT and answers 409.

Built (c1827211): `PUT /documents/:id` with `isFeatured: true` answers 409 when the project already holds the cap. The cap comes from `FEATURED_DOCUMENTS_MAX` (default 5, `src/config.js`); a document that is already featured is not counted, so a re-save never gets a 409. Eagle pushes and the seed stay uncapped; eagle-admin keeps calling eagle-api feature and unfeature until the flip.

## Retire in eagle-api (after cutover is live on test)

Status: dead handlers done (eagle-api 681b483, slice R1); per-object retire todo

Handlers with no caller in any repo (external callers unverified where noted):
- `cac` admin handlers (`protectedPublishCAC`, `protectedUnPublishCAC`, `protectedCreateCAC`, `protectedCACDelete`, `protectedCACRemoveMember`): removed from eagle-api (b072e79)
- `PUT /public/project/{projId}/cacRemoveMember` and `POST /public/project/{projId}/cacSignUp`: both public CAC routes removed from eagle-api (cacRemoveMember e10dfa9, cacSignUp a8e5644)
- `inspection` POSTs: removed from eagle-api (b072e79). `protectedElementItemGet` remains.
- `materialized-view` `protectedRefresh`: removed from eagle-api (b072e79)
- `POST /public/comment`, `POST /public/document`: removed from eagle-api (18dc425)
- `GET /audit` (no handler file, 404 on prod)
- `POST /task`: removed from eagle-api (b072e79)
- `login` (`POST /login/token`): kept, because eagle-admin uses it for local login when Keycloak is off
- `pin` routes under `/project/:id/pin*` and `/public/project/:id/pin`, with the project flip

Retire an object's routes once its Flip is live on test (rule 7). Each line lists the write methods in `swagger.yaml` on eagle-api `origin/develop`; the GET methods on the same paths stay.
- Pins: POST `/project/{projId}/pin`; PUT `/project/{projId}/pin/publish` and `/pin/unpublish`; DELETE `/project/{projId}/pin/{pinId}`.
- Extensions: POST, PUT and DELETE `/project/{projId}/extension`.
- Groups: POST `/project/{projId}/group`; PUT and DELETE `/project/{projId}/group/{groupId}`; POST `/group/{groupId}/members`; DELETE `/group/{groupId}/members/{memberId}`.
- Project: POST `/project`; PUT and DELETE `/project/{projId}`; PUT `/project/{projId}/publish` and `/project/{projId}/unpublish`.
- Comment periods: POST `/commentperiod`; PUT and DELETE `/commentperiod/{commentPeriodId}`; PUT `/commentperiod/{commentPeriodId}/publish` and `/unpublish`.
- Comments: POST `/comment`; PUT `/comment/{commentId}` and `/comment/{commentId}/status`.
- Updates: POST `/recentActivity`; PUT and DELETE `/recentActivity/{recentActivityId}`.
- Notifications: POST `/projectNotification`; PUT `/projectNotification/{projectNotificationId}`.
- Organizations: POST `/organization`; PUT `/organization/{orgId}`, `/organization/{orgId}/publish` and `/unpublish`.
- Users: POST `/user`; PUT `/user/{userId}`.
