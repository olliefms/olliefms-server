import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { z } from "zod";
import { nameArg, UUID_RE } from "../../cli/args.js";
import { type AuditDraft, audited, auditedEach } from "../../cli/audit.js";
import { errorChain, failed, notFound, refused, usage } from "../../cli/errors.js";
import { table } from "../../cli/output.js";
import { revocation, revocationLines } from "../../cli/revocation.js";
import type { Command } from "../../cli/runner.js";
import type { Config } from "../../config.js";
import type { Tx } from "../../db/client.js";
import { type PrincipalStatus, principal as principalTable } from "../../db/schema/index.js";
import type { OwnerGuard } from "../auth/builtin.js";
import { builtinUserExists, lockBuiltinUsers } from "../auth/builtinAccount.js";
import { BUILTIN_ISSUER, findPrincipalBySubject, type PrincipalRecord } from "../auth/directory.js";
import { isDevicePrincipal, StatusRefused, setPrincipalStatus } from "../auth/principalStatus.js";
import { lockBootstrapShared, matchableIssuers, UNLINKED_ISSUER } from "../auth/provisioning.js";
import { endPushSubscriptions } from "../auth/signedOut.js";
import {
  configuredIssuer,
  issuerArg,
  issuerLabel,
  principalRef,
  readInput,
  shownIssuer,
  subjectArg,
} from "./issuers.js";

// The local principal directory, in either mode. A principal is who someone
// is; what they may do comes from their token (or, for a built-in account,
// their roles). These commands never touch a user's roles or credentials.

// Named columns only, so a new column is not shown by default.
const COLUMNS = {
  id: principalTable.id,
  kind: principalTable.kind,
  issuer: principalTable.issuer,
  subject: principalTable.subject,
  status: principalTable.status,
  displayName: principalTable.displayName,
  username: principalTable.username,
  name: principalTable.name,
  email: principalTable.email,
  emailVerified: principalTable.emailVerified,
  createdAt: principalTable.createdAt,
  updatedAt: principalTable.updatedAt,
  lastSeenAt: principalTable.lastSeenAt,
};
type Row = { [K in keyof typeof COLUMNS]: PrincipalRecord[K] };

// What the CLI shows of a principal. Email only when there is one. The builtin
// marker is never shown: its issuer's URL is.
function present(row: Row, config: Config) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    issuer: shownIssuer(row.issuer, config),
    ...(row.issuer === UNLINKED_ISSUER ? { unlinked: true } : {}),
    subject: row.subject,
    displayName: row.displayName,
    username: row.username,
    name: row.name,
    ...(row.email ? { email: row.email, emailVerified: row.emailVerified } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastSeenAt: row.lastSeenAt,
  };
}

const showLines = (row: Row, config: Config) =>
  table([
    ["id", row.id],
    ["label", row.displayName],
    ["kind", row.kind],
    ["status", row.status],
    ["issuer", issuerLabel(row.issuer, config)],
    ["subject", row.subject],
    ...(row.username ? [["username", row.username]] : []),
    ...(row.name ? [["name", row.name]] : []),
    ...(row.email ? [["email", `${row.email}${row.emailVerified ? " (verified)" : ""}`]] : []),
    ["created", row.createdAt.toISOString()],
    ["updated", row.updatedAt.toISOString()],
    ["last seen", row.lastSeenAt?.toISOString() ?? "never recorded"],
  ]);

const EXTERNAL_OWNER_WARNING =
  "OIDC_ISSUER is set, so roles live at the identity provider and this server cannot know who holds the " +
  "owner role; if this locks every owner out, `olliefms principal enable` or `principal relink` recovers";

const builtinAwayWarning = (id: string) =>
  `${id} was a built-in account's principal: that account's sign-in now fails closed until a principal ` +
  "is linked to it again";

const STATUSES = ["active", "disabled"] as const;
const KINDS = ["user", "service"] as const;

const list: Command = {
  name: "principal list",
  synopsis: "[--issuer I] [--orphaned] [--status active|disabled] [--kind user|service]",
  summary:
    "List principals with their labels. --orphaned lists those whose issuer is not the configured one " +
    "(unlinked ones included), which match no token.",
  options: {
    issuer: { type: "string" },
    orphaned: { type: "boolean" },
    status: { type: "string" },
    kind: { type: "string" },
  },
  prepare(input, { config }) {
    const status = input.string("status");
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) {
      throw usage("--status must be active or disabled");
    }
    const kind = input.string("kind");
    if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) {
      throw usage("--kind must be user or service");
    }
    const issuerValue = input.string("issuer");
    const issuer = issuerValue === undefined ? undefined : issuerArg(issuerValue, config).stored;
    const orphaned = input.flag("orphaned");
    return async ({ db }) => {
      const rows = await db
        .select(COLUMNS)
        .from(principalTable)
        .where(
          and(
            issuer !== undefined ? eq(principalTable.issuer, issuer) : undefined,
            orphaned
              ? notInArray(principalTable.issuer, matchableIssuers(config.oidc?.issuer ?? null))
              : undefined,
            status !== undefined ? eq(principalTable.status, status as PrincipalStatus) : undefined,
            kind !== undefined ? eq(principalTable.kind, kind as (typeof KINDS)[number]) : undefined,
          ),
        )
        .orderBy(asc(principalTable.createdAt), asc(principalTable.id));
      return {
        data: { principals: rows.map((row) => present(row, config)) },
        text: table([
          ["ID", "KIND", "STATUS", "LABEL", "ISSUER", "SUBJECT", "EMAIL"],
          ...rows.map((row) => [
            row.id,
            row.kind,
            row.status,
            row.displayName,
            issuerLabel(row.issuer, config),
            row.subject,
            row.email ?? "-",
          ]),
        ]),
      };
    };
  },
};

const noSuchPrincipal = () => notFound("principal-not-found", "no such principal");

const show: Command = {
  name: "principal show",
  synopsis: "<principal>",
  summary: "Show one principal. <principal> is a principal id.",
  args: [1, 1],
  prepare(input, { config }) {
    const id = principalRef(input.positionals[0]);
    return async ({ db }) => {
      const [row] = await db.select(COLUMNS).from(principalTable).where(eq(principalTable.id, id));
      if (!row) throw noSuchPrincipal();
      return { data: { principal: present(row, config) }, text: showLines(row, config) };
    };
  },
};

const isUniqueViolation = (err: unknown) => errorChain(err).some((e) => e.code === "23505");

const add: Command = {
  name: "principal add",
  synopsis: "--issuer I --subject S [--name N]",
  summary:
    "Register a person or service so that provisioning off admits them. A service account's subject is " +
    "its client id. The principal is created active.",
  options: { issuer: { type: "string" }, subject: { type: "string" }, name: { type: "string" } },
  prepare(input, { config }) {
    const issuer = issuerArg(input.string("issuer"), config);
    const subject = subjectArg(input.string("subject"), issuer.stored);
    const name = nameArg(input.string("name"));
    return async ({ db }) => {
      const draft: AuditDraft = {
        target: null,
        detail: { issuer: issuer.stored, subject, kind: "user" },
      };
      const row = await audited(db, "principal add", draft, async (tx) => {
        // Bootstrap must not count zero while this commits.
        await lockBootstrapShared(tx);
        const [inserted] = await tx
          .insert(principalTable)
          .values({
            kind: "user",
            issuer: issuer.stored,
            subject,
            status: "active",
            displayName: name ?? subject,
            name: name ?? null,
          })
          .onConflictDoNothing()
          .returning(COLUMNS);
        if (!inserted) {
          throw refused("principal-exists", "a principal with that issuer and subject already exists");
        }
        draft.target = inserted.id;
        draft.detail.principalId = inserted.id;
        return inserted;
      });
      const warnings = [...issuer.warnings];
      if (issuer.stored === BUILTIN_ISSUER) {
        if (!(await builtinUserExists(db, subject)))
          warnings.push("no user has this id, so the principal matches no sign-in");
      }
      return {
        data: { principal: present(row, config) },
        text: [`added principal ${row.id}`],
        warnings,
      };
    };
  },
};

// Takes the locks a principal change needs, in the order every writer takes
// them: the owner lock (built-in mode), the users of any built-in pair the
// change touches, then the principal rows. In built-in mode it refuses a change
// that leaves no active owner where there was one. In external mode roles live
// at the provider and there is no guard.
async function changePrincipals<T>(
  tx: Tx,
  { config, owners }: { config: Config; owners: OwnerGuard | undefined },
  ids: readonly string[],
  // Built-in subjects the change links principals to.
  linksTo: readonly string[],
  change: (rows: Map<string, PrincipalRecord>) => Promise<T>,
): Promise<T> {
  // The IdP's owner protection, in built-in mode only.
  const guard = config.oidc === null ? owners : undefined;
  if (config.oidc === null && !guard) throw failed("built-in mode needs the built-in identity provider");
  const seen = await tx
    .select()
    .from(principalTable)
    .where(inArray(principalTable.id, [...ids]));
  if (seen.length !== new Set(ids).size) throw noSuchPrincipal();
  if (guard) await guard.lockOwners(tx);
  const userIds = [
    ...new Set([...seen.filter((p) => p.issuer === BUILTIN_ISSUER).map((p) => p.subject), ...linksTo]),
  ]
    .filter((id) => UUID_RE.test(id))
    .sort();
  await lockBuiltinUsers(tx, userIds);
  const locked = await tx
    .select()
    .from(principalTable)
    .where(inArray(principalTable.id, [...ids]))
    .orderBy(asc(principalTable.id))
    .for("no key update");
  const rows = new Map(locked.map((row) => [row.id, row]));
  for (const before of seen) {
    const now = rows.get(before.id);
    // The users locked above were chosen by the pair read before the lock.
    if (!now || now.issuer !== before.issuer || now.subject !== before.subject) {
      throw changedMeanwhile();
    }
  }
  const ownersBefore = guard !== undefined && (await guard.activeOwnerExists(tx));
  const result = await change(rows);
  if (ownersBefore && !(await guard.activeOwnerExists(tx))) {
    throw lastOwnerRefusal();
  }
  return result;
}

const deviceRefusal = () => refused("device-principal", "device principals are not relinked or unlinked");
const revokedDeviceRefusal = () =>
  refused("device-revoked", "the device is revoked; its principal stays disabled. Enrol a new device");
const lastOwnerRefusal = () => refused("last-owner", "that would leave no active owner");
const changedMeanwhile = () => failed("a principal changed while this ran; run it again");

const refuseDevice = (row: PrincipalRecord) => {
  if (isDevicePrincipal(row)) throw deviceRefusal();
};

// How the CLI reports what setPrincipalStatus refuses.
function statusRefusal(err: unknown): never {
  if (!(err instanceof StatusRefused)) throw err;
  if (err.refusal === "not-found") throw noSuchPrincipal();
  if (err.refusal === "device-revoked") throw revokedDeviceRefusal();
  if (err.refusal === "last-owner") throw lastOwnerRefusal();
  if (err.refusal === "service-client-disabled") {
    throw refused(
      "service-client-disabled",
      "this service account's client is disabled or gone; use olliefms idp service-account enable",
    );
  }
  if (err.refusal === "user-disabled") {
    throw refused("user-disabled", "the user is disabled; use olliefms user enable, which enables both");
  }
  throw changedMeanwhile();
}

type Target = { issuer: string; subject: string };

// Compare-and-set from the pair the row was locked with. Null when nothing changed.
async function relinkOne(tx: Tx, row: PrincipalRecord, to: Target): Promise<Row | null> {
  refuseDevice(row);
  if (row.issuer === to.issuer && row.subject === to.subject) return null;
  const holder = await findPrincipalBySubject(tx, to.issuer, to.subject);
  if (holder && holder.id !== row.id) {
    throw refused("subject-taken", "another principal holds that issuer and subject");
  }
  const [updated] = await tx
    .update(principalTable)
    .set({ issuer: to.issuer, subject: to.subject, updatedAt: new Date() })
    .where(
      and(
        eq(principalTable.id, row.id),
        eq(principalTable.issuer, row.issuer),
        eq(principalTable.subject, row.subject),
      ),
    )
    .returning(COLUMNS)
    .catch((err: unknown) => {
      if (isUniqueViolation(err)) {
        throw refused("subject-taken", "another principal holds that issuer and subject");
      }
      throw err;
    });
  if (!updated) throw changedMeanwhile();
  // The old sign-in no longer reaches this principal, so nor may its push.
  await endPushSubscriptions(tx, { principalId: row.id });
  return updated;
}

const MAP_MAX_BYTES = 1024 * 1024;
const MAP_MAX_ENTRIES = 10_000;
const MapFile = z
  .array(z.object({ principal: z.string(), subject: z.string() }).strict())
  .min(1)
  .max(MAP_MAX_ENTRIES);

function parseMap(text: string, issuer: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw usage("the map file is not JSON");
  }
  const parsed = MapFile.safeParse(value);
  if (!parsed.success) {
    throw usage(
      `the map file must be a JSON list of 1 to ${MAP_MAX_ENTRIES} {"principal", "subject"} objects`,
    );
  }
  const entries = parsed.data.map((entry, at) => ({
    principal: principalRef(entry.principal),
    subject: subjectArg(entry.subject, issuer, `subject of entry ${at + 1}`),
  }));
  if (new Set(entries.map((e) => e.principal)).size !== entries.length) {
    throw usage("the map file names a principal more than once");
  }
  if (new Set(entries.map((e) => e.subject)).size !== entries.length) {
    throw usage("the map file names a subject more than once");
  }
  return entries;
}

const relink: Command = {
  name: "principal relink",
  synopsis: "<principal> --issuer I --subject S | --map FILE [--issuer I]",
  summary:
    "Point a principal at another (issuer, subject), keeping its id, for example after switching identity " +
    "provider. --map FILE (- reads stdin) is a JSON list of {principal, subject}, applied all or nothing, " +
    "with --issuer defaulting to the configured one. Refuses a subject another principal holds.",
  options: { issuer: { type: "string" }, subject: { type: "string" }, map: { type: "string" } },
  args: [0, 1],
  prepare(input, { config, io, owners }) {
    const mapPath = input.string("map");
    if (mapPath !== undefined) {
      if (input.positionals.length || input.string("subject") !== undefined) {
        throw usage("--map takes no <principal> and no --subject");
      }
      const issuerValue = input.string("issuer");
      const issuer =
        issuerValue === undefined
          ? { stored: configuredIssuer(config), warnings: [] }
          : issuerArg(issuerValue, config);
      return async ({ db }) => {
        const entries = parseMap(await readInput(io, mapPath, MAP_MAX_BYTES, "map file"), issuer.stored);
        const drafts = entries.map((entry) => ({
          target: entry.principal,
          detail: {
            principalId: entry.principal,
            toIssuer: issuer.stored,
            toSubject: entry.subject,
            map: true,
          } as Record<string, unknown>,
        }));
        const warnings = [...issuer.warnings];
        const linksTo = issuer.stored === BUILTIN_ISSUER ? entries.map((e) => e.subject) : [];
        const relinked = await auditedEach(db, "principal relink", drafts, (tx) =>
          changePrincipals(
            tx,
            { config, owners },
            entries.map((e) => e.principal),
            linksTo,
            async (rows) => {
              const done: Row[] = [];
              for (const [at, entry] of entries.entries()) {
                const row = rows.get(entry.principal);
                if (!row) throw noSuchPrincipal();
                Object.assign(drafts[at]?.detail ?? {}, { fromIssuer: row.issuer, fromSubject: row.subject });
                if (row.issuer === BUILTIN_ISSUER && issuer.stored !== BUILTIN_ISSUER) {
                  warnings.push(builtinAwayWarning(row.id));
                }
                const updated = await relinkOne(tx, row, { issuer: issuer.stored, subject: entry.subject });
                if (updated) done.push(updated);
              }
              return done;
            },
          ),
        );
        if (config.oidc) warnings.push(EXTERNAL_OWNER_WARNING);
        return {
          data: { relinked: relinked.map((row) => present(row, config)) },
          text: [`relinked ${relinked.length} of ${entries.length} principals`],
          warnings,
        };
      };
    }
    const id = principalRef(input.positionals[0]);
    const issuer = issuerArg(input.string("issuer"), config);
    const subject = subjectArg(input.string("subject"), issuer.stored);
    return async ({ db }) => {
      const draft: AuditDraft = {
        target: id,
        detail: { principalId: id, toIssuer: issuer.stored, toSubject: subject },
      };
      const warnings = [...issuer.warnings];
      const linksTo = issuer.stored === BUILTIN_ISSUER ? [subject] : [];
      const result = await audited(db, "principal relink", draft, (tx) =>
        changePrincipals(tx, { config, owners }, [id], linksTo, async (rows) => {
          const row = rows.get(id);
          if (!row) throw noSuchPrincipal();
          Object.assign(draft.detail, { fromIssuer: row.issuer, fromSubject: row.subject });
          if (row.issuer === BUILTIN_ISSUER && issuer.stored !== BUILTIN_ISSUER) {
            warnings.push(builtinAwayWarning(row.id));
          }
          return (await relinkOne(tx, row, { issuer: issuer.stored, subject })) ?? row;
        }),
      );
      if (config.oidc) warnings.push(EXTERNAL_OWNER_WARNING);
      return {
        data: { principal: present(result, config) },
        text: [`principal ${result.id} now matches ${issuerLabel(result.issuer, config)} ${result.subject}`],
        warnings,
      };
    };
  },
};

const unlink: Command = {
  name: "principal unlink",
  synopsis: "<principal>",
  summary:
    "Detach a principal from its subject so it matches no token. It keeps its id and history, and is " +
    "never linked again by email; relink it to use it again.",
  args: [1, 1],
  prepare(input, { config, owners }) {
    const id = principalRef(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: id, detail: { principalId: id } };
      const warnings: string[] = [];
      const result = await audited(db, "principal unlink", draft, (tx) =>
        changePrincipals(tx, { config, owners }, [id], [], async (rows) => {
          const row = rows.get(id);
          if (!row) throw noSuchPrincipal();
          Object.assign(draft.detail, { fromIssuer: row.issuer, fromSubject: row.subject });
          refuseDevice(row);
          if (row.issuer === BUILTIN_ISSUER) warnings.push(builtinAwayWarning(row.id));
          if (row.issuer === UNLINKED_ISSUER) return row;
          return (await relinkOne(tx, row, { issuer: UNLINKED_ISSUER, subject: row.id })) ?? row;
        }),
      );
      if (config.oidc) warnings.push(EXTERNAL_OWNER_WARNING);
      return {
        data: { principal: present(result, config) },
        text: [`unlinked principal ${result.id}`],
        warnings,
      };
    };
  },
};

function statusCommand(status: PrincipalStatus): Command {
  const verb = status === "disabled" ? "disable" : "enable";
  return {
    name: `principal ${verb}`,
    synopsis: "<principal>",
    summary:
      status === "disabled"
        ? "The local kill switch: every credential of the principal is refused from its next request, and " +
          "its streams end. A built-in account is signed out too. The user's own status is left alone."
        : "Set a principal active again, signing a disabled built-in account out first. The user's own " +
          "status is left alone (`olliefms user enable`), and so is any account at an identity provider.",
    args: [1, 1],
    prepare(input, { config, owners }) {
      const id = principalRef(input.positionals[0]);
      return async ({ db }) => {
        const draft: AuditDraft = { target: id, detail: { principalId: id } };
        const done = await audited(db, `principal ${verb}`, draft, async (tx) => {
          const change = await setPrincipalStatus(tx, {
            principalId: id,
            status,
            owners: config.oidc === null ? owners : undefined,
            locked: (before) => {
              draft.detail.previousStatus = before.status;
            },
          }).catch(statusRefusal);
          const removed = change.revoked && revocation(change.revoked);
          Object.assign(draft.detail, removed);
          return { row: change.principal, removed };
        });
        return {
          data: { principal: present(done.row, config), ...done.removed },
          text: [`${verb}d principal ${done.row.id}`, ...(done.removed ? revocationLines(done.removed) : [])],
          warnings: config.oidc && status === "disabled" ? [EXTERNAL_OWNER_WARNING] : [],
        };
      };
    },
  };
}

export const principalCommands: readonly Command[] = [
  list,
  show,
  add,
  relink,
  unlink,
  statusCommand("disabled"),
  statusCommand("active"),
];
