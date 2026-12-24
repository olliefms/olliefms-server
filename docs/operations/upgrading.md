# Upgrading without an outage

How one version of the server takes the place of another while people use it, what you have to do for that, and, for
whoever changes the server, the rules that keep it so.

## What happens

1. The new version starts beside the old one and brings the database up to date. The old one goes on answering, on the
   changed database.
2. Once `GET /v1/system/health` answers on the new one, your platform sends it the requests. Both may serve for a while.
3. The old one gets a stop signal (`SIGTERM`). It takes no new background job, and for one second goes on answering whoever
   still comes. Then it takes no new connection, ends the live streams as finished answers, so that apps open
   them again at once on the new one, answers the requests in hand, and ends. That takes nine seconds at most, six of them for requests.

One instance is enough: Cloud Run, Kubernetes and the like start the new copy before they stop the old one. Plain
`docker compose up -d` stops the old container first, so people wait while the new one starts.

There are no settings for this. What your platform needs:

| | |
| --- | --- |
| Time between the stop signal and the kill | 10 seconds or more: the default of Docker and Cloud Run (Kubernetes gives 30) |
| No more requests | From one second after the signal. Cloud Run stops sending them before it. On Kubernetes a pod can still be sent some for a few seconds: give the container a `preStop` hook that sleeps for five, and at least 20 seconds of `terminationGracePeriodSeconds` |
| Time to start | Up to ten minutes, since a new version waits for a free moment to change a table (below). Use a startup probe on `/v1/system/health`, and don't restart it earlier |
| Database connections | Room for one more copy: each uses up to 10 |

**A table in use.** To change a table the database needs it to itself for a moment, and everyone who asks for that table
in the meantime waits behind the change. So a migration that waits longer than 0.9 seconds for a table steps aside,
undoes what it began, and tries again about three seconds later, up to 100 times (four to nine minutes). One that changes several
tables may wait that long for each, and keeps those it has until its end. Now and then the database has to
end either the migration or one request that wait for each other; that request gets an error. The log says `migrating: a
table is in use; trying again until it is free`. If it never gets there, the new version ends with an error and the old
one goes on serving. The usual cause is a long read, such as a company's export (`GET /v1/export`): deploy again once it is done. To see who
holds what: `select pid, state, query_start, left(query, 80) from pg_stat_activity where state <> 'idle'`.

**A job cut off.** A background job that takes longer than the nine seconds is taken up again from its start by another
instance, within five minutes. An import from v2 may take longer than that, so don't upgrade while one runs. A download of
a company's export is broken off, and has to be started again.

**Going back.** Start the version before: it runs on the newer database, which is what the checks below try. Nothing
undoes a migration. The command line (`olliefms`) of the older version refuses a newer database, with "the database has migrations
newer than this build". Run commands from the newer version's image until you are on it again. That holds for one version back; for further back, run the check by hand first.

## Releases that need every old instance stopped first

These came before the checks existed. If you upgrade from before one of them, stop the old version, then start the new.

| Migration | Why |
| --- | --- |
| 0029 | [README](../../README.md#upgrading-past-migration-0029) |
| 0046 | [Tenancy](tenancy.md) |
| 0077, 0089 | [Calculated miles](computed-miles.md) |
| 0088 | [Truck tablets](truck-tablets.md) |
| New state lines for IFTA (the release says so) | [IFTA](ifta.md) |

## Checking two versions

The workflow `upgrade` runs on every pull request that touches the server, against the main it would be merged into. It does two things:

- **Swaps them.** The old version serves callers who read the lists, write records and follow the live events. The new one starts beside it, both
  serve, the old one stops. Then the new one is replaced by another copy of itself. It fails if a question that was answered before is
  refused, any answer is a server error, a stream of the new version is cut off, an event is lost or comes twice, or somebody waits longer than five
  seconds. Its log names the few lists that are refused to its caller, a service account, and so aren't tried.
- **Runs the old version's own tests on the new database**, when there are new migrations.

If you deploy less often than main moves, check the exact two versions before you do: start the workflow by hand
(Actions, `upgrade`, "Run workflow") with the commit in service and the commit to come. In a checkout, with Docker:

```sh
git worktree add ../old <commit in service> && (cd ../old && npm ci && npm run build:image)
npm run build:image
npm run test:upgrade -- ../old .
npm run test:upgrade:old -- ../old .
```

It can't see everything: an old copy that reads a record only the new version writes (a new status, say) is tried only
as far as the callers above go, and the test database is small, so a change that rewrites a large table is quicker there
than on yours.

## Rules for a change to the database

- **Add first, take away later.** Add a column with a default or as nullable. Stop using the old one in one release and drop or
  rename it in a later one, once no version that uses it can still be running.
- **A new requirement waits too.** The old version doesn't fill in a new column, so `NOT NULL` needs a default, and a check or
  a unique index must allow what the old version writes.
- **A new kind of value** (a status, a job's payload) is something the old version may read. Teach reading it one release before writing it.
- **Don't set `lock_timeout`.** It would hold for every migration after it in the same upgrade, with everybody waiting that long.
- **Keep it short.** All pending migrations run in one transaction and keep their locks until its end. Fill a large table in a background
  job, not in the migration.
- **When an old test must fail,** because the behavior it tests was changed on purpose and people on the old version lose
  nothing by it, name it in `scripts/upgrade/exceptions.json` under the migration, with the reason. It counts only for
  upgrades that cross that migration:

  ```json
  { "0103_example": [{ "file": "test/integration/x.test.ts", "test": "the test's full name", "why": "..." }] }
  ```

- **If old copies really must be stopped first,** that is an outage for everyone. Look for another way; failing that, say so
  in the feature's guide, in the table above and in the pull request's first lines.
