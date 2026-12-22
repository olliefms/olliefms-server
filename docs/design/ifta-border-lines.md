# State lines for IFTA miles: decisions

A record of what was chosen (2026-12-22) and why. How to run it:
[ifta.md](../operations/ifta.md).

IFTA miles are split between states by asking which state each GPS point is
in. The lines were Natural Earth's 1:10m map, drawn for wall maps. Against the
Census Bureau's lines:

| Points tested | Wrong before | Wrong now |
| --- | --- | --- |
| About 235,000 at random in the lower 48 | 2.0%, nearly all "in no state" on coasts | under 0.01% |
| 13,250 on the US side, within 3 km of Mexico | 39% | 0 |
| 8,315 on the US side, within 3 km of Canada | 22% | 0 |
| The average point of the outlines of 15,280 US towns (some are on water) | 153 (Laredo, Laughlin, Washougal) | 0 |

The border rows leave out points within 80 m of the line, where GPS can't
tell either.

- **BL1. The Census Bureau's state lines, asked first.** They come from the
  same USGS files as the place names (2025 TIGER/Line, public domain), at
  full detail and simplified to about 50 m. The simplified copy already
  shipped for place names (200 m, no state names) was too coarse to reuse.
- **BL2. A shared line is one line.** Each stretch between two states is
  simplified once for both, so no strip belongs to neither or to both.
- **BL3. Natural Earth stays for Canada and Mexico.** The Census Bureau does
  not cover them. The country line is now the Census one: a point outside
  every state is abroad, whatever Natural Earth says.
- **BL4. The nearest province takes a point just outside one.** Within 10 km,
  so no strip along the border and no harbour (Halifax) is in no country. It
  never gives a point to a US state, whose lines already reach over the water.
- **BL5. Unfiled quarters are worked out again by themselves; filed ones are
  not.** A quarter half on old lines and half on new would be hard to
  explain, so the current quarter and the four before it are redone after an
  upgrade. A filing never changes, and the days behind a filed quarter are
  its audit records, so they move only when someone asks for a recompute
  (or a late position arrives). The return then shows what changed since
  filing. The work keeps its place, so an error or a restart loses none of
  it, and a quarter can't be filed while its miles are about to move: a
  filing would freeze a mix of old and new.
- **BL6. The lines carry a version** worked out from the data, so the next
  change of lines is picked up the same way with nothing to remember.
- **BL7. No crossing between two counted fixes goes missing.** Found on the way: a line that fell
  between the last point sampled on a stretch and the stretch's end never
  made it into the crossing log (an audit record), though the miles were
  split right. With a fix every minute that was about one in eight; with
  fixes closer together, up to half. The redone quarters get them. A `jump`
  still logs none, nor does clipping a corner of a state between two fixes
  less than 5 miles apart.
- **BL8. No migration and no setting.**

## Compared with other products

None of the help pages read for [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/31101012037277-IFTA),
[Samsara](https://kb.samsara.com/hc/articles/360046354291) and
[Geotab](https://support.geotab.com/help/mygeotab/reports/compliance-reports/ifta-report)
says which boundaries are used or how close to a border they hold. Motive's
says to change the source data and regenerate the report. Here the lines,
their source and their limits are documented, and a correction to a filed
quarter shows as a line-by-line difference from what was filed.

## Limits

- Lines between provinces, and between Mexican states, are Natural Earth's
  and can be off by a kilometre or more: Hull, in Gatineau, reads as
  Ontario. That
  matters for IFTA between provinces. Statistics Canada publishes exact ones
  under a licence that asks for attribution. The open core stays on public
  domain data only; the exact lines may come as a premium module (decided by
  Jim, 2026-12-22).
- Within about 50 m of a line a point can fall on the other side.
