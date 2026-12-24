# A company's own menu and bars

For whoever runs an olliefms server for several companies, and their administrators. A chrome module is code that
draws the office app's menu and bars for one company. What it can do, and how to write one, is in the office app's
[guide](https://github.com/olliefms/olliefms-app/blob/main/docs/chrome.md).

The office app has to be a version that reads it: one whose guide names this page.

**With one company, you don't need this:** name the module in the office app's own `OLLIEFMS_CHROME` setting.

## Give a company a module

1. **Review its code.** It runs in every browser of that company, in a sealed frame. The guide lists what the seal
   doesn't stop.
2. **Put its files on the office app's host,** under `/extensions/` in a folder for that version, such as
   `/extensions/acme/2/`. Leave approved files as they are: a new version is a new folder. Anyone who knows the
   address can read them, other companies too, so there can be no secrets in them.
3. **Set it for the company.** Its people see it within about five minutes, or when they next open the app:

   ```bash
   olliefms --tenant acme tenant chrome set /extensions/acme/2/chrome.json
   ```

`olliefms --tenant acme tenant chrome show` says which one it has and whether it is on. The path is
that of a `.json` file in a folder under `/extensions/`, in lowercase letters, digits, `.`, `-` and `_`, and at most
200 characters. If the company's administrators have switched theirs off, a new version stays off. The server doesn't check that the files are there:
without them, the app shows its standard layout and its About screen says why.

## Take it away, or go back

- **To the version before:** set that version's path again.
- **Altogether:** `olliefms --tenant acme tenant chrome remove`.
- **By the company itself:** an administrator (`system:admin`) switches it off and on with
  the office app, under Settings, Appearance, or with `PATCH /v1/settings/chrome` `{"on": false}`. They can't choose another module.

Every instance gives the new path within about five seconds. An open app asks every five minutes. While the
database can't be reached, an instance goes on giving the last path it read. Each change is in
`admin_audit`: `tenant chrome set`, `tenant chrome remove` and `tenant chrome switch`.

`GET /v1/brand` gives the path to anyone, as the office app needs it before sign-in. It is kept in `tenant_setting`
under `chrome`, and is in the company's export. There is no environment variable, and no migration.
