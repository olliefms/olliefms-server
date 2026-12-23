import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { createTrailer, createTruck, setRoster, setTrailers } from "../assets/store.js";
import { UNLINKED_ISSUER } from "../core/auth/directory.js";
import type { SignedIn } from "../core/auth/principal.js";
import { createCustomer } from "../customers/store.js";
import type { Tx } from "../db/client.js";
import {
  customer,
  demoTruck,
  facility,
  facilityTip,
  principal,
  type TipAnswer,
  type TipTopic,
  trip,
} from "../db/schema/index.js";
import { createDriver } from "../drivers/store.js";
import { createFacility } from "../facilities/store.js";
import { createTip, updateTip } from "../facilityTips/store.js";
import { lockFleet } from "../fleet/common.js";
import { recordHours } from "../hos/store.js";
import { uuidv7 } from "../ids.js";
import { createLoad } from "../loads/store.js";
import { requireTenantId } from "../tenancy/context.js";
import { completeTrip, createTrip, dispatchTrip, findTrip, updateTripStop } from "../trips/store.js";

// The made-up records of a demo company (docs/operations/demo-company.md):
// trucks for its code to pair tablets to, and on each a trip that is under way
// whenever someone looks. Written through the same functions as anyone's, so
// what a tablet shows is what a real one would. Nobody and nothing here is
// real: the streets don't exist, and 555-01xx numbers are kept for fiction.

export const DEMO_TRUCKS = 5;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const ZONE = "America/Los_Angeles";
const CREW = ["Alex Sample", "Robin Sample", "Casey Sample", "Jordan Sample", "Morgan Sample"];

type Place = {
  key: string;
  name: string;
  line1: string;
  city: string;
  state: string;
  postalCode: string;
  lat: number;
  lng: number;
  phone: string;
  instructions: string;
  tips: Array<{ topic: TipTopic; answer?: TipAnswer; text?: string }>;
};
// In the order they are visited. Near Mountain View, where Android's emulator
// says it is.
const PLACES: Place[] = [
  {
    key: "pickup",
    name: "Sample Produce Packing (demo)",
    line1: "100 Example Way",
    city: "San Jose",
    state: "CA",
    postalCode: "95131",
    lat: 37.3947,
    lng: -121.8895,
    phone: "+1 408 555 0101",
    instructions: "Check in at the guard shack with your pickup number.",
    tips: [{ topic: "overnight_parking", answer: "no" }],
  },
  {
    key: "first",
    name: "Sample Grocery Warehouse (demo)",
    line1: "200 Example Way",
    city: "Sacramento",
    state: "CA",
    postalCode: "95828",
    lat: 38.5116,
    lng: -121.4017,
    phone: "+1 916 555 0102",
    instructions: "Doors 20 to 40 are on the north side. Chock your wheels at the dock.",
    tips: [
      { topic: "entrance", text: "Trucks go in at the second gate, past the car park." },
      { topic: "restroom", answer: "inside" },
      { topic: "overnight_parking", answer: "ask_first" },
    ],
  },
  {
    key: "last",
    name: "Sample Foods Distribution (demo)",
    line1: "300 Example Way",
    city: "Sparks",
    state: "NV",
    postalCode: "89431",
    lat: 39.5296,
    lng: -119.7527,
    phone: "+1 775 555 0103",
    instructions: "Call the dock when you are 30 minutes out.",
    tips: [
      { topic: "hazard", text: "Low branches over the west driveway. Use the east one." },
      { topic: "waiting", answer: "on_site" },
    ],
  },
];

// Who the demo's records were made by: nobody, who can never sign in.
async function demoActor(tx: Tx): Promise<SignedIn> {
  const subject = `demo:${requireTenantId()}`;
  const which = and(eq(principal.issuer, UNLINKED_ISSUER), eq(principal.subject, subject));
  let [row] = await tx.select({ id: principal.id }).from(principal).where(which);
  if (!row) {
    const id = uuidv7();
    const name = "Demo";
    await tx.insert(principal).values({
      id,
      kind: "service",
      issuer: UNLINKED_ISSUER,
      subject,
      status: "disabled",
      displayName: name,
      name,
    });
    row = { id };
  }
  return {
    kind: "token",
    label: "service",
    principalId: row.id,
    issuer: UNLINKED_ISSUER,
    subject,
    clientId: "demo",
    displayName: "Demo",
    scopes: [],
    expiresAt: new Date(8.64e15),
  };
}
export const demoActorId = async (tx: Tx): Promise<string> => (await demoActor(tx)).principalId;

// The trucks, crews, places and first trips, once per company. The caller holds
// a lock that keeps two from doing it at once.
export async function ensureDemoData(tx: Tx, now = new Date()): Promise<void> {
  const [have] = await tx.select({ id: demoTruck.truckId }).from(demoTruck).limit(1);
  if (have) return;
  const actor = await demoActor(tx);
  await createCustomer(tx, actor, { name: "Sample Foods (demo)" });
  for (const p of PLACES) {
    const { id } = await createFacility(tx, actor, {
      name: p.name,
      address: {
        line1: p.line1,
        line2: null,
        city: p.city,
        state: p.state,
        postalCode: p.postalCode,
        country: "US",
      },
      lat: p.lat,
      lng: p.lng,
      timezone: ZONE,
      driverInstructions: p.instructions,
      tags: [`demo-${p.key}`],
      contacts: [{ name: "Dock office", role: "Receiving", phone: p.phone, forDrivers: true }],
    });
    for (const tip of p.tips)
      await createTip(tx, actor, { ...tip, facilityId: id, tripId: null, source: "office" });
  }
  for (const [i, name] of CREW.entries()) {
    const driver = await createDriver(tx, actor, { name });
    const truck = await createTruck(tx, actor, { unitNumber: `DEMO-${i + 1}`, sleeperBerth: true });
    const trailer = await createTrailer(tx, actor, {
      unitNumber: `DEMO-T${i + 1}`,
      type: "dry_van",
      lengthFeet: 53,
    });
    await tx.insert(demoTruck).values({ truckId: truck.id, driverId: driver.id, trailerId: trailer.id });
    await freshTrip(tx, truck.id, now);
  }
}

// Ends the trip a truck has, as if it had been driven to its end now.
async function endTrip(tx: Tx, actor: SignedIn, id: string, now: Date) {
  const before = await findTrip(tx, id);
  if (!before || before.completedAt || before.cancelledAt) return;
  for (const s of before.stops) {
    if (s.actualDeparture || s.skippedAt) continue;
    const arrival = s.actualArrival ?? now;
    await updateTripStop(
      tx,
      actor,
      id,
      s.id,
      {
        ...(s.actualArrival ? {} : { actualArrival: arrival.toISOString() }),
        actualDeparture: new Date(Math.max(now.getTime(), arrival.getTime())).toISOString(),
      },
      now,
    );
  }
  await completeTrip(tx, actor, id, now);
}

// A truck as someone new should find it: its own crew and trailer, no tips from
// whoever tried it before, fresh hours, and a trip that left its pickup an hour
// ago. Nothing for a truck that is no demo's, or was archived.
export async function freshTrip(tx: Tx, truckId: string, now = new Date()): Promise<boolean> {
  await lockFleet(tx);
  const [mine] = await tx.select().from(demoTruck).where(eq(demoTruck.truckId, truckId));
  if (!mine) return false;
  const actor = await demoActor(tx);
  if (mine.tripId) await endTrip(tx, actor, mine.tripId, now);
  const left = await tx
    .select({ id: facilityTip.id })
    .from(facilityTip)
    .where(and(eq(facilityTip.source, "crew"), isNull(facilityTip.hiddenAt)));
  for (const { id } of left)
    await updateTip(tx, actor, id, { hidden: true, hiddenReason: "Left in the demo" }, true, () => {});
  await setRoster(tx, actor, truckId, [mine.driverId], {}, now);
  await setTrailers(tx, actor, truckId, [mine.trailerId], {}, now);

  const places = await tx
    .select({ id: facility.id, tags: facility.tags })
    .from(facility)
    .where(isNull(facility.archivedAt));
  const at = (key: string) => {
    const place = places.find((p) => p.tags.includes(`demo-${key}`));
    if (!place) throw new Error(`the demo's ${key} facility is missing`);
    return place.id;
  };
  const [buyer] = await tx
    .select({ id: customer.id })
    .from(customer)
    .orderBy(asc(customer.createdAt))
    .limit(1);
  if (!buyer) throw new Error("the demo's customer is missing");
  // On the hour, as appointments are.
  const hours = (n: number) => new Date(Math.floor(now.getTime() / HOUR) * HOUR + n * HOUR).toISOString();
  const load = await createLoad(
    tx,
    actor,
    {
      customerId: buyer.id,
      customerRef: "DEMO-PO-1001",
      commodity: "Boxed produce",
      weightLbs: 38_000,
      pieceCount: 22,
      specialInstructions: "A made-up load for trying the app.",
      stops: [
        {
          type: "pickup",
          facilityId: at("pickup"),
          appointmentKind: "appointment",
          appointmentStart: hours(-1),
          reference: "PU 48213",
        },
        {
          type: "delivery",
          facilityId: at("first"),
          appointmentKind: "appointment",
          appointmentStart: hours(FIRST_DUE_HOURS),
          reference: "DEL 77120",
        },
        {
          type: "delivery",
          facilityId: at("last"),
          appointmentKind: "appointment",
          appointmentStart: hours(24),
          reference: "DEL 77121",
        },
      ],
    },
    now,
  );
  const made = await createTrip(
    tx,
    actor,
    {
      truckId,
      driverId: mine.driverId,
      trailersFollowTruck: true,
      notes: "This is a demo trip. Nothing here is real.",
      stops: load.stops.map((s) => ({ loadStopId: s.id })),
    },
    now,
  );
  await dispatchTrip(tx, actor, made.id, now);
  const [first] = made.stops;
  if (!first) throw new Error("the demo trip has no stops");
  await updateTripStop(
    tx,
    actor,
    made.id,
    first.id,
    {
      actualArrival: new Date(now.getTime() - 2 * HOUR).toISOString(),
      actualDeparture: new Date(now.getTime() - HOUR).toISOString(),
    },
    now,
  );
  await recordHours(
    tx,
    actor,
    mine.driverId,
    {
      status: "driving",
      driveMinutes: 9 * 60,
      windowMinutes: 11 * 60,
      cycleMinutes: 45 * 60,
      breakMinutes: 7 * 60,
      recapMinutes: [],
      split: null,
    },
    now,
  );
  await tx.update(demoTruck).set({ tripId: made.id }).where(eq(demoTruck.truckId, truckId));
  return true;
}

const FIRST_DUE_HOURS = 5;
// So nobody's trip is taken away while they are using it.
const QUIET_MS = 30 * MINUTE;

// Whether a truck's trip no longer looks under way: it is over, or the next
// stop's appointment has passed, and nobody has touched it for half an hour.
export async function tripIsStale(tx: Tx, tripId: string | null, now = new Date()): Promise<boolean> {
  const row = tripId ? await findTrip(tx, tripId) : undefined;
  if (!row) return true;
  if (now.getTime() - row.updatedAt.getTime() < QUIET_MS) return false;
  const next = row.stops.find((s) => !s.actualDeparture && !s.skippedAt);
  const due = next?.plannedStart ?? null;
  return !next || row.completedAt !== null || row.cancelledAt !== null || (due !== null && due < now);
}

// When a trip was made: one just made needs no other.
export async function tripMadeAt(tx: Tx, tripId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: trip.createdAt })
    .from(trip)
    .where(inArray(trip.id, [tripId]));
  return row?.at ?? null;
}
