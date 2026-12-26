# Fleets apart from terminals: decisions

A record of what was chosen on 2026-12-26, and why. How to use it:
[fleets](../operations/fleets.md). The rules are in docs/STATE_MACHINES.md section 60.

The owner doubted that setting driver pay on a terminal, an idea taken from LoadOps, is
intuitive. One record did three jobs: where a driver is based, who they are grouped with, and
what they are paid. The owner chose to split it: **terminal** (a place), **fleet** (an optional
group) and **pay plan** (how someone is paid). This is the first half. Pay plans follow once the
per diem, minimum pay and bonus work, which edits the same code, is in.

## What others do

Read on 2026-12-26:

| Product | Place | Group | Where pay is set |
| --- | --- | --- | --- |
| [Alvys](https://docs.alvys.com/en/help/accounting-settlements/driver-rates-rules-plans-the-complete-guidex) | Offices | Fleets, optional | Reusable plans matched by fleet, driver type or tenure, or rates on one driver |
| Trimble TMW.Suite (pages for 2012 and earlier) | Terminal | Fleet, division, company, four driver types | [Rate schedules](https://learn.transportation.trimble.com/wp-content/uploads/tte/ebcbe19c93c746dd320c/olhlp/c4b148a6bdd3/PayRateBasics/05.SettingUpPayRateIndex_V.2012andEarlier.05.07.html) matched to drivers |
| [McLeod LoadMaster](https://tms-ldlc.loadtracking.com/ws/docs/types?type=com.tms.common.loadmaster.tablerows.RowDrsPayee) | Terminal | Division | The payee's record |
| [LoadOps](https://help.loadops.com/driver-and-tractor-payment-terms) | Terminals, "business units" | The same terminals | Each driver or tractor |
| [Samsara](https://kb.samsara.com/hc/en-us/articles/26089090263437-Driver-Profile-Settings) | Home terminal, for the log's time zone | Tags, several each | Not in the pages read |
| [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6160603342749) | Home terminal | Groups, several each | Not in the pages read |

None documents the terminal as the main place to set pay. Terminals stay, because a driver's log runs on
[the home terminal's time](https://www.ecfr.gov/current/title-49/subtitle-B/chapter-III/subchapter-B/part-395/subpart-A/section-395.8).

**Where we go further:** one call moves a whole group, all or nothing, with each record's own
history intact; and a trip shows up for a fleet through its truck or either of its drivers. With pay
plans, one plan per driver means that pay can't stack by accident, as Alvys's guide warns it can there.

## Decisions

- **FL1. A fleet is a record of its own, and optional.** A one-truck company never meets it.
- **FL2. One fleet at most for a driver, truck or trailer.** Samsara and Motive allow several. A fleet will choose a
  pay plan, and two fleets with two plans would leave pay ambiguous. Free labels, if wanted, would be another thing.
- **FL3. Drivers and trucks are put in separately.** A driver covering in another fleet's truck hasn't changed
  fleets, so seating moves nobody.
- **FL4. The terminal scopes cover fleets.** Both say how the company is organized. A new scope would have to be
  added to every external identity provider for no gain.
- **FL5. Filling a fleet asks for the members' scopes,** not the fleet's, because it changes the members. It
  goes through their own writes, so their rules and events hold.
- **FL6. Archive, never delete,** and only when no active member is left, as with terminals.
- **FL7. Trips don't remember a fleet.** The list asks who is in it now. Results by fleet over time would need
  the fleet at dispatch kept on the trip; that waits until a report asks for it.
- **FL8. The company has its own time zone.** It was the default terminal's, so a company had to invent a
  terminal to have one. Unset, nothing changes. A driver's pay days stay on their terminal's.
- **FL9. A fleet doesn't limit who sees what.** It filters. Limiting staff to a fleet is a separate piece of work.
