# Tolls

The admin and deployer guide to tolls plaza by plaza: toll company files,
transponders, checks, and making [expenses](expenses.md) of them. The decisions
are TL1 to TL12 in [tolls.md](../design/tolls.md).

There is no setting and no environment variable. Upgrading runs migration 0117
(`0117_tolls`), which adds `toll_account`, `toll_tag`, `toll_tag_span`,
`toll_import`, `toll_charge` and `toll_payment`; nothing needs backfilling. The
server calls no outside service for this. It belongs to the `expenses`
[feature](feature-switches.md).

Toll charges tie a driver to a place and time, as positions and trips do. They
are kept until their file is taken out, are part of the
[company export](company-export.md), and go when a company is deleted.
`POSITION_RETENTION_DAYS` doesn't touch them.

## Setting up

1. **An account** for each toll company or service: `POST /v1/tolls/accounts`
   `{ "name": "Bestpass", "timezone": "America/New_York" }`. The time zone is that
   of the clock its files use; left out, the company's.
2. **Its transponders**: `POST /v1/tolls/tags`
   `{ "accountId": "…", "number": "0041 2233 4455", "vehicles": [{ "truckId": "…" }] }`.
   Spaces, dashes and leading zeros don't matter. When one moves, end the old
   vehicle and add the new one:

   ```json
   { "vehicles": [
     { "truckId": "<12>", "until": "2026-12-10T14:00:00Z" },
     { "truckId": "<15>", "from": "2026-12-10T14:00:00Z" } ] }
   ```

   Tolls not in an expense yet are matched again at once.
3. Enter **plates** on trucks and trailers, for tolls billed by plate.

## Every statement

1. **Look first.** `POST /v1/tolls/accounts/{id}/import-preview` with the file's
   text as `csv` shows what was read. If the headings aren't known, name them, or
   give column numbers from 1 where there is no heading:

   ```json
   { "csv": "…", "format": { "columns": { "date": "Txn Dt", "amount": "Amt", "tag": "Device" }, "dates": "mdy" } }
   ```

   Columns are `date`, `time`, `enteredAt`, `posted`, `amount`, `fee`, `agency`,
   `entryPlaza`, `exitPlaza`, `lane`, `vehicleClass`, `tag`, `plate`,
   `plateState`, `unit`, `id`, `type`, `lat` and `lng`.
2. **Take it in**: the same to `…/imports`. The format is kept for the next file.
   Give `amountDue` and compare it with `total`. At most 5,000 tolls a file. The
   same file again adds nothing, also when the account's time zone was put right
   since. Tolls already there keep the time they were read with: to put those
   right, take the file out (`DELETE /v1/tolls/imports/{id}`) and load it again. A
   payment that a file with offsets dates near midnight may then come in twice:
   look at the account's payments. An `id` column that only numbers the file's
   rows is refused; leave it out.
   Some files write tolls below zero. That is worked out from the first file and
   remembered; one too short to tell is refused until you give `"negative"` true or
   false in `format`.
3. **Look at what's left**: `GET /v1/tolls/charges?status=unmatched` (no vehicle
   known) and `?status=to_check` (something looks wrong). `PATCH
   /v1/tolls/charges/{id}` with a `truckId`, or `review` `ok` or `disputed` with a
   `reviewNote`. A toll waits in one list at a time: under `disputed` first, then
   until its vehicle is known, then to be checked. The account's own fees need no
   vehicle.

   | Flag | Means | Waits |
   | --- | --- | --- |
   | `duplicate` | The same vehicle, plaza and amount within ten minutes | yes |
   | `wrong_vehicle` | Tag, plate and unit number are different vehicles' | yes |
   | `truck_elsewhere` | The truck was over 25 miles away | yes |
   | `truck_parked` | The truck didn't move for hours around it | yes |
   | `billed_by_plate` | The truck has a tag, but its plate was billed: check the tag | no |

4. **Make expenses**: `POST /v1/tolls/book` (`"dryRun": true` first, to see them;
   then its `amount` as `expectedAmount`, so that nothing is booked if they come to another amount by now).
   One for each trip; without a trip, one for each vehicle, driver and month. They
   are submitted for [review](expenses.md#life-of-an-expense). `left` says what
   was not booked and why. Money back (`credits`) comes off the largest expense
   being made for the same vehicle and driver, and waits when there is none. Money back for a toll that is disputed or to
   check waits with that toll. To take
   it off an expense made before, void that one and book again.

`GET /v1/tolls/totals?from=…&to=…&groupBy=plaza` adds tolls up by `plaza`,
`agency`, `truck`, `trailer`, `driver`, `trip`, `tag`, `account` or `month`.

**Prepaid accounts.** Replenishments in a file, or entered with `POST
/v1/tolls/accounts/{id}/payments`, are not costs. Don't enter them as expenses.
The account's `balance` is what was paid in less what was charged.

**Tolls entered as one sum before.** `PUT /v1/tolls/expenses/{expenseId}` with an
`importId` or `chargeIds` puts them under that expense when they come to its
amount and none is disputed or has a flag that waits, with or without a vehicle. They can't be taken off again while they are the only paper
behind a deduction.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Driver |
|---|---|---|---|---|---|
| Read tolls, accounts, tags and totals (`expenses:read`) | yes | yes | yes | yes | own tolls |
| Everything else here (`expenses:write`) | yes | yes | yes | no | no |

## When something is refused

- **409 `toll-state`, "may be entered already".** `expenseIds` names toll expenses
  with no plazas under them. Put the tolls under one, or send `evenIfEntered` when they are
  different tolls.
- **409 `toll-state`, "an expense counts this toll".** Delete the expense, or void it
  once reviewed, change the toll, and book again.
- **409 `expense-state` on an expense.** Its amount or trip comes from its tolls.
- **409 `toll-tag-taken`.** The transponder is entered already, perhaps in another
  account.
- **Wrong account or wrong columns.** `DELETE /v1/tolls/imports/{id}` takes a
  file back out with all it added, and puts back the amounts it changed, while no
  expense counts any of them.
- **A toll whose truck or driver was swapped mid-trip.** A trip only knows its truck and
  driver of now. Tolls from before the change go to the driver who sat in the truck
  then, and to the trip only if that is still its driver. `PATCH` the charge with a
  `tripId` to say more.
- **"More than 20000 tolls are open".** `POST /v1/tolls/match` takes `accountId`,
  `from` and `to`.

## Inspecting

```sql
-- What waits, by reason.
select unnest(flags) as flag, count(*), sum(amount) from toll_charge c
 where review is null and not exists
   (select 1 from expense x where x.id = c.expense_id and x.voided_at is null) group by 1;

-- Tags on statements that nobody has entered.
select tag_number, count(*), sum(amount) from toll_charge c
 where tag_key is not null and truck_id is null and trailer_id is null
   and not exists (select 1 from toll_tag t where t.tenant_id = c.tenant_id and t.tag_key = c.tag_key)
 group by 1 order by 3 desc;
```
