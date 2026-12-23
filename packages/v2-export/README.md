# olliefms-v2-export

Reads the data folder of an OllieFMS v2 server and writes an export folder
that `olliefms v2 import` loads into v3. The whole move, step by step:
[docs/operations/v2-migration.md](../../docs/operations/v2-migration.md).

It is a package of its own because LanceDB, the database v2 kept its records
in, needs a native library larger than the whole v3 server, and is needed once.

```bash
npm ci
npm start -- --db /path/to/v2/data/lancedb --files /path/to/v2/data/blobs \
  --copy-files --out ~/v2-export
```

- It only reads. The v2 folders can be mounted read-only.
- Each table becomes `<table>.ndjson`, its rows as v2 stored them.
  `manifest.json`, written last, holds the row counts and checksums the import
  checks. A folder without it is an unfinished export.
- Passwords, PINs, passkeys, API keys and tokens are not read or written.
- A table it does not know is named in the output and the manifest.
- It stops if v2 changes a table while it runs.

`send`, `import` and `discard` give an export to a v3 server over its API, try
it there and import it ([the guide](../../docs/operations/v2-migration.md),
"Through the API"). They need Node alone: no LanceDB, and no v2 folder. Run
`npm start -- --help` for their options.

`npm test` runs its tests. The server's own tests import
`test/fixtures/v2-export`, which this tool wrote from a real v2.10.0 server
filled with made-up data.
