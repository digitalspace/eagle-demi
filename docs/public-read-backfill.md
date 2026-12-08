# Public-read backfill

`src/scripts/seed-public-reads.js` fills the containers behind eagle-public's remaining reads —
`lists`, `notifications`, `updates`, `commentPeriods` and `comments` — from eagle-api.

eagle-api pushes each of these to DEMI as it writes them, so steady state needs no help. The
backfill exists for the rows written before the push did: the whole corpus at cutover, and anything
eagle-api changes without going through a controller.

Every row except a `List` item is written by the same `mirrorFromEagle` function the push handler
calls, so a backfilled row and a pushed row are identical, down to the access list a comment period
takes from its project and a comment takes from its period. `List` is the exception because
eagle-api has no List write controller to push from: list items change by migration, and this script
is the only writer DEMI has for them.

## Order

The stages run in dependency order, and `--only` selects stages without reordering them:

1. `lists` — Eagle `List`
2. `organizations` — Eagle `Organization`, into the same container under `kind: Organization`
3. `notifications` — Eagle `ProjectNotification`
4. `updates` — Eagle `RecentActivity`
5. `commentPeriods` — Eagle `CommentPeriod`
6. `comments` — one pass per comment period over `/api/public/comment`

Projects come first of all, and they are not this script's: run `db:seed-nosql` before it. A comment
period whose parent is not in DEMI is skipped, and so is a comment whose period is not.

A period's parent is a project or a `ProjectNotification` — Eagle's `project` reference holds either
id, and prod publishes periods and documents under notifications. A notification-parented period is
stored under the notification's own id and keeps the access list Eagle published it with, because a
notification carries none of its own for the period to be narrowed against. That is the same rule
`seed-nosql` applies to a notification-parented document. Because the `notifications` stage runs
first, a period under one resolves on the same run.

**A notification wins over a project row of the same id.** The two id spaces do not overlap in
Eagle, but they collide in DEMI: some Track projects carry a `ProjectNotification` `_id` in
`epic_guid`, and the merge copies that guid onto the project row's `eagleId`, so a lookup by eagle
id answers with a project for a reference that names a notification. `helpers/parent-admit.js`
holds the rule for every caller — the push mirrors, this backfill, `seed-nosql` and the reconcile —
and the notification takes the child. The project row stays as it is; it just may not claim
children that name a notification.

## Running it

The script takes the environment from the settings the process starts with, never from a flag:
`EAGLE_API_BASE` chooses the source, `COSMOS_ENDPOINT` and `COSMOS_NOSQL_DATABASE` the target. On
the devbox, `demi-run` supplies all three — see the README, "Running anything against the database".

```bash
npm run db:seed-public-reads                      # dry run: fetches, counts, writes nothing
npm run db:seed-public-reads -- --live
npm run db:seed-public-reads -- --live --only lists
npm run db:seed-public-reads -- --live --since 2026-01-01
npm run db:seed-public-reads -- --summary FILE    # write the stages and `unfinished` as JSON
```

Each stage logs one line. The counts are that run's, not a running total:

```
[backfill] commentPeriods (this run): fetched=1204 written=1198 skipped=6 dropped=4 errors=0
```

`skipped` counts rows the run chose not to write — a row outside `--since`, or one whose parent is
not in DEMI. `dropped` counts the second kind on its own. Those rows are still owed: the parent
belongs to another stage, and it may be published tomorrow. `errors` counts rows that failed to
write; the first 20 are logged with their id.

A dry run reports `would-write` in place of `written` and touches nothing, including the state file.

### Resuming

A finished stage is recorded in the state file (`./seed-public-reads.state.json`, or `--state
<path>`) and a later run skips it. The comment stage records each comment period whose comments all
wrote, so a run killed part way through resumes at the period it stopped on rather than at the first
one.

`--only` overrides that: a stage named on the command line runs whether or not the state file says
it finished. Naming a stage is how a repair is asked for, and the stage needing repair is always one
that has completed before. `--only comments` ignores the per-period list as well, so a repair
reaches periods an earlier run already checkpointed.

Nothing that failed is recorded, and neither is anything still owed. A period holding a comment that
failed to write stays off the per-period list, and a stage is marked complete only when its errors
and its drops are both zero. Both would otherwise be skipped next time, leaving those rows missing
for good.

A stage that dropped rows therefore runs again on the next plain rerun, without being asked for by
name. Stages that finished clean are still skipped, and the comment stage keeps its per-period list
through the rerun, so it walks only the periods it owes.

Delete the state file to force a full rerun. Every write is an upsert, so replaying costs request
units and nothing else.

## After a List migration in eagle-api

A migration writes to Mongo directly and fires no push, so DEMI hears nothing. Run the list stage
against the environment the migration ran in, dry first:

```bash
npm run db:seed-public-reads -- --only lists
npm run db:seed-public-reads -- --live --only lists
```

The state file will already hold a completed `lists` entry from the first backfill. `--only lists`
runs it anyway.

### Removing Lists eagle-api does not serve

After it writes, the list stage removes stored `List` rows whose `eagleId` was not in the fetch. It
looks only at the `List` partition, and only at rows with an `eagleId` and `sourceSystem: 'eagle'`.
Other rows are counted as `notEagle` and left alone. A dry run names the rows in `wouldRemove` and
removes nothing. Read that list, and check the `eagle` source in the summary, before `--live`:
eagle-api's public search leaves out a List that became staff-only, so it shows up here too.

```
[backfill] lists prune: inDemi=232 notInSource=14 removed=14 skipped=0 failed=0 held=0 refused=no
```

The prune refuses, and reads nothing from Cosmos, when the fetch cannot prove it saw every List: a
row failed to mirror, eagle-api sent no total, or it sent no Lists. It also refuses when more rows
are missing than the reconcile ceiling allows (50, or 2% of the stored Lists).

A row is `held`, not removed, while other data still names its id: a document's `typeId`,
`milestoneId`, `projectPhaseId` or `documentAuthorTypeId`, a comment period's `milestone`, any
field of a project or a work, or the phase and works catalogs. `held` lists each id with the
containers that name it. Repoint or remove those references, then run the stage again.

A live run that refused, held a row or failed a delete leaves `lists` in `unfinished` and off the
checkpoint. Before each delete, the row is written whole, one JSON line per row, to the log named by
`log` in the summary (`RECONCILE_LOG`, else `reconcile-<time>.ndjson` in `/home` or the working
directory). The log can also hold a row whose delete failed. To restore a row, upsert that line into
the `lists` container. Each removal is also audited as `list.delete`.

## Legacy Updates with no or empty read

Many old Eagle `RecentActivity` rows have no `read` field, no `status`, and `active: true`.
eagle-api's public search shows them to anonymous callers: its `$redact` keeps a row whose `read`
is missing or null. On prod (2026-10-02), the rows for project `58851197aaecd9001b8227cc` came back
to an anonymous caller with no `read` field.

A row with `read: []` is different in that search. The same `$redact` prunes it: an empty array
counts as true in `$cond` but fails `$anyElementTrue`. `/public/recentActivity` prunes both shapes.
eagle-api's push sends a missing `read` as `[]`, because Mongoose fills a missing array when it
loads the row. An eagle-api write that sets a status also sets a non-empty `read`
(`updateRules.applyStatus`), so a row with `[]` and a status is a legacy row.

The Update mirror gives some rows with no `read` their parent's `read[]`, so they are public when
the project (or `ProjectNotification`) is public and private when it is not. The rule is
`helpers/update-parent.js:updateRead`. The push, this backfill and the project cascade all use it.
A row with a `status` takes it when its `read` is missing or `[]`, whatever `active` says, unless
the status is `archived`. Eagle staff do not see archived rows, so those stay `[]`. A row with no
`status` takes it only when its `read` is missing and `active` is `true`. A row with no `status`
and `read: []` stays `[]`, readable by sysadmin only, because Eagle's `$redact` pruned it. Any other
row is mirrored as before: its own read minus compliance, capped by the parent.
`sources.eagle.read` stores `null` when Eagle sent no read and `[]` when it sent an empty one, so the
cascade applies the same rule when the project's visibility changes.

Rows written before this rule are stored as unpublished, with `sources.eagle.read: []` for both
shapes. A plain rerun of the stage rewrites them.
Deploy the API first: an older push or project cascade would write `[]` back. The script runs the
mirror code of the checkout it runs from, so pull the devbox checkout in the same run:

```bash
scripts/demi-devbox.sh run --env prod -- 'git pull && yarn install && node src/scripts/seed-public-reads.js --live --only updates --state ./updates-legacy.state.json'
```

No extra flag is needed. The backfill sends no `pushedAt`, so the stale-push guard never skips a
row. Every row is rebuilt from Eagle and replaced under its etag. Nothing compares a hash or
`updatedAt` first. The stage line should read `written=` equal to `fetched=`. A row that keeps losing
its etag race to a live push shows up under `dropped`. That push already wrote it with the same rule.

The backfill takes the notification claim on every live, published row it writes (see the
`mirrorUpdate` comment in the script), so these old updates send no email.

### Drafts with no read

eagle-api's migration `20260923000000-updates-status-backfill.js` gave every legacy row a status.
A row with no `read` became `draft`. Its push carried `read: []`. Before 2026-10-16 the mirror
stored those drafts as `[]`, so
only sysadmin could see them, while Eagle shows them to staff. The publish gate still hides a
draft from idir and public callers, whatever its `read[]` says.

This backfill cannot repair them. It reads eagle-api's search with no token, and that search
hides drafts. The ladder backfill re-derives them from the stored `sources.eagle` copy instead
(README "Eagle read ladder backfill"):

```bash
scripts/demi-devbox.sh run --env test -- 'git pull && yarn install && node src/scripts/backfill-eagle-ladder.js --reverse'
scripts/demi-devbox.sh run --env test -- 'git pull && yarn install && node src/scripts/backfill-eagle-ladder.js --reverse --live'
```

Deploy the API first, as above. The dry run should plan these rows under `updates` and nothing
else in a container where the earlier reverse already ran.

## What the backfill cannot recover

`/api/public/comment` removes the author from a comment submitted anonymously before it answers, so
a backfilled anonymous comment carries no author. A pushed one does, because eagle-api pushes the
raw record. This is invisible to the public either way — the author of an anonymous comment is
withheld at level 2 — but it is a real difference between a backfilled row and a pushed one, and
re-running the backfill will not fix it.

`--since` filters on `dateUpdated` or `dateAdded` after the fetch, because eagle-api's search takes
no date filter. It narrows what is written, never what is read, so it saves request units and not
time. A row carrying neither timestamp is written.

## Checking the result

`src/scripts/reconcile-eagle.js` diffs the ids Eagle publishes against the rows DEMI holds, for
these containers as well as projects and documents. For ids on both sides it also compares
`read[]` and `isPublished` (`aclMismatch`, see the README). It reports and deletes nothing.

```bash
node src/scripts/reconcile-eagle.js              # comment periods, lists, notifications, updates
node src/scripts/reconcile-eagle.js --comments   # and comments
```

Comments are behind a flag because the sweep costs one eagle-api request per comment period and two
Cosmos queries (the read and its COUNT) per period — too much for the nightly timer, which is why the alert line says
`comments: skipped` when it was not asked for. A container the run did not sweep never reports zero
drift.

### Rate limits

eagle-api allows 200 requests a minute per client (`ratelimit-policy: 200;w=60`). A comment sweep
and the `comments` backfill stage both spend that inside a minute, so the shared fetch helper in
`src/seed/sources.js` waits a `429` out instead of failing: `retry-after` when the response names
one, otherwise the window from `ratelimit-reset` or `ratelimit-policy`, otherwise 5, 15 then 60
seconds. It gives up after five waits on the same request.

Each wait logs one line, so a long run that goes quiet for a minute at a time is being throttled,
not stuck. Ordinary failures are unaffected — they keep the three short retries they always had.

### Unresolved parents

A comment period Eagle publishes is not always a period DEMI should hold. eagle-api's
`dataset=CommentPeriod` gates on the period's own `read[]` and joins no parent, so a period stays in
the published set even when its project does not — while the mirror drops it, because there is no
DEMI parent row to hang it off. Those ids are reported under `unresolvedParent` and excluded from
`drift=`, the same treatment a document under an unresolvable parent already gets. Measured on test
2026-09-07: 29 periods under 20 unpublished projects, every one of them previously counted as push
drift.

The gate is the seed's own `documentAdmission`, so a period whose parent is a `ProjectNotification`
resolves and is expected in DEMI, exactly as a document under one is. The parent is a notification
Eagle lists, or one created in DEMI and sent to Eagle. A period naming the Eagle id of a DEMI-created
notification resolves to that notification's DEMI id, unless a project holds the Eagle id. Both
sweeps read the notification partitions as well as the project ones.

`--comments` walks those unresolved period ids too, so Eagle's comments under them are reported
rather than silently missed — sweeping DEMI's periods alone never fetched them at all. They also
land under `unresolvedParent`.

### Misfiled parents

`misfiledParent` counts rows that ARE mirrored but sit under a parent the admission rule would not
choose. Both Eagle and DEMI hold the id, so every id-set comparison reads them as clean — this is
the one check that sees them. It counts toward `drift=`.

The class it exists for is the collision above: before the notification took precedence, a period
whose Eagle reference named a notification was filed in the Track project's partition and narrowed
to that project's access list, with its comments cascaded to the same level. Measured on test
2026-09-08: Track projects 351 and 353, and 88 comments under one period.

The repair is to re-mirror, in this order:

```bash
npm run db:seed-nosql -- --live --only documents
npm run db:seed-public-reads -- --live --only commentPeriods,comments --state ./repair.state.json
```

Documents first, because a document moves partition on its own re-seed. The period re-mirror moves
the row to the notification partition, deletes the row left in the project partition, and cascades
the corrected access list to the comments under it; the comments stage then follows, because a
comment stores its period's `projectId` and nothing else rewrites it. The separate `--state` path
keeps the repair's bookkeeping out of the main state file; `--only comments` revisits the
checkpointed periods either way.
