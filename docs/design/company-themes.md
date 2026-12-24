# Company themes: decisions

What was chosen on 2026-12-24, and why. The owner wants basic, codeless themes that a company's own administrator can
add, in the open core and in every plan. Anything that needs code is a chrome module, which is separate. The admin
guide is [../operations/email-and-branding.md](../operations/email-and-branding.md#the-companys-own-theme).

- **TH1. A theme is data, in the office app's format** (version 1, its `docs/themes.md`), so a self-hoster's theme
  folder can be uploaded: the upload page leaves out what is only for an install, its colors and manifest. Nothing in it is run, or read as markup or a style sheet, and a field the format
  doesn't have is refused. That keeps one company's theme from touching anybody else, and keeps it under the app's
  license exception.
- **TH2. The server keeps it and serves it**, beside the logo, so a change needs no deployment and works the same on
  one company's own server as on a hosted one. A folder on the app's host for each company was the alternative: each
  change would have been a deployment.
- **TH3. Colors stay in the company's two colors.** They reach every app, page and email
  ([company colors](company-colors.md)), and a theme's own table would have reached one. The upload page offers the
  theme's `accent` and `nav` as the two. The API refuses `colors`, so nobody believes that they were taken.
- **TH4. One request replaces the whole theme**, with its files in base64. It is saved or refused as one, with no
  files left behind by an upload that stopped. A theme is at most 2 MB, so the third that base64 adds costs little.
- **TH5. Files are checked by their bytes**: PNG or WebP of at most 512 KB and 1024 pixels each way, WOFF2 of at most
  300 KB, four fonts at most. No SVG, which can carry script: the upload page turns one into a PNG. A font's header
  is read here, and browsers check the rest themselves before using it.
- **TH6. Its files are public**, on the company's own address, named by their content and cacheable for ever, as the
  logo is: the page before sign-in needs them, and a browser sends no sign-in for a font.
- **TH7. `GET /v1/brand` shows it, beside `brand`**, also for a company with no name of its own. It isn't in
  `GET /v1/me`: truck tablets read that, and their layout is settled.
- **TH8. The company's administrator changes it** (`system:admin`), as with the logo. Each change is audited.
- **TH9. The operator can switch themes off** (`COMPANY_THEMES=off`) for a server whose companies all look alike.
  What is stored stays, and shows again when it is switched back on.
- **TH10. The About screen is out of reach.** No field names it, and the app's exception depends on it.

Better than what we compared (Fleetio, Navixy, Jira, Salesforce): a company brings its own font, text stays readable
whatever color is picked, and one theme file works on any server.

Left for later: the driver app, the name and icon of an installed app, and the font on the sign-in pages.
