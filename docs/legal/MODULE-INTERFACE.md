# Designated Module Interface

This file designates the Module Interface for the OllieFMS Module Exception
(`LICENSE-MODULE-EXCEPTION.md`), as its section 1 provides. Only OG
Holdings US, Inc. changes this designation, and only in this file in the
official source repository; a change applies to versions of the Program
released after it.

## Current designation

None yet. The module host is planned (docs/ROADMAP.md) and does not exist in
this version of the Program, so no work qualifies as an Independent Module
under this version.

When the module host ships, this file will designate:

- the `@olliefms/module-api` package, and the source directory it is built
  from, which will be licensed under Apache-2.0 (as well as being part of
  the Program) so modules can compile against it under any licence;
- the module loading mechanism (`OLLIE_MODULES` and the module manifest), as
  documented in the README and `docs/operations/`;
- the backend contracts and generic module routes that the module API
  documents.

Anything not listed here, including every other file under `src/`, is part
of the Program and not of the Module Interface.
