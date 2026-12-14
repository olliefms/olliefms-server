# OllieFMS Module Exception, version 1.0

Copyright (C) 2026 OG Holdings US, Inc.

This is an additional permission under section 7 of the GNU Affero General
Public License, version 3 (the "AGPL"). OG Holdings US, Inc., the copyright
holder of the OllieFMS server (the "Program"), gives it in addition to the
AGPL. It takes away none of your rights under the AGPL. Words defined in the
AGPL ("convey", "modify", "Corresponding Source", "work based on") have the
same meaning here.

## 0. Purpose

A deployment of OllieFMS can load modules that add features to the Program
or replace the backend behind one of its features, without changing its API.
This exception lets anyone write such modules and convey or run them under
licence terms of their own choosing, open or proprietary, while the Program
itself, and every change to it, stays under the AGPL.

## 1. Definitions

- **Module Interface**: the files, packages and loading mechanism designated
  as the module interface in the file `docs/legal/MODULE-INTERFACE.md` of
  the official OllieFMS server source repository published by OG Holdings
  US, Inc., in the released version of the Program the module is used with.
  A designation made anywhere else, including in a copy or fork of that
  file, has no effect.
- **Independent Module**: a work that
  1. is loaded by the Program only through the Module Interface;
  2. interacts with the Program only through the Module Interface, or
     through the Program's public network API as any client may;
  3. contains no part of the Program, and is not otherwise based on the
     Program, except for declarations, types and helpers that the Module
     Interface provides for modules to use; and
  4. does not modify, patch, wrap or replace any part of the Program, on
     disk or in memory (for example by monkey-patching, intercepting module
     loading or altering objects the Program did not hand it for that
     purpose), except by means the Module Interface offers.

  A work can be an Independent Module whatever it does through the Module
  Interface, including replacing the backend for identity, accounting,
  tracking or any other feature that the Module Interface lets a module
  provide.
- **Combined Work**: the Program, or a modified version of it that keeps
  this exception, together with one or more Independent Modules, whether
  loaded and run together, conveyed together, or offered together to users
  over a network.

## 2. The permission

You may run, convey, and let users interact over a network with a Combined
Work, and you may convey an Independent Module on its own, under terms of
your choice for each Independent Module, without those Independent Modules
becoming subject to the AGPL. In particular:

- the Corresponding Source of the Program, or of a Combined Work, need not
  include the source code of any Independent Module; and
- AGPL section 13 requires you to offer the Corresponding Source of the
  Program as you run or modified it, not of the Independent Modules it
  loads.

This permission applies only while:

1. the Program, and every modification of it in the Combined Work, remains
   under the AGPL, and you meet the AGPL's terms for it, including offering
   its Corresponding Source to users who interact with a modified version
   over a network (AGPL section 13);
2. you do not claim that an Independent Module is part of the Program, or
   that OG Holdings US, Inc. wrote, endorses, certifies or supports it,
   unless that is true; and
3. where a Combined Work is offered to users over a network, users can learn
   which Independent Modules it runs, with their names, publishers and
   versions (for example through the Program's system information
   endpoint).

## 3. What this permission does not cover

- A change to the Program's own source, or a work that fails any part of the
  definition of an Independent Module, is a modification of the Program or a
  work based on it, and is covered by the AGPL alone.
- Code copied from the Program into a module, other than what the Module
  Interface provides for that purpose, makes that module a work based on the
  Program.
- This exception grants no trademark rights, and no patent licence beyond
  what the AGPL grants.
- This exception does not license any Independent Module. Each module's own
  licence governs it.

## 4. Modified versions of the Program

When you convey a copy of the Program or a work based on it, you may, at
your option, remove this additional permission from that copy, as AGPL
section 7 allows. If you keep it, the permission continues to apply to your
modified version, but only for modules that use the Module Interface as
designated for the version of the Program yours is based on; changes you
make to files of the Module Interface are modifications of the Program and
stay under the AGPL.

## 5. Versions

OG Holdings US, Inc. may publish revised versions of this exception and
revised designations of the Module Interface. Each released version of the
Program states which version of this exception applies to it, and a revision
never withdraws the permission from versions of the Program already
released. An Independent Module that met the terms of this exception for a
given version of the Program may go on being used and conveyed with that
version under those terms.
