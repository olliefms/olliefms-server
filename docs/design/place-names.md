# Place names on the tracking page: decisions

A record of what was chosen for issue #81 (2026-12-22) and why. What a customer
sees and how to run it: [tracking.md](../operations/tracking.md).

A tracking link showed a truck as "Near 35.61, -88.81", which means nothing to
a broker without a map.

- **PN1. The data is the Census Bureau's own places, taken from the USGS.** The
  U.S. Geological Survey republishes them (2025 TIGER/Line, with 2020 census
  populations) in its National Boundary Dataset. It is better than the
  Gazetteer file first planned, which has no populations. The USGS names file
  (GNIS) gives each town's middle, because the centre of a city limit can lie
  in a bay (San Francisco's does). Natural Earth, which the server already uses
  for state lines, covers Canada and Mexico.
- **PN2. Only public domain data.** The USGS files say "Use constraints: None"
  and ask for a credit; Natural Earth asks for nothing. The README credits
  them. GeoNames is fuller for Canada and Mexico but is CC BY, a duty every
  deployer who changes the page would inherit, so it was left out.
- **PN3. The name comes from the coordinates shown.** It is worked out after
  rounding, never from the truck's real point, so a customer who sees both
  learns nothing new. A name from the real point could tell which side of a
  town's edge the truck was on.
- **PN4. A town people know.** Places of 1,000 people and up, without campuses
  and base housing. The town the point lies in wins; on the open road the
  nearest does, with a larger town reaching farther (a city of a million four
  times as far as a town of a thousand).
- **PN5. Everyday names.** "Nashville", not "Nashville-Davidson metropolitan
  government (balance)".
- **PN6. Never across a border.** A truck in El Paso is not "near Ciudad
  Juárez": a broker would read that as a load that left the country.
- **PN7. Nothing rather than a stretch.** With no town within 80 km the page
  shows the coordinates alone, as before.
- **PN8. The same words everywhere.** `position.near` is added to `tracking.v1`,
  so the page, the JSON, webhooks and email all carry it.

## Compared with other products

Samsara's and Motive's live links are documented as sharing the vehicle's
current location, with no documented way to share a coarser one
([Samsara](https://kb.samsara.com/hc/en-us/articles/360043281171-Live-Sharing),
[Motive](https://helpcenter.gomotive.com/hc/en-us/articles/31284743621533-Share-Live-Location)).
Here the customer reads where the truck is in words while the exact point
stays with the carrier unless the carrier turns it on, and the lookup never
leaves the server, so no map company learns where the fleet is.

## Limits

- A town is a circle of its area, so near a city limit the page can name the
  neighbour.
- Canada and Mexico have only their larger towns.
- 40 places formed since the 2020 census have no population in the data. They
  are kept when they cover 10 square km or more, counted as 1,000 people.
