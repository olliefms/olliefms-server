import { createHash } from "node:crypto";
import { openBooks } from "../accounting/store.js";
import { createTrailer, createTruck, setRoster, setTrailers } from "../assets/store.js";
import { createComplianceRecord } from "../compliance/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { createCustomer } from "../customers/store.js";
import type { Db, Tx } from "../db/client.js";
import { getTenantSetting, setTenantSetting } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { createDocument, type NewPage } from "../documents/store.js";
import { createDriver, updateDriver } from "../drivers/store.js";
import { setBrandText } from "../email/brand.js";
import { createExpense, reviewExpense } from "../expenses/store.js";
import { createFacility } from "../facilities/store.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { recordHours } from "../hos/store.js";
import { sendInvoice } from "../invoices/delivery.js";
import { addDays, issueInvoice } from "../invoices/store.js";
import { createLoad } from "../loads/store.js";
import { reportDefect } from "../maintenance/defects.js";
import { addProgramUnits, createProgram } from "../maintenance/programs.js";
import { createMaintenance } from "../maintenance/store.js";
import { createPayment } from "../receivables/store.js";
import { createSettlement, setTenantPaySchedule } from "../settlements/store.js";
import { storeTunable } from "../tenancy/settings.js";
import { createTerminal } from "../terminals/store.js";
import { completeTrip, createTrip, dispatchTrip, updateTripStop } from "../trips/store.js";
import { demoActor } from "./data.js";
import { driveFleet } from "./drive.js";
import { samplePdf } from "./paper.js";

// The made-up company a visitor's demo starts as: a dozen trucks out of Dallas
// at work, and six weeks of freight behind them, billed and paid. Written
// through the same functions as anyone's. Nobody and nothing here is real: the
// streets don't exist, the names are invented, the email addresses are at
// example.com and 555-01xx numbers are kept for fiction.

export const SAMPLE_COMPANY = "Tumbleweed Sample Freight";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ZONE = "America/Chicago";
export const YARD = { lat: 32.78, lng: -96.85 };

type Lane = readonly [name: string, city: string, state: string, zip: string, lat: number, lng: number];
const PLACES = {
  dallas: ["Northgate Foods Dallas (sample)", "Dallas", "TX", "75238", 32.86, -96.7],
  fortWorth: ["Alliance Crossdock (sample)", "Fort Worth", "TX", "76177", 32.97, -97.31],
  houston: ["Bayou Cold Storage (sample)", "Houston", "TX", "77029", 29.77, -95.27],
  sanAntonio: ["Mission Building Supply (sample)", "San Antonio", "TX", "78219", 29.44, -98.38],
  amarillo: ["Panhandle Supply (sample)", "Amarillo", "TX", "79118", 35.17, -101.76],
  oklahoma: ["Redbud Paper (sample)", "Oklahoma City", "OK", "73128", 35.45, -97.63],
  tulsa: ["Green Country Tools (sample)", "Tulsa", "OK", "74116", 36.17, -95.82],
  wichita: ["Halvorsen Grain (sample)", "Wichita", "KS", "67219", 37.76, -97.33],
  kansasCity: ["River Market Foods (sample)", "Kansas City", "MO", "64120", 39.13, -94.5],
  littleRock: ["Ozark Home Goods (sample)", "Little Rock", "AR", "72206", 34.69, -92.24],
  memphis: ["Northgate Foods Memphis (sample)", "Memphis", "TN", "38118", 35.05, -89.94],
  shreveport: ["Red River Bottling (sample)", "Shreveport", "LA", "71109", 32.46, -93.83],
} as const satisfies Record<string, Lane>;
type PlaceKey = keyof typeof PLACES;
export const PLACE_KEYS = Object.keys(PLACES) as PlaceKey[];

const CUSTOMERS = [
  { name: "Northgate Foods (sample)", freight: "Frozen vegetables", terms: 30, mail: "northgate" },
  { name: "Halvorsen Grain (sample)", freight: "Bagged flour", terms: 30, mail: "halvorsen" },
  { name: "Redbud Paper (sample)", freight: "Paper rolls", terms: 21, mail: "redbud" },
  { name: "Ozark Home Goods (sample)", freight: "Furniture", terms: 45, mail: "ozark" },
] as const;

// The first is the driver a visitor signs in as. The rest are driven for them.
const CREWS = [
  ["Marcus Bell", "101"],
  ["Priya Nair", "107"],
  ["Luis Moreno", "112"],
  ["Dana Whitlock", "114"],
  ["Grace Kim", "118"],
  ["Theo Lindqvist", "121"],
  ["Aisha Coleman", "125"],
  ["Sam Okafor", "130"],
  ["Rosa Delgado", "133"],
  ["Ben Hartley", "138"],
  ["Nina Petrov", "142"],
  ["Cole Ramsey", "147"],
] as const;

// Which records the server drives on (drive.ts). The visitor may do what they
// like with them, so it is only where to look, never relied on.
export type Fleet = {
  crews: Array<{ truckId: string; driverId: string; trailerId: string }>;
  places: Record<string, string>;
  customers: string[];
};
const FLEET_KEY = "demo.fleet";
export const fleetOf = (db: Pick<Db, "select">) => getTenantSetting<Fleet>(db, FLEET_KEY);

export type LaneChoice = { from: string; to: string; customer: number; miles: number };

const RAD = Math.PI / 180;
const EARTH_MILES = 3958.8;
// About how far it is by road, for the price and the appointments.
function roadMiles(a: Lane, b: Lane): number {
  const x = (b[5] - a[5]) * RAD * Math.cos(((a[4] + b[4]) / 2) * RAD);
  return Math.round(Math.hypot(x, (b[4] - a[4]) * RAD) * EARTH_MILES * 1.18);
}
export const placeAt = (key: string) => {
  const [, , , , lat, lng] = PLACES[key as PlaceKey];
  return { lat, lng };
};
export const milesBetween = (from: string, to: string) =>
  roadMiles(PLACES[from as PlaceKey], PLACES[to as PlaceKey]);

export async function sampleLoad(
  tx: Tx,
  actor: SignedIn,
  fleet: Fleet,
  lane: LaneChoice,
  // When it is picked up and delivered.
  pickup: Date,
  delivery: Date,
  now: Date,
) {
  const linehaul = Math.round(250 + lane.miles * 2.65);
  return createLoad(
    tx,
    actor,
    {
      customerId: fleet.customers[lane.customer] as string,
      customerRef: `PO-${10_000 + Math.floor(Math.random() * 89_999)}`,
      commodity: CUSTOMERS[lane.customer]?.freight ?? "Sample freight",
      weightLbs: 28_000 + Math.floor(Math.random() * 14) * 1000,
      miles: lane.miles,
      rateItems: [
        { type: "linehaul", amount: linehaul },
        { type: "fuel_surcharge", amount: Math.round(linehaul * 0.14) },
      ],
      stops: [
        {
          type: "pickup",
          facilityId: fleet.places[lane.from] as string,
          appointmentKind: "appointment",
          appointmentStart: pickup.toISOString(),
        },
        {
          type: "delivery",
          facilityId: fleet.places[lane.to] as string,
          appointmentKind: "appointment",
          appointmentStart: delivery.toISOString(),
        },
      ],
    },
    now,
  );
}

// Freight already hauled: crew, customer, from, to, days ago, and how it was paid.
const HISTORY: Array<[number, number, PlaceKey, PlaceKey, number, "paid" | "part" | "open" | "unbilled"]> = [
  [1, 0, "dallas", "memphis", 41, "paid"],
  [2, 1, "wichita", "kansasCity", 39, "paid"],
  [3, 2, "oklahoma", "fortWorth", 37, "open"],
  [4, 3, "littleRock", "dallas", 35, "paid"],
  [5, 0, "memphis", "dallas", 33, "part"],
  [6, 1, "wichita", "amarillo", 28, "paid"],
  [7, 2, "oklahoma", "littleRock", 26, "open"],
  [0, 0, "dallas", "houston", 20, "paid"],
  [8, 3, "littleRock", "memphis", 17, "open"],
  [9, 1, "wichita", "dallas", 13, "open"],
  [10, 0, "memphis", "littleRock", 10, "open"],
  [11, 2, "oklahoma", "sanAntonio", 9, "open"],
  [0, 0, "houston", "dallas", 6, "open"],
  [1, 1, "wichita", "kansasCity", 5, "open"],
  [2, 2, "tulsa", "fortWorth", 4, "unbilled"],
  [4, 3, "littleRock", "shreveport", 3, "unbilled"],
];

type Accounts = { make(tx: Tx): Promise<{ driverPrincipalId: string }> };
const mayAttach = async () => true;

// Fills a company that was just made. In its tenant.
export async function seedFleet(db: Db, store: BlobStore, accounts: Accounts, now: Date): Promise<void> {
  const paper = await samplePdf(now);
  const page: NewPage = {
    sha256: createHash("sha256").update(paper).digest("hex"),
    size: paper.byteLength,
    mediaType: "application/pdf",
    filename: "sample.pdf",
  };
  await store.put(page.sha256, paper);
  await db.transaction(async (tx) => {
    const { driverPrincipalId } = await accounts.make(tx);
    const actor = await demoActor(tx);
    const fleet = await company(tx, actor, driverPrincipalId, now);
    await setTenantSetting(tx, FLEET_KEY, fleet);
    await history(tx, actor, fleet, page, now);
    await office(tx, actor, fleet, page, now);
  });
  // Everybody's work today, brought up to this moment.
  await driveFleet(db, now, true);
}

const dayOf = (now: Date, days: number) => new Date(now.getTime() + days * DAY).toISOString().slice(0, 10);

async function company(tx: Tx, actor: SignedIn, driverPrincipalId: string, now: Date): Promise<Fleet> {
  const day = (n: number) => dayOf(now, n);
  await setBrandText(tx, { displayName: SAMPLE_COMPANY, replyTo: "office@example.com" });
  const yard = await createTerminal(tx, actor, {
    name: "Dallas yard",
    timezone: ZONE,
    isDefault: true,
    payRates: {
      payMethod: "per_mile",
      loadedRatePerMile: 0.62,
      deadheadRatePerMile: 0.5,
      extraStopFee: 40,
      detentionRatePerHour: 20,
      freeDwellMinutes: 120,
      lateGraceMinutes: 15,
      tonuPay: 100,
    },
  });
  // Its miles come from the built-in map, which only then fills them in.
  await storeTunable(tx, "MILES_FILL", "all");
  await setTenantPaySchedule(tx, actor, { frequency: "weekly", anchor: day(-7), payDayOffsetDays: 4 });
  const fleet: Fleet = { crews: [], places: {}, customers: [] };
  for (const [i, key] of PLACE_KEYS.entries()) {
    const [name, city, state, postalCode, lat, lng] = PLACES[key];
    const made = await createFacility(tx, actor, {
      name,
      address: { line1: `${100 + i * 10} Example Way`, line2: null, city, state, postalCode, country: "US" },
      lat,
      lng,
      timezone: ZONE,
      driverInstructions: "Check in at the guard shack with your pickup number.",
      contacts: [
        { name: "Dock office", role: "Receiving", phone: `+1 214 555 01${10 + i}`, forDrivers: true },
      ],
    });
    fleet.places[key] = made.id;
  }
  for (const [i, c] of CUSTOMERS.entries()) {
    const made = await createCustomer(tx, actor, {
      name: c.name,
      paymentTermsDays: c.terms,
      creditLimit: 60_000,
      phone: `+1 214 555 013${i}`,
      invoiceEmails: [`${c.mail}-ap@example.com`],
      billingAddress: {
        line1: `${i + 1}00 Sample Street`,
        line2: null,
        city: "Dallas",
        state: "TX",
        postalCode: "75201",
        country: "US",
      },
    });
    fleet.customers.push(made.id);
  }
  for (const [i, [name, unit]] of CREWS.entries()) {
    const driver = await createDriver(tx, actor, {
      name,
      terminalId: yard.id,
      phone: `+1 214 555 01${40 + i}`,
      email: `${name.split(" ")[0]?.toLowerCase()}@example.com`,
      licenseNumber: `SAMPLE-${unit}`,
      licenseState: "TX",
      cdlClass: "A",
      hiredOn: day(-400 - i * 60),
      // Two that are about to run out, for the office to see.
      licenseExpiresOn: day(i === 4 ? 25 : 500 + i * 30),
      medicalCardExpiresOn: day(i === 2 ? 12 : 200 + i * 20),
    });
    if (i === 0) await updateDriver(tx, actor, driver.id, { principalId: driverPrincipalId });
    const truck = await createTruck(tx, actor, {
      unitNumber: unit,
      terminalId: yard.id,
      year: 2020 + (i % 5),
      make: ["Freightliner", "Kenworth", "Peterbilt", "Volvo"][i % 4],
      sleeperBerth: true,
      axles: 3,
      registeredWeightLbs: 80_000,
      plate: `SMPL${unit}`,
      plateState: "TX",
      inspectionDueOn: day(i === 3 ? 6 : 90 + i * 20),
      registrationExpiresOn: day(i === 1 ? 9 : 150 + i * 15),
    });
    const trailer = await createTrailer(tx, actor, {
      unitNumber: `53${unit}`,
      type: i % 2 ? "dry_van" : "reefer",
      lengthFeet: 53,
      terminalId: yard.id,
      inspectionDueOn: day(120 + i * 15),
      registrationExpiresOn: day(200 + i * 10),
    });
    await setRoster(tx, actor, truck.id, [driver.id]);
    await setTrailers(tx, actor, truck.id, [trailer.id]);
    // The others' are said as they are sent out (drive.ts).
    if (i === 0) await recordHours(tx, actor, driver.id, hoursLeft(0), now);
    fleet.crews.push({ truckId: truck.id, driverId: driver.id, trailerId: trailer.id });
  }
  return fleet;
}

// A driver's hours after so many minutes at the wheel.
export function hoursLeft(driven: number) {
  const drive = Math.max(30, 660 - (driven % 600));
  return {
    status: "driving" as const,
    driveMinutes: drive,
    windowMinutes: Math.min(840, drive + 150),
    cycleMinutes: 1500 + drive,
    breakMinutes: Math.max(30, drive - 180),
    recapMinutes: [],
    split: null,
  };
}

async function history(tx: Tx, actor: SignedIn, fleet: Fleet, page: NewPage, now: Date) {
  for (const [who, customer, from, to, ago, paid] of HISTORY) {
    const crew = fleet.crews[who] as Fleet["crews"][number];
    const miles = milesBetween(from, to);
    const start = new Date(Math.floor((now.getTime() - ago * DAY) / HOUR) * HOUR);
    const at = (hours: number) => new Date(start.getTime() + hours * HOUR);
    const drive = miles / 50;
    const load = await sampleLoad(
      tx,
      actor,
      fleet,
      { from, to, customer, miles },
      start,
      at(drive + 3),
      at(-24),
    );
    const trip = await createTrip(
      tx,
      actor,
      {
        truckId: crew.truckId,
        driverId: crew.driverId,
        trailerIds: [crew.trailerId],
        loadedMiles: miles,
        deadheadMiles: 20 + who * 6,
        stops: load.stops.map((s) => ({ loadStopId: s.id })),
      },
      at(-20),
    );
    await dispatchTrip(tx, actor, trip.id, at(-2));
    const [pickup, delivery] = trip.stops;
    for (const [stop, arrival, departure] of [
      [pickup, -0.2, 1.4],
      [delivery, drive + 2.6, drive + 4],
    ] as const) {
      if (!stop) throw new Error("a sample trip has no stops");
      const times = {
        actualArrival: at(arrival).toISOString(),
        actualDeparture: at(departure).toISOString(),
      };
      await updateTripStop(tx, actor, trip.id, stop.id, times, now);
    }
    await completeTrip(tx, actor, trip.id, at(drive + 5));
    await createDocument(
      tx,
      actor,
      { type: "pod", links: [{ kind: "load", id: load.id }] },
      [page],
      mayAttach,
      at(drive + 5),
    );
    if (paid === "unbilled") continue;
    const billedOn = dayOf(now, -ago + 1);
    const invoice = await issueInvoice(tx, actor, { loadId: load.id, invoicedOn: billedOn }, now);
    if (!invoice) throw new Error("a sample load was not billed");
    await sendInvoice(
      tx,
      actor,
      invoice.id,
      { method: "mail", sentOn: billedOn },
      { emailOn: false, messageIdDomain: "example.com", today: dayOf(now, 0) },
    );
    if (paid === "open") continue;
    const amount = paid === "paid" ? Number(invoice.total) : 900;
    await createPayment(tx, actor, {
      customerId: fleet.customers[customer] as string,
      method: "ach",
      reference: `ACH-${2000 + ago}`,
      receivedOn: addDays(billedOn, Math.min(18, ago - 2)),
      amount,
      applications: [{ invoiceId: invoice.id, amount }],
    });
  }
}

async function office(tx: Tx, actor: SignedIn, fleet: Fleet, page: NewPage, now: Date) {
  const day = (n: number) => dayOf(now, n);
  const crew = (n: number) => fleet.crews[n] as Fleet["crews"][number];
  const w = { actor, mayAttach };

  const spent = [
    { who: 1, category: "fuel", amount: 268.4, paidBy: "company", ago: 41, gallons: 71, state: "AR" },
    { who: 5, category: "fuel", amount: 261.5, paidBy: "company", ago: 33, gallons: 69, state: "TN" },
    { who: 0, category: "fuel", amount: 276.7, paidBy: "company", ago: 20, gallons: 73, state: "TX" },
    { who: 9, category: "fuel", amount: 219.8, paidBy: "company", ago: 13, gallons: 58, state: "OK" },
    { who: 7, category: "toll", amount: 18.75, paidBy: DRIVER_KIND, ago: 9 },
    { who: 0, category: "lumper", amount: 165, paidBy: DRIVER_KIND, ago: 2, waiting: true },
    { who: 3, category: "repair", amount: 286.4, paidBy: DRIVER_KIND, ago: 2, waiting: true },
    { who: 2, category: "scale", amount: 14.5, paidBy: DRIVER_KIND, ago: 1, waiting: true },
  ] as const;
  for (const e of spent) {
    const receipt = await createDocument(tx, actor, { type: "receipt" }, [page], mayAttach, now);
    const made = await createExpense(
      tx,
      { ...w, ownDriverId: null },
      {
        category: e.category,
        amount: e.amount,
        paidBy: e.paidBy,
        incurredOn: day(-e.ago),
        vendor: e.category === "fuel" ? "State Line Fuel (sample)" : "Sample Services",
        driverId: crew(e.who).driverId,
        truckId: crew(e.who).truckId,
        documentIds: [receipt.id],
        ...("gallons" in e
          ? { quantity: e.gallons, unit: "gal", fuelType: "diesel", jurisdiction: e.state }
          : {}),
      },
      now,
    );
    if (!("waiting" in e)) await reviewExpense(tx, actor, made.id, { decision: "approve" }, now);
  }

  const program = await createProgram(tx, actor, {
    name: "Tractor service plan",
    appliesTo: "truck",
    services: [
      { name: "Oil and filters", category: "oil_change", everyMiles: 25_000, everyDays: 180 },
      { name: "Preventive inspection", category: "preventive_maintenance", everyDays: 90 },
    ],
  });
  await addProgramUnits(
    tx,
    actor,
    program.id,
    fleet.crews.map((c, i) => ({
      unitId: c.truckId,
      startedOn: day(-20 - i * 7),
      startOdometer: 150_000 + i * 13_000,
    })),
    now,
  );
  await createMaintenance(
    tx,
    w,
    {
      truckId: crew(4).truckId,
      category: "tires",
      description: "Eight drive tires",
      vendor: "Lone Star Tire (sample)",
      scheduledFor: day(1),
    },
    now,
  );
  await reportDefect(
    tx,
    w,
    { truckId: crew(3).truckId, category: "electrical", description: "Left marker light is out" },
    true,
    now,
  );
  await reportDefect(
    tx,
    w,
    { trailerId: crew(2).trailerId, category: "body", description: "Door seal torn at the bottom" },
    true,
    now,
  );

  const clock = { today: day(0), noticeDays: 30 };
  await createComplianceRecord(
    tx,
    w,
    {
      kind: "insurance",
      type: "auto_liability",
      number: "SAMPLE-AL-1",
      issuer: "Example Mutual (sample)",
      validFrom: day(-340),
      expiresOn: day(25),
      coverages: [{ type: "auto_liability", limit: 1_000_000, aggregate: null, deductible: null }],
    },
    clock,
    now,
  );
  await createComplianceRecord(
    tx,
    w,
    {
      kind: "permit",
      type: "kyu",
      truckId: crew(1).truckId,
      number: "SAMPLE-KYU",
      expiresOn: day(12),
    },
    clock,
    now,
  );
  for (const who of [0, 1]) await createSettlement(tx, actor, { driverId: crew(who).driverId }, now);
  await openBooks(tx, actor, { startsOn: `${day(-60).slice(0, 7)}-01` });
}
