# Driver inspection reports: decisions

A record of what was chosen on 2026-12-23 and why. The owner wants drivers to do
their DVIR (driver vehicle inspection report) on their phone. Until now the
server took single defects only. The admin guide is
[operations/inspection-reports.md](../operations/inspection-reports.md), the
rules are section 56 of `docs/STATE_MACHINES.md`.

## What the federal rules ask

Read at the source on 2026-12-23:
[49 CFR 396.11](https://www.law.cornell.edu/cfr/text/49/396.11),
[396.13](https://www.law.cornell.edu/cfr/text/49/396.13) and
[390.32](https://www.law.cornell.edu/cfr/text/49/390.32), with the
[February 2026 rule](https://www.govinfo.gov/content/pkg/FR-2026-02-19/pdf/2026-03264.pdf)
that says in so many words that these reports may be electronic (in force since
March 23, 2026). This is a summary, not legal advice.

| Question | Answer |
|---|---|
| When is a report due? | At the end of each day's work, on each vehicle driven, when the driver found or was told of a defect that affects safety or could cause a breakdown |
| And with no defects? | None is required. The February 2026 rule left it that way |
| Before a trip? | No report is required. The driver must be satisfied the vehicle is safe, and review the last report |
| What does it cover? | At least 11 named parts, from service brakes to emergency equipment |
| Who signs? | The driver. For a team, one signature does when both agree |
| Tractor and trailer? | [One report may cover the combination](https://www.fmcsa.dot.gov/safety/does-ss-39611-require-separate-dvir-each-vehicle-combination-vehicles-or-one-report-adequate) when each vehicle's defects are told apart |
| Repairs? | Before the vehicle is driven again, the carrier or its agent repairs what affects safety, and certifies on the report that each defect was repaired or needs no repair |
| The next driver? | Reviews the last report and signs that they did and that the repairs are certified, but not for a trailer no longer in the combination |
| How long is it kept? | The report, the certification and the review: three months from the day the report was written |
| Who is exempt? | Among others, a carrier that operates only one commercial vehicle |

## Decisions

- **IR1. A report lists defects; it does not hold them.** Each thing wrong is the
  same defect record as one reported alone, so work orders, the attention list
  and the next driver see it with nothing copied. What a report shows of a
  repair is read from the defect.
- **IR2. One report for the truck and its trailers**, one signature, with what
  was found kept apart for each. A report can also cover a trailer alone, for
  one hooked halfway through the day.
- **IR3. The 11 parts must be answered**; for a trailer, the five it has (brakes,
  lights, tires, coupling, wheels). We add a few that matter on the road (leaks,
  landing gear, doors). The rules do not insist that parts be listed one by one
  ([guidance, question 16](https://www.fmcsa.dot.gov/safety/driver-vehicle-inspection-reports-7)),
  but a list is what stops one being forgotten.
- **IR4. A company adds items of its own and can take none of the 11 away.** An
  item it removes or words differently is retired, not lost: a report signed
  without signal before that is still taken, with the words it was signed under.
- **IR5. A report with nothing wrong is welcome and never demanded by the
  server.** Apps ask for a pre-trip and a post-trip report every day unless the
  company switches either off, because a habit catches what a rule for defects
  only does not. No screen should call that a legal duty.
- **IR6. A driver signs with their own sign-in and typed name.** The words they
  signed under are kept with the report. Nobody else can sign for them, the
  office included. A truck's tablet has no sign-in, so it names one of the
  drivers seated in the truck and the report says it was signed there. That
  identifies the signer less firmly, so it is a tablet feature a company
  switches on (`inspections`, off by default).
- **IR7. It works without signal.** The app keeps the whole form, and gives each
  report an id of its own: sent again a day or a week later, it is saved once.
  The truck and trailers are those the driver had, while they were in the truck,
  from a day before signing to two days after, since a trailer may be dropped
  before the report is written, or hooked without signal and recorded later. A
  trailer the next driver hooked is never theirs. Older than 30 days is refused
  as a wrong clock. What can be left out without changing what was signed (a
  photo gone since, a start time after the signature) is left out rather than
  losing the report. A trailer never recorded behind the truck is refused by
  name, and the app offers to send the rest without it.
- **IR8. A late report never undoes a repair.** A known defect repaired after the
  driver signed stays repaired. A new unsafe one still takes the unit out of
  service when it arrives, because nobody has looked at it.
- **IR9. The same defect is not reported twice.** The form lists what is open and
  the driver says it is still there. Said of one certified as repaired before
  the inspection, it opens a new defect that names the old one, so a repair that
  did not hold is seen as that. Said twice, it is still one: an app that names
  the old defect again means the one that came back.
- **IR10. A unit stays out of service until its last unsafe defect is dealt
  with.** Before, closing the first of two put the truck back in service with
  the other still open. That was a fault in single defects too, and is fixed.
  The office can still put a unit back by hand; a driver who then reports the
  defect as unsafe takes it out again, and the office is told.
- **IR11. Completing the work order, or closing the defect with a reason, is the
  certification.** The person's sign-in, the time and the shop are on the
  report. A second signature step would be one more thing to forget, and a
  truck would wait on it. Apps say so beside the button.
- **IR12. The next driver signs for what they have.** The review is kept for each
  truck and trailer with how every defect stood when it was signed. Signing
  before all are certified is recorded as that, and asked for again after. One
  signature after the certification is enough, also from the driver who wrote
  the report, who drives it next most days. The
  last report asks for a signature again if a repair is reopened. Only the last
  report that lists a defect on a truck or trailer waits for one, as 396.13 asks
  for the last report; a later one without defects does not take its place. A
  repair on an older report is not signed for any more, but a defect left open
  is on the next driver's form either way.
- **IR13. Every report prints as a PDF** with the certification and the review,
  for a roadside check or an audit, from the driver's phone too.
- **IR14. The next driver reads the last report, its signature and its photos.**
  A driver otherwise reads only their own reports; `maintenance:read` reads all.
  No new scope.
- **IR15. The office gets one alert per report**, not one per defect, and none
  for a report with nothing new.
- **IR16. Reports are never changed or deleted.** A correction is another report.
  Three months is the least the rules ask, and a repair history is worth more
  than the space.

## Compared with other products

From public pages read on 2026-12-23.

- [Samsara](https://kb.samsara.com/hc/en-us/articles/43217017570829-View-or-Complete-a-DVIR-in-DVIR-2-0):
  pre-trip and post-trip, pass or fail items, photos, a safe or unsafe verdict,
  works offline, and the driver certifies earlier repairs. The office can ask for
  a minimum time. [A combined truck and trailer report exists only in its older version](https://kb.samsara.com/hc/en-us/articles/40227269615629-DVIR-2-0),
  and so does creating one from the office.
- [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6189093347229):
  separate vehicle and trailer inspections, minor and major defects, offline, and
  a defect stays on every inspection until it is fixed. After a repair the driver
  [signs it off or rejects it with a comment](https://helpcenter.gomotive.com/hc/en-us/articles/30870666684957-Inspections).
- [Fleetio](https://help.fleetio.com/en_US/inspections-item-failures): forms of
  any kind, and a failed item becomes an issue by a workflow. The next person sees
  an open issue and confirms or rejects its resolution. The page on
  [submitting from a phone](https://help.fleetio.com/en_US/submit-inspections-in-fleetio-go)
  does not describe doing it offline.
- [Whip Around](https://whiparound.com/inspect): customizable forms, photo and
  video, severity, automatic work orders, and driver, mechanic and
  return-to-service signatures.

We took the offline form, the company's own items, known defects carried into the
next inspection, and rejecting a repair that did not hold.

Where this is better:

- A report signed without signal is judged as of when it was signed. The trailer
  dropped since still counts, and a repair made meanwhile is not undone. None of
  the pages above says what happens then.
- The review records how each repair stood when the driver signed, for each
  vehicle, and asks again only when something changed. A trailer left behind is
  not signed for.
- Truck and trailers are one report with one signature, without giving up a
  history for each.

## Later

- Telling the driver who reported a defect that it was repaired.
- A list of trucks that moved without a report the company asks for.
- Reports to the owner of an intermodal chassis (396.11(b)), which have their own
  parts and USDOT numbers.
- The odometer on a report does not move preventive maintenance: a signed report
  can't be corrected, and one wrong digit would make every service overdue.
- Photos asked for on chosen items, and a least time for an inspection. The time
  taken is already kept (`startedAt`).
