import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Bank reconciliation (decisions BK1 to BK4, docs/STATE_MACHINES.md section
// 50). The tests run in order, over one set of books.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Item = {
  item: string;
  memo: string;
  booked: number;
  cleared: number;
  left: number;
  changedBy: number;
};
type Suggested = {
  line: Rec & { amount: number };
  items: Item[];
  because: string | null;
  difference: { accountId: string } | null;
};
type Sheet = {
  bookBalance: number;
  clearedBalance: number;
  difference: number | null;
  openLines: { count: number; amount: number };
  outstanding: Item[];
};

let t: TestApp;
let owner: H;
let dispatcher: H;
let bank: Rec;
let card: Rec;
let shop: Rec;
let accounts: Map<string, string>;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const monthsAgo = (k: number, dayOfMonth: number) =>
  iso(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - k, dayOfMonth)));
const startsOn = monthsAgo(2, 1);
const opening = monthsAgo(2, 0);
const first = (d: number) => monthsAgo(2, d);
const firstEnd = monthsAgo(1, 0);
const second = (d: number) => monthsAgo(1, d);
const secondEnd = monthsAgo(0, 0);
const us = (day: string) => `${day.slice(5, 7)}/${day.slice(8, 10)}/${day.slice(0, 4)}`;

const send = (method: string, path: string, body?: unknown, who: H = owner) =>
  t.app.request(path, {
    method,
    headers: { ...who, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  const body = await r.text();
  expect(r.status, body).toBe(status);
  return JSON.parse(body) as T;
}
async function refused(res: Response | Promise<Response>, status = 409, says?: RegExp) {
  const r = await res;
  const body = await r.text();
  expect(r.status, body).toBe(status);
  if (says) expect((JSON.parse(body) as { detail: string }).detail).toMatch(says);
}

const A = "/v1/accounting";
const B = `${A}/bank-accounts`;
const id = (number: string) => accounts.get(number) as string;
const entry = (on: string, from: string, to: string, amount: number, memo: string) =>
  ok(
    send("POST", `${A}/entries`, {
      entryOn: on,
      memo,
      lines: [
        { accountId: id(to), debit: amount },
        { accountId: id(from), credit: amount },
      ],
    }),
    201,
  );
const sheet = (of: Rec, through: string, balance?: number) =>
  ok<Sheet>(
    send(
      "GET",
      `${B}/${of.id}/worksheet?through=${through}${balance === undefined ? "" : `&statementBalance=${balance}`}`,
    ),
  );
const suggested = async (of: Rec) =>
  (await ok<{ items: Suggested[] }>(send("GET", `${B}/${of.id}/suggestions`))).items;
const load = (of: Rec, csv: string, extra: Record<string, unknown> = {}) =>
  send("POST", `${B}/${of.id}/imports`, { csv, name: "statement.csv", ...extra });
const linesOf = async (of: Rec, query = "") =>
  (
    await ok<{ items: Array<Rec & { amount: number; status: string }> }>(
      send("GET", `${B}/${of.id}/lines${query}`),
    )
  ).items;
const matchOf = (line: Rec | undefined) => line?.match as Rec;
const match = (of: Rec, matches: unknown[]) => send("POST", `${B}/${of.id}/matches`, { matches });
// The books are clearedBalance and what is outstanding, on any day.
const proves = async (of: Rec) => {
  for (const day of [opening, first(10), firstEnd, second(10), secondEnd, today]) {
    const s = await sheet(of, day);
    const left = s.outstanding.reduce((a, i) => a + Math.round(i.left * 100), 0);
    expect(Math.round(s.clearedBalance * 100) + left, day).toBe(Math.round(s.bookBalance * 100));
  }
};

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "bk-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "bk-dispatch", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "bk-owner")).headers;
  dispatcher = (await accessTokenFor(t, "bk-dispatch")).headers;
  await ok(
    send("POST", "/v1/terminals", {
      name: "Home",
      timezone: "America/Chicago",
      isDefault: true,
      payRates: {
        loadedRatePerMile: 0.5,
        deadheadRatePerMile: 0,
        extraStopFee: 0,
        detentionRatePerHour: 0,
        freeDwellMinutes: 1000,
        lateGraceMinutes: 1000,
      },
    }),
    201,
  );
});
afterAll(async () => {
  await t?.stop();
});

describe("bank accounts and their statements", () => {
  it("makes a ledger account a bank account, once", async () => {
    await refused(send("POST", B, { accountId: crypto.randomUUID(), kind: "bank" }), 409);
    await ok(send("POST", `${A}/books`, { startsOn }), 201);
    const chart = await ok<{ items: Array<{ id: string; number: string }> }>(send("GET", `${A}/accounts`));
    accounts = new Map(chart.items.map((a) => [a.number, a.id]));
    await refused(send("GET", B, undefined, dispatcher), 403);
    await refused(send("POST", B, { accountId: id("1100"), kind: "bank" }), 409, /follows other records/);
    await refused(send("POST", B, { accountId: id("5000"), kind: "bank" }), 409, /asset or a liability/);
    await refused(send("POST", B, { accountId: crypto.randomUUID(), kind: "bank" }), 422);
    bank = await ok(send("POST", B, { accountId: id("1000"), kind: "bank", last4: "1234" }), 201);
    expect(bank).toMatchObject({ number: "1000", reconciledThrough: null, archived: false });
    await refused(send("POST", B, { accountId: id("1000"), kind: "bank" }), 409, /already/);
    card = await ok(send("POST", B, { accountId: id("2050"), kind: "card" }), 201);
    await refused(send("PATCH", `${A}/accounts/${id("1000")}`, { archived: true }), 409);
    expect(await ok(send("PATCH", `${B}/${bank.id}`, { institution: "First Bank" }))).toMatchObject({
      institution: "First Bank",
      last4: "1234",
    });
    await refused(send("GET", `${B}/${crypto.randomUUID()}/lines`), 404);
  });

  it("starts from what the bank had already, but a check not cashed", async () => {
    await entry(opening, "3900", "1000", 1000, "Opening balance");
    const check = await entry(opening, "1000", "3900", 75, "Check 1040");
    const before = await sheet(bank, opening);
    expect(before).toMatchObject({ bookBalance: 925, clearedBalance: 0 });
    expect(before.outstanding).toHaveLength(2);
    const cleared = await ok(
      send("POST", `${B}/${bank.id}/clear`, { clearedOn: opening, all: true, except: [`entry:${check.id}`] }),
    );
    expect(cleared).toMatchObject({ lineId: null, items: [{ amount: 1000, memo: "Opening balance" }] });
    expect(await sheet(bank, opening, 1000)).toMatchObject({
      clearedBalance: 1000,
      difference: 0,
      outstanding: [{ left: -75, memo: "Check 1040" }],
    });
    await ok(
      send("POST", `${B}/${bank.id}/reconciliations`, { through: opening, statementBalance: 1000 }),
      201,
    );
    await proves(bank);
  });

  it("loads a file, and nothing of it twice", async () => {
    const csv =
      "Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #\n" +
      `CREDIT,${us(opening)},OLD LINE,5.00,MISC,,\n` +
      `CHECK,${us(first(4))},CHECK 1040,-75.00,CHECK_PAID,,1040\n` +
      `DEBIT,${us(first(6))},JOES TRUCK SHOP PPD,-120.50,ACH,,\n` +
      `DEBIT,${us(first(9))},TOLL,-8.00,DEBIT,,\n` +
      `DEBIT,${us(first(9))},TOLL,-8.00,DEBIT,,\n` +
      `CREDIT,${us(first(12))},REMOTE DEPOSIT,500.00,DEPOSIT,,\n`;
    const preview = await ok<Record<string, unknown>>(
      send("POST", `${B}/${bank.id}/imports/preview`, { csv }),
    );
    expect(preview).toMatchObject({ added: 5, known: 0, reconciled: 1, moneyIn: 505, moneyOut: -211.5 });
    expect(await linesOf(bank)).toHaveLength(0);
    expect(await ok(load(bank, csv), 201)).toMatchObject({ added: 5, known: 0, reconciled: 1 });
    expect(await ok(load(bank, csv), 201)).toMatchObject({ added: 0, known: 5 });
    const more = `${csv}DEBIT,${us(first(28))},MONTHLY FEE,-15.00,FEE,,\n`;
    const third = await ok(load(bank, more), 201);
    expect(third).toMatchObject({ added: 1, known: 5 });
    expect(await linesOf(bank)).toHaveLength(6);
    await ok(send("POST", `${A}/bank-imports/${third.id}/undo`));
    expect(await linesOf(bank)).toHaveLength(5);
    await ok(load(bank, more), 201);

    await refused(load(bank, "Date,Amount\n12/40/2026,5\n"), 400, /Row 2/);
    await refused(load(bank, "\u0000"), 400);
    await refused(send("POST", `${B}/${bank.id}/imports`, { csv, lines: [] }), 400);
    const page1 = await ok<{ items: Rec[]; nextCursor: string }>(
      send("GET", `${B}/${bank.id}/lines?limit=4`),
    );
    const page2 = await ok<{ items: Rec[]; nextCursor: string | null }>(
      send("GET", `${B}/${bank.id}/lines?limit=4&cursor=${page1.nextCursor}`),
    );
    expect(new Set([...page1.items, ...page2.items].map((l) => l.id)).size).toBe(6);
    expect(page2.nextCursor).toBeNull();
  });

  it("suggests what each line is, and a person confirms it", async () => {
    shop = await ok(
      send("POST", `${A}/vendors`, { name: "Joes Truck Shop", defaultAccountId: id("5200") }),
      201,
    );
    const bill = await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "J-1",
        billedOn: first(2),
        lines: [{ amount: 120.5 }],
      }),
      201,
    );
    await ok(
      send("POST", `${A}/bill-payments`, {
        vendorId: shop.id,
        paidOn: first(5),
        method: "ach",
        applications: [{ billId: bill.id }],
      }),
      201,
    );
    await entry(first(11), "4000", "1000", 300, "Check from Acme");
    await entry(first(11), "4000", "1000", 200, "Check from Bolt");
    const got = await suggested(bank);
    expect(got.map((s) => [s.line.amount, s.because, s.items.length])).toEqual([
      [-75, "reference", 1],
      [-120.5, "only", 1],
      [-8, null, 0],
      [-8, null, 0],
      [500, "together", 2],
      [-15, null, 0],
    ]);
    const [check, paid, toll, toll2, deposit, fee] = got as [
      Suggested,
      Suggested,
      Suggested,
      Suggested,
      Suggested,
      Suggested,
    ];
    const as = (s: Suggested) => ({ lineId: s.line.id, items: s.items.map((i) => ({ item: i.item })) });
    // All or none.
    await refused(match(bank, [as(check), { lineId: paid.line.id, items: as(check).items }]), 409, /matched/);
    await refused(
      match(bank, [{ lineId: deposit.line.id, items: as(deposit).items.slice(0, 1) }]),
      409,
      /come to/,
    );
    await refused(match(bank, [{ lineId: toll.line.id, items: [{ item: "entry:nope" }] }]), 422);
    await refused(
      match(bank, [{ lineId: toll.line.id, difference: { accountId: id("1100") } }]),
      409,
      /follows the records/,
    );
    await refused(match(bank, [{ lineId: toll.line.id, difference: { accountId: id("1000") } }]), 422);
    expect((await linesOf(bank, "?status=matched")).length).toBe(0);
    const done = await ok<{ items: Array<Rec & { status: string; match: Rec }> }>(
      match(bank, [
        as(check),
        as(paid),
        as(deposit),
        { lineId: toll.line.id, difference: { accountId: id("5100"), memo: "Turnpike" } },
      ]),
    );
    expect(done.items.map((l) => l.status)).toEqual(["matched", "matched", "matched", "matched"]);
    expect(done.items[3]?.match.entryId).not.toBeNull();
    // A toll went to tolls, so the next one is offered the same.
    expect((await suggested(bank)).map((s) => [s.because, s.difference?.accountId ?? null])).toEqual([
      ["history", id("5100")],
      [null, null],
    ]);
    // Taking it back reverses its entry too.
    const undone = done.items[3]?.match as Rec;
    await ok(send("POST", `${A}/bank-matches/${undone.id}/undo`));
    await refused(send("POST", `${A}/bank-matches/${undone.id}/undo`), 404);
    expect((await sheet(bank, today)).outstanding).toHaveLength(0);
    await ok(
      match(bank, [
        { lineId: toll.line.id, difference: { accountId: id("5100") } },
        { lineId: fee.line.id, difference: { accountId: id("6000") } },
      ]),
    );
    await refused(
      send("POST", `${B}/${bank.id}/reconciliations`, { through: firstEnd, statementBalance: 1273.5 }),
      409,
      /1 lines/,
    );
    const twice = await ok(send("PATCH", `${A}/bank-lines/${toll2.line.id}`, { ignoreReason: "Sent twice" }));
    expect(twice).toMatchObject({ status: "ignored", ignored: { reason: "Sent twice" } });
    await refused(
      match(bank, [{ lineId: toll2.line.id, difference: { accountId: id("5100") } }]),
      409,
      /ignored/,
    );
    await proves(bank);
  });

  let proof: Rec;
  it("reconciles only at no difference, and keeps what it proved", async () => {
    // 1000 - 75 - 120.50 - 8 + 500 - 15
    await entry(first(30 > Number(firstEnd.slice(8)) ? 28 : 30), "1000", "5900", 40, "Check 1041");
    const R = `${B}/${bank.id}/reconciliations`;
    await refused(
      send("POST", R, { through: firstEnd, statementBalance: 1281 }),
      409,
      /difference of \$-0\.50/,
    );
    await refused(send("POST", R, { through: monthsAgo(-1, 1), statementBalance: 1281.5 }), 409, /not come/);
    proof = await ok(send("POST", R, { through: firstEnd, statementBalance: 1281.5 }), 201);
    expect(proof).toMatchObject({ statementBalance: 1281.5, bookBalance: 1241.5, reopened: null });
    expect(await ok(send("GET", `${A}/bank-reconciliations/${proof.id}`))).toMatchObject({
      outstanding: [{ memo: "Check 1041", amount: -40 }],
      changed: [],
    });
    expect(await ok(send("GET", `${B}/${bank.id}`))).toMatchObject({ reconciledThrough: firstEnd });
    await refused(
      send("POST", R, { through: firstEnd, statementBalance: 1281.5 }),
      409,
      /reconciled through/,
    );
    const [line] = await linesOf(bank, "?status=matched");
    await refused(
      send("POST", `${A}/bank-matches/${matchOf(line).id}/undo`),
      409,
      /part of a reconciliation/,
    );
    const [ignored] = await linesOf(bank, "?status=ignored");
    await refused(send("PATCH", `${A}/bank-lines/${ignored?.id}`, { ignoreReason: null }), 409);
    await refused(send("POST", `${B}/${bank.id}/clear`, { clearedOn: firstEnd, all: true }), 409);
    const list = await ok<{ items: Rec[] }>(
      send("GET", `${A}/bank-imports/`.replace("bank-imports/", "close")),
    );
    expect((list as unknown as { notReconciled: Rec[] }).notReconciled.map((x) => x.bankAccountId)).toEqual([
      card.id,
    ]);
    await proves(bank);
  });

  it("stands when a record it proved is changed, and shows what changed", async () => {
    const [bp] = (await ok<{ items: Rec[] }>(send("GET", `${A}/bill-payments`))).items;
    // The bank took another amount than the one recorded: void it, record it right.
    await ok(send("POST", `${A}/bill-payments/${bp?.id}/void`, { reason: "Wrong" }));
    const s = await sheet(bank, today);
    expect(s.clearedBalance).toBe(1281.5);
    expect(s.outstanding.map((i) => i.left).sort((a, b) => a - b)).toEqual([-40, 120.5]);
    // A move of the rule takes the payment itself to another account.
    const other = await ok(
      send("POST", `${A}/accounts`, { number: "1001", name: "Second account", type: "asset" }),
      201,
    );
    await ok(send("PUT", `${A}/rules/bank`, { accountId: other.id, from: startsOn }));
    const detail = await ok<Rec & { changed: Item[] }>(send("GET", `${A}/bank-reconciliations/${proof.id}`));
    expect(detail.changed).toMatchObject([{ cleared: -120.5, booked: 0, changedBy: 120.5, left: 120.5 }]);
    expect((await sheet(bank, today)).clearedBalance).toBe(1281.5);
    await proves(bank);
    await ok(send("PUT", `${A}/rules/bank`, { accountId: id("1000"), from: startsOn }));
    expect(
      (await ok<Rec & { changed: Item[] }>(send("GET", `${A}/bank-reconciliations/${proof.id}`))).changed,
    ).toEqual([]);
    await proves(bank);
  });

  it("matches part of an item, and posts what a closed month can't take after it", async () => {
    await ok(send("POST", `${A}/close`, {}), 201);
    const big = await entry(second(2), "4000", "1000", 900, "Acme, paid in two");
    await ok(
      send("POST", `${B}/${bank.id}/imports`, {
        lines: [
          { postedOn: second(3), amount: 400, description: "WIRE A", id: "w1" },
          { postedOn: second(4), amount: 500, description: "WIRE B", id: "w2" },
        ],
      }),
      201,
    );
    const [a, b] = await linesOf(bank, "?status=open");
    const item = `entry:${big.id}`;
    await refused(match(bank, [{ lineId: a?.id, items: [{ item, amount: 901 }] }]), 409, /900\.00 left/);
    await refused(match(bank, [{ lineId: a?.id, items: [{ item, amount: -400 }] }]), 409);
    await ok(
      match(bank, [
        { lineId: a?.id, items: [{ item, amount: 400 }] },
        { lineId: b?.id, items: [{ item }] },
      ]),
    );
    expect((await sheet(bank, second(3))).outstanding.find((i) => i.item === item)).toMatchObject({
      booked: 900,
      cleared: 400,
      left: 500,
      changedBy: 0,
    });
    // Reopened, a line of the closed month is matched to a new entry after it.
    await ok(send("POST", `${A}/bank-reconciliations/${proof.id}/reopen`, { reason: "A fee was missed" }));
    await refused(send("POST", `${A}/bank-reconciliations/${proof.id}/reopen`, { reason: "Again" }), 409);
    const [ignored] = await linesOf(bank, "?status=ignored");
    await ok(send("PATCH", `${A}/bank-lines/${ignored?.id}`, { ignoreReason: null }));
    const [late] = (
      await ok<{ items: Array<Rec & { match: Rec }> }>(
        match(bank, [{ lineId: ignored?.id, difference: { accountId: id("5100") } }]),
      )
    ).items;
    expect(await ok(send("GET", `${A}/entries/${late?.match.entryId}`))).toMatchObject({
      entryOn: second(1),
    });
    // The bank had it in the first month, the books in the second.
    const s = await sheet(bank, firstEnd, 1273.5);
    expect(s).toMatchObject({ difference: 0, clearedBalance: 1273.5 });
    expect(s.outstanding.map((i) => i.left)).toContain(8);
    await ok(
      send("POST", `${B}/${bank.id}/reconciliations`, { through: firstEnd, statementBalance: 1273.5 }),
      201,
    );
    const all = await ok<{ items: Rec[] }>(send("GET", `${B}/${bank.id}/reconciliations`));
    expect(all.items.map((r) => r.reopened !== null)).toEqual([false, true, false]);
    await proves(bank);
  });

  it("matches a card's file to the expenses on it, charges shown above zero", async () => {
    const buy = async (amount: number, on: string, vendor: string) => {
      const e = await ok(
        send("POST", "/v1/expenses", {
          category: "repair",
          amount,
          incurredOn: on,
          paidBy: "company",
          vendor,
        }),
        201,
      );
      if (e.status === "submitted")
        await ok(send("POST", `/v1/expenses/${e.id}/review`, { decision: "approve" }));
      return e;
    };
    const pilot = await buy(410.2, second(5), "Pilot 55");
    await buy(300, second(6), "Loves 12");
    const csv = `When;What;Amount\n${second(6)};PILOT 55 DALLAS;410,20\n`;
    await refused(load(card, csv.replace("410,20", "410.20")), 400, /which columns/);
    const format = { columns: { date: "When", amount: "Amount", description: "What" }, flip: true };
    await ok(load(card, csv.replace("410,20", "410.20"), { format }), 201);
    // The next file is read the same way.
    await ok(load(card, `When;What;Amount\n${second(8)};LOVES 12;312.00\n`), 201);
    const [one, two] = (await suggested(card)) as [Suggested, Suggested];
    expect(one).toMatchObject({ because: "only", line: { amount: -410.2 } });
    expect(two).toMatchObject({ because: null, line: { amount: -312 } });
    await ok(match(card, [{ lineId: one.line.id, items: [{ item: one.items[0]?.item }] }]));
    // Its amount was typed wrong: the match stands, and the rest is left over.
    await ok(send("PATCH", `/v1/expenses/${pilot.id}`, { amount: 401.2 }));
    const now = await ok<Rec>(send("GET", `/v1/expenses/${pilot.id}`));
    if (now.status === "submitted") {
      await ok(send("POST", `/v1/expenses/${pilot.id}/review`, { decision: "approve" }));
    }
    const s = await sheet(card, today);
    expect(s.outstanding.find((i) => i.item === one.items[0]?.item)).toMatchObject({
      booked: -401.2,
      cleared: -410.2,
      left: 9,
      changedBy: 9,
    });
    // Part of it settled: what is left still shows as changed.
    const item = one.items[0]?.item;
    await ok(send("POST", `${B}/${card.id}/clear`, { clearedOn: second(9), items: [{ item, amount: 4 }] }));
    expect((await sheet(card, today)).outstanding.find((i) => i.item === item)).toMatchObject({
      left: 5,
      changedBy: 9,
    });
    await proves(card);
  });

  it("ticks off nothing twice, and keeps a transfer matched on both sides", async () => {
    const savings = await ok(
      send("POST", `${A}/accounts`, { number: "1010", name: "Savings", type: "asset" }),
      201,
    );
    accounts.set("1010", savings.id);
    const other = await ok(send("POST", B, { accountId: savings.id, kind: "bank" }), 201);
    const add = async (of: Rec, on: string, amount: number, what: string) => {
      await ok(
        send("POST", `${B}/${of.id}/imports`, { lines: [{ postedOn: on, amount, description: what }] }),
        201,
      );
      return (await linesOf(of, `?status=open&q=${encodeURIComponent(what)}`))[0] as Rec;
    };
    const late = await entry(second(10), "4000", "1010", 60, "Deposit in transit");
    const got = await add(other, second(20), 60, "DEPOSIT");
    await ok(match(other, [{ lineId: got.id, items: [{ item: `entry:${late.id}` }] }]));
    await refused(
      send("POST", `${B}/${other.id}/clear`, { clearedOn: second(15), all: true }),
      409,
      /Nothing/,
    );
    expect(await sheet(other, today)).toMatchObject({ clearedBalance: 60, outstanding: [] });

    const away = await add(bank, second(21), -200, "TO SAVINGS");
    const [sent] = (
      await ok<{ items: Rec[] }>(match(bank, [{ lineId: away.id, difference: { accountId: savings.id } }]))
    ).items;
    const came = await add(other, second(21), 200, "FROM CHECKING");
    const [there] = (
      await ok<{ items: Rec[] }>(
        match(other, [{ lineId: came.id, items: [{ item: `entry:${matchOf(sent).entryId}` }] }]),
      )
    ).items;
    const undo = (of: Rec | undefined) => send("POST", `${A}/bank-matches/${matchOf(of).id}/undo`);
    await refused(undo(sent), 409, /matched elsewhere/);
    await ok(undo(there));
    await ok(undo(sent));
    await proves(other);
    await proves(bank);
    await ok(send("PATCH", `${B}/${other.id}`, { archived: true }));
  });

  it("answers a replayed import as it did, and refuses broken text", async () => {
    const once = (key: string, body: unknown) =>
      t.app.request(`${B}/${card.id}/imports`, {
        method: "POST",
        headers: { ...owner, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    const csv = `W,A\n${second(9)},5\n`;
    await ok(load(card, csv, { format: { columns: { date: "W", amount: "A" } } }), 201);
    const key = crypto.randomUUID();
    const said = await ok(once(key, { csv }), 201);
    const format = { columns: { date: "D", amount: "N" } };
    await ok(load(card, `D,N\n${second(9)},6\n`, { format }), 201);
    expect(await ok(once(key, { csv }), 201)).toEqual(said);
    const [line] = await linesOf(card, "?status=open");
    await refused(send("PATCH", `${A}/bank-lines/${line?.id}`, { ignoreReason: "x\ud800" }), 400);
    await refused(send("GET", `${B}/${card.id}/worksheet?statementBalance=`), 400);
  });

  it("keeps to the tenant's own rows and the whole of an amount in the database", async () => {
    await expect(t.db.execute(sql`update bank_line set amount = 0`)).rejects.toThrow();
    await ok(send("PATCH", `${B}/${card.id}`, { archived: true }));
    await refused(
      send("POST", `${B}/${card.id}/imports`, {
        lines: [{ postedOn: second(9), amount: 5, description: "x" }],
      }),
      409,
      /archived/,
    );
    expect((await ok<{ items: Rec[] }>(send("GET", B))).items).toHaveLength(1);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, `${B}/${bank.id}/imports`);
  await expectPages(t.app, owner, `${B}/${bank.id}/lines`);
  await expectPages(t.app, owner, `${B}/${bank.id}/matches`);
});
