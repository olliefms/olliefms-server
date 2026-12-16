# Designated Module Interface

This file designates the Module Interface for the OllieFMS Module Exception
(`LICENSE-MODULE-EXCEPTION.md`), as its section 1 provides. Only OG
Holdings US, Inc. changes this designation, and only in this file in the
official source repository; a change applies to versions of the Program
released after it.

## Current designation

Module interface version 0.1.0 (`MODULE_API_VERSION`), from the first release
of the Program that contains the module host. The Module Interface is:

1. **The module API**: the source directory `src/module-api/` of the Program,
   and the `@olliefms/module-api` package built from it (`packages/module-api/`).
   Besides being part of the Program, these files are licensed under the
   Apache License, version 2.0 (`packages/module-api/LICENSE`), so a module may
   compile against them, and copy the declarations, types and helpers they
   provide, under any licence.
2. **The module loading mechanism**: the `OLLIE_MODULES` setting, and a
   package whose default export (or `module` export) is the value
   `defineModule` returns, as `docs/operations/modules.md` documents.
3. **What the Program hands a module through the module API**: the
   `ModuleContext` (database access through `ModuleDb`, confined by contract to
   the module's own schema `mod_<name>`; its settings and connect credentials;
   queueing its own jobs; writing journal events about the kinds of record it
   declares and raising the notification types it declares; its log), the
   journal events delivered to its event subscription, its migrations folder
   run in its own schema, its connect flow, its CLI commands, and the scopes,
   event kinds and notification types it declares, which the Program adds to
   its catalogs.
4. **The generic module routes** `/v1/modules`, which administrators and
   clients use to list, enable, configure and connect modules.

Reading or writing the Program's database outside the module's own schema
other than as item 3 describes, or loading a module by any means other than
item 2, is not use of the Module Interface. Backend contracts, which let a
module replace what a core feature does behind its routes, will be added to
this designation as each is built.

Anything not listed here, including every other file under `src/`, is part
of the Program and not of the Module Interface.
