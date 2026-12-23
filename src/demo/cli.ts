import { type AuditDraft, audited } from "../cli/audit.js";
import { notFound, refused, usage } from "../cli/errors.js";
import type { Command } from "../cli/runner.js";
import { pairingLink } from "../core/auth/pairing.js";
import type { Tx } from "../db/client.js";
import {
  createDemoCode,
  currentDemoCode,
  DEMO_CODE_DAYS,
  demoTrucks,
  isDemoCompany,
  revokeDemoCode,
} from "./codes.js";

// A demo company's code (docs/operations/demo-company.md), in the company
// --tenant names. There is no API for it.

async function assertDemo(tx: Pick<Tx, "select">) {
  if (!(await isDemoCompany(tx))) {
    throw refused(
      "not-a-demo",
      "the tenant is not a demo. Name one with --tenant; make one with tenant create <slug> --demo",
    );
  }
}

const create: Command = {
  name: "demo code create",
  synopsis: `[--days N]`,
  summary:
    "Make a demo company's pairing code, printed once: it pairs any number of tablets to the demo's trucks, " +
    `the newest five at a time, for N days (${DEMO_CODE_DAYS} when left out, and at most). It replaces the code ` +
    "there was, whose tablets stop working. The first one also makes the company's made-up records.",
  options: { days: { type: "string" } },
  prepare(input, { config }) {
    const given = input.string("days") ?? String(DEMO_CODE_DAYS);
    const days = /^\d{1,3}$/.test(given) ? Number(given) : 0;
    if (days < 1 || days > DEMO_CODE_DAYS) throw usage(`--days must be 1 to ${DEMO_CODE_DAYS}`);
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: {} };
      const made = await audited(db, "demo code create", draft, async (tx) => {
        await assertDemo(tx);
        const out = await createDemoCode(tx, days);
        draft.target = out.row.id;
        Object.assign(draft.detail, {
          codeId: out.row.id,
          expiresAt: out.row.expiresAt.toISOString(),
          replaced: out.replaced !== undefined,
          tabletsRevoked: out.replaced?.tabletsRevoked ?? 0,
        });
        return out;
      });
      const server = config.publicBaseUrl;
      const expiresAt = made.row.expiresAt.toISOString();
      return {
        data: { code: made.code, server, link: pairingLink(server, made.code), expiresAt },
        text: [
          `server: ${server}`,
          `code: ${made.code}`,
          `works until ${expiresAt}, or demo code revoke`,
          "the code is shown once; only its hash is stored",
        ],
      };
    };
  },
};

const show: Command = {
  name: "demo code show",
  synopsis: "",
  summary:
    "Say whether a demo company has a code, until when it works and how often it was used. Never the code.",
  prepare() {
    return async ({ db }) => {
      await assertDemo(db);
      const code = await currentDemoCode(db);
      const trucks = (await demoTrucks(db)).map((t) => ({ unitNumber: t.unitNumber, pairedAt: t.pairedAt }));
      const { expiresAt, uses, lastUsedAt } = code ?? { expiresAt: null, uses: 0, lastUsedAt: null };
      const status = !expiresAt ? "none" : expiresAt <= new Date() ? "expired" : "working";
      return {
        data: { status, expiresAt, uses, lastUsedAt, trucks },
        text: expiresAt
          ? [
              `code: ${status}, until ${expiresAt.toISOString()}`,
              `used ${uses} times${lastUsedAt ? `, last at ${lastUsedAt.toISOString()}` : ""}`,
            ]
          : ["no code: make one with demo code create"],
      };
    };
  },
};

const revoke: Command = {
  name: "demo code revoke",
  synopsis: "",
  summary: "Stop a demo company's code at once, and every tablet it paired. The made-up records stay.",
  prepare() {
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: {} };
      const done = await audited(db, "demo code revoke", draft, async (tx) => {
        await assertDemo(tx);
        const out = await revokeDemoCode(tx);
        if (!out) throw notFound("no-demo-code", "the demo has no code");
        draft.target = out.code.id;
        Object.assign(draft.detail, { codeId: out.code.id, tabletsRevoked: out.tabletsRevoked });
        return out;
      });
      return {
        data: { revoked: true, tabletsRevoked: done.tabletsRevoked },
        text: ["the demo code no longer works", `tablets stopped: ${done.tabletsRevoked}`],
      };
    };
  },
};

export const demoCommands: readonly Command[] = [create, show, revoke];
