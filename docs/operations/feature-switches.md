# Switching features off

For a company's administrators and for the server's operator. Why it works this way:
[../design/feature-switches.md](../design/feature-switches.md).

Not every carrier does its own fuel tax, sells invoices to a factor or keeps books here.
A company can switch off what it has no use for. The apps then leave it out, it sends no
reminders, and nobody can add to it by mistake. **Nothing is deleted.** Switch a feature
on again and every record is where it was.

Everything is on until you switch it off, also after an upgrade that adds a feature.
Loads, trips, customers, facilities, drivers, trucks, trailers and documents are always on.

## The features

| Feature | What it is | Needs |
| --- | --- | --- |
| `invoicing` | Invoices to customers: issuing, sending, marking paid | |
| `receivables` | Customer payments, adjustments, collection notes, aging, account statements | `invoicing` |
| `factoring` | Factors, schedules and what they hold | `receivables` |
| `carrier_statements` | Statements from a carrier you are leased to | `receivables`, `expenses` |
| `expenses` | Fuel, tolls, repairs and other costs, and their approval | |
| `driver_pay` | Pay statements, pay adjustments, recurring deductions, escrow, per diem, bonuses | |
| `receivables` | An overdue invoice is listed as overdue also when part of it was paid, and follow-up dates no longer hold it back |
| `driver_pay` | A terminal can't be given a pay schedule. Notices about escrow to be returned stop as well: return it first |
| `accounting` | Ledger, bills, bank accounts, financial reports | `invoicing` |
| `ifta` | Quarterly fuel tax returns | `expenses` |
| `maintenance` | Maintenance records, service programs, defects | |
| `inspections` | Drivers' signed inspection reports (DVIR) | `maintenance` |
| `compliance` | Permits, filings, insurance records | |
| `hours_of_service` | Drivers' available hours, and trip plans that keep to them | |
| `scale_tickets` | Scale tickets and axle weight checks | |
| `tracking` | Tracking links and updates for brokers and customers | |
| `driver_tips` | Tips drivers leave each other about stops | |

A feature can't be on without what it needs. To switch off `expenses`, switch off `ifta`
in the same request.

## How to

A company's owner, or their agent or service account with `system:admin`:

```
GET   /v1/settings/features
PATCH /v1/settings/features     {"ifta": false, "factoring": false}
```

`true` switches one on again. Only the features named change, all of them or none.
Repeating a request changes nothing, so a setup script can safely run twice.

`GET` also shows what is `unfinished` in each, such as unpaid invoices, escrow held or open defects.
Look at it first: **nobody is reminded of those any more once the feature is off.**

The server's operator, on the host:

```bash
olliefms --tenant acme tenant features list
olliefms --tenant acme tenant features set ifta=off factoring=off
```

or when making a company over the API (`instance:provision` or `instance:write`,
[operator access](operator-access.md)):

```
POST /v1/instance/tenants   {"slug": "acme", "name": "Acme", "features": {"ifta": false}}
```

Each change is in the audit log as `tenant features set`, with who made it.
It counts from the next request, on every server process.

## What off means

- **Adding or changing is refused** with 403 `feature-off`, for everyone and every app.
- **Taking something back is not.** An invoice can still be voided, a payment reversed, a pay
  statement reopened, a tracking link revoked. Otherwise a load that was invoiced could
  not be cancelled any more.
- **Looking still works.** Old invoices and pay statements can be read, printed and
  [exported](company-export.md).
- **Reminders and to-dos stop**: its daily notices, and its items on the
  [needs-attention list](attention.md). A notice about something that already happened may
  still arrive. Switched on again, whatever is still due then is on the list at once, and most
  of it is said once more in the next daily notices. After months off, that can be a few
  at a time.
- **Tablets lose it too**, whatever [their own switches](truck-tablets.md) say.

Some are worth knowing beforehand:

| Off | Then |
| --- | --- |
| `compliance` | Permits, filings and insurance no longer hold back or warn at dispatch. Licences, medical cards, registrations and annual inspections still do |
| `maintenance` | No warning at dispatch for overdue service. A unit marked out of service still can't be dispatched. The law still asks for a maintenance file: keep it somewhere |
| `inspections` | A driver without signal may have signed a report before you switched it off. It is still accepted when it arrives |
| `hours_of_service` | No warning at dispatch when a driver runs short of hours. Hours sent with a check call are left out; the call itself counts |
| `tracking` | Every link says tracking is paused, and brokers get no updates. The same links work again when it is on, without a flood of old updates |
| `expenses` | A scale ticket can't be entered with its fee. Without a fee it can |
| `ifta` | Truck locations are still kept for it, so a quarter is complete if you switch it on again. They are kept for as long as the company has an [IFTA profile](ifta.md) |
| `accounting` | Invoices and costs are still posted in the background, so the books are right if you switch it on again |

`factoring` can't be switched off while a customer's invoices go to a factor, or while an open
invoice does, since those tell the customer whom to pay (409 `feature-in-use`). Set the
customers to `direct`, and collect the open invoices or take the factor off them.

A lease operator whose carrier does the invoicing, the fuel tax and the settlements
might switch off `receivables`, `factoring`, `ifta` and `tracking`, and `driver_pay` when
the owner is the only driver.

## For apps

`features` in `GET /v1/me` lists what is on; leave out the rest. In the API document
`x-feature` on an operation names the feature it belongs to, and `x-taken-while-off` marks the writes that are
taken all the same. An older server sends no
`features`: treat everything as on.

## Upgrading

No migration, environment variable or new scope. Every company starts with everything on.
A server put back to an older release ignores the switches, and everything is on again.
