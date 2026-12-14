# OllieFMS Module Exception, version 1.0

Copyright (C) 2026 OG Holdings US, Inc.

This is an additional permission under section 7 of the GNU Affero General
Public License, version 3 ("AGPL"). It applies to the OllieFMS server (the
"Program"), whose copyright holder is OG Holdings US, Inc., and is given in
addition to the AGPL. It takes away none of your rights under the AGPL.

## 0. Purpose

OllieFMS is built so that a deployment can load modules that extend the
Program or replace the backend behind one of its features, without changing
its API. This exception lets anyone write such modules and distribute or run
them under licence terms of their own choosing, open or proprietary, while
the Program itself, and every change to it, stays under the AGPL.

## 1. Definitions

- **Module Interface**: the source files, packages and documented loading
  mechanism that OG Holdings US, Inc. designates as the module interface in
  `docs/legal/MODULE-INTERFACE.md` of the Program's official source
  repository, in the version of the Program the module is used with.
- **Independent Module**: a work that
  1. is loaded by the Program only through the Module Interface;
  2. communicates with the Program only through the Module Interface (it may
     also call the Program's public network API, as any client may);
  3. contains no part of the Program, and is not based on the Program, other
     than declarations, types and helpers that the Module Interface itself
     provides for modules to use; and
  4. does not modify the Program, its Module Interface, or how the Program
     enforces authorization, tenancy or licensing checks.
- **Combined Work**: the Program and one or more Independent Modules, loaded
  together and run, conveyed, or offered to users over a network.

## 2. The permission

You may make, run, convey, and let users interact over a network with a
Combined Work, and you may convey an Independent Module on its own, under
terms of your choice for each Independent Module, without those modules
becoming subject to the AGPL, provided that:

1. the Program, and any modification of the Program in the Combined Work,
   remains under the AGPL (this exception included or not, at your choice
   under section 4), and you meet the AGPL's terms for it, including
   offering its Corresponding Source to users who interact with it over a
   network (AGPL section 13);
2. you do not claim that an Independent Module is part of the Program, nor
   that OG Holdings US, Inc. wrote, endorses or supports it, unless it did; and
3. where a Combined Work is offered to users over a network, users can learn
   which Independent Modules it runs (for example through the Program's
   system information endpoint, which the Module Interface keeps populated).

## 3. What this permission does not cover

- A change to the Program's own source, including a "module" that patches,
  wraps or replaces Program code outside the Module Interface, is a
  modification of the Program and remains under the AGPL alone.
- Code copied from the Program into a module, other than what the Module
  Interface provides for that purpose, makes that module a work based on the
  Program.
- This exception grants no trademark rights and no patent licence beyond what
  the AGPL grants.

## 4. Removing the permission

When you convey a copy of the Program or a work based on it, you may, at
your option, remove this additional permission from that copy, as AGPL
section 7 allows. If you modify the Module Interface, the permission applies
to your modified version only if you keep this exception in it.

## 5. Versions

OG Holdings US, Inc. may publish revised versions of this exception. A version
of the Program says which version applies to it. An Independent Module that
met the terms of the exception for a given version of the Program may go on
being used with that version under those terms.
