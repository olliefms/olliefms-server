# Company colors: decisions

What was chosen on 2026-12-24, and why. The owner asked for a color designer in
the company's settings, on a page of its own beside the logo (Appearance), that reaches the truck tablet and every app: pick a main
color and have the rest worked out, or start from the logo. The admin guide is
[../operations/email-and-branding.md](../operations/email-and-branding.md#the-brand).

- **CP1. The server works the palette out, once** (`src/email/palette.ts`), and
  every app gets the finished colors in `GET /v1/me` and `GET /v1/brand`. The
  driver app and the tablet had each written their own rules from one main
  color, and a third set in the office app would have made three looks. A fix to
  the rules reaches every app with the server's upgrade.
- **CP2. A company chooses two colors at most:** `mainColor` for buttons, links
  and what is chosen, `menuColor` for the menu and top bars. The rest is
  derived and never stored. Slack's custom theme has a swatch to pick for each
  element, which leaves it to the person whether the result can be read. With no menu color the menu
  is a deep shade of the main one.
- **CP3. OKLCH, and contrast that is measured.** Shades are made in OKLCH, where
  a step in lightness looks equal in every hue, as Google's Material colors do
  in HCT. Then each pair is held to WCAG 2.2 AA: 4.5 to 1 for text, 3 to 1 for
  marks and outlines, on every ground a palette has. The nearest shade that passes is used, and a color that
  already passes is left exactly as chosen. A test tries 216 main colors, and 7
  of them with 216 menu colors, in both modes, the tablet's shades included.
  A button is the exception, as WCAG has it: its words say what it is, so they
  are held to 4.5 to 1 and `button` keeps the company's color as long as it can
  be told from a page or a card (1.15 to 1). Held to 3 to 1, a yellow company got
  mustard buttons. `accent` is for marks with no words, and is still held to 3.
- **CP4. The names are the office app's theme colors**, without the six status
  ones and with `button` and `onButton` added, so a palette goes over a theme name by name. A company's palette wins
  over an install's theme; its fonts, corners and spacing stay the theme's.
- **CP5. Status colors are the apps' and never follow the company.** The palette
  steers clear of danger and warning instead: for a main color from red through orange to
  yellow, links and chosen rows are neutral, or take the menu color when that is
  safe. So in a red company's app red words still mean trouble. Green is left alone:
  the built-in theme is green too, and taking a link for good news does no harm. Google's
  Material goes the other way and shifts its error color toward the brand's
  (`harmonized` in its dynamic color package).
- **CP6. Night is its own palette, not the day's turned round.** Buttons are no
  brighter than a mid tone and less vivid, and the menu is dark whatever was
  chosen, so a yellow company doesn't light up the cab.
- **CP7. The tablet follows the whole palette, in stricter shades of its own**
  (`palette.tablet`; the owner's wish on 2026-12-24, in place of button color only). Cab is
  read at arm's length, in full sun and at night, so: words 12 to 1 and quieter
  ones 6 to 1, grounds nearly white by day and nearly black at night, and a menu
  that is dark in both, because the top line's status words are read on it. Its
  layout stays, and so do its status colors, which every ground is checked
  against. A main color that could be taken for Cab's "late" gives neutral marks
  (`accent`), while buttons (`button`) keep it.
- **CP8. Suggestions are menu colors for the main color chosen:** deep, same,
  charcoal, blend (a hue 45 degrees away) and contrast (the one across). A main
  color from red to yellow, or a grey, gets navy in place of blend. None is a darkened
  orange or yellow, which is mud: a deep menu of those is close to charcoal. They are pairs to
  save like any other; which one was picked is not stored.
- **CP9. The logo is read in the browser, by the office app.** Decoding uploaded
  images on the server would need an image library and its security record for
  one button. The logo is public, so any address may read it (CORS `*`). The app takes the strongest color as main and the next one that
  differs enough as menu, and fills in the two fields; nothing is saved until
  the person saves.
- **CP10. Email and the tracking page follow, in light only.** Mail apps don't
  say which mode they show, and logos are made for white. How a load is doing is
  written on the palette's soft color, not the button color, so a red carrier's
  "In transit" doesn't read as an alarm. PDFs stay black on white.
- **CP11. The sign-in page keeps the exact main color** it had, under the logo and
  on its buttons, which have an outline of their own; a menu color, when
  chosen, takes the band. The apps' pages before sign-in do the same.
- **CP12. Free, in the open core.** It extends the logo and color companies
  already set there.

Where this improves on what fleets can buy: in a short search (2026-12-24) we
found no fleet product that documents taking one color or a logo and theming the office, the driver's phone, the truck's
tablet and the customer's tracking page together, with readable text guaranteed
by test and warnings that can't be mistaken for the brand.
