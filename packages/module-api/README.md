# @olliefms/module-api

The interface an OllieFMS server module is written against. Its source is
`src/module-api/` in the olliefms-server repository; this folder only packages
it (`npm run build` here writes `dist/`). Publishing to npm comes with the
module release process (ADR 0002, phase 5); until then, build it from here.

Licensed under the Apache License, version 2.0 (`LICENSE`), so a module may use
it under any licence of its own. It is the designated Module Interface of the
OllieFMS Module Exception (`docs/legal/MODULE-INTERFACE.md`).

How to write, install and run a module: `docs/operations/modules.md` in the
server repository. A working example: `examples/modules/hello/`.

Version 0.2.0 adds tenancy: `ctx.tenant()`, the optional `tenancy` provider,
and the rule that a module's tables carry `tenant_id` with row-level security
(`docs/operations/modules.md`, "Tenancy").

Version 0.3.0 adds the factoring backend: `factoring` in a definition, with
`submit` (a schedule of accounts and its files, handed to the factor's system)
and an optional `report` (the movements the factor reported), and the types
`FactoringSubmission`, `FactoringFile` and `FactorReportEntry`.
