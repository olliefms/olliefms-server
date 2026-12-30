import type { customer } from "../db/schema/index.js";
import type { Address } from "../http/address.js";

// A customer as a carrier the company is leased to (docs/design/leases.md): one
// record of the same company, with what a carrier has besides. All of it is
// null for a customer nobody gave any.

type Row = typeof customer.$inferSelect;

export type CarrierProfile = {
  legalName: string | null;
  scac: string | null;
  address: Address | null;
  phone: string | null;
  email: string | null;
};

export type CarrierProfileInput = { [K in keyof CarrierProfile]?: CarrierProfile[K] | undefined };

const addressOf = (a: {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
}): Address | null =>
  a.line1 === null
    ? null
    : { ...a, line1: a.line1, city: a.city ?? "", state: a.state ?? "", country: a.country ?? "" };

export function carrierProfileOf(row: Row): CarrierProfile | null {
  const profile: CarrierProfile = {
    legalName: row.carrierLegalName,
    scac: row.carrierScac,
    address: addressOf({
      line1: row.carrierLine1,
      line2: row.carrierLine2,
      city: row.carrierCity,
      state: row.carrierState,
      postalCode: row.carrierPostalCode,
      country: row.carrierCountry,
    }),
    phone: row.carrierPhone,
    email: row.carrierEmail,
  };
  return Object.values(profile).some((v) => v !== null) ? profile : null;
}

// The columns a change sets: only the fields given; null clears them all.
export function carrierColumns(input: CarrierProfileInput | null): Partial<Row> {
  const given = input ?? { legalName: null, scac: null, address: null, phone: null, email: null };
  const out: Partial<Row> = {};
  if (given.legalName !== undefined) out.carrierLegalName = given.legalName;
  if (given.scac !== undefined) out.carrierScac = given.scac;
  if (given.phone !== undefined) out.carrierPhone = given.phone;
  if (given.email !== undefined) out.carrierEmail = given.email;
  if (given.address !== undefined) {
    out.carrierLine1 = given.address?.line1 ?? null;
    out.carrierLine2 = given.address?.line2 ?? null;
    out.carrierCity = given.address?.city ?? null;
    out.carrierState = given.address?.state ?? null;
    out.carrierPostalCode = given.address?.postalCode ?? null;
    out.carrierCountry = given.address?.country ?? null;
  }
  return out;
}

// The carrier as a lease and a permit book show it. Where it has no address or
// phone of its own, the ones its invoices go to stand in.
export type CarrierDetails = CarrierProfile & {
  id: string;
  name: string;
  mcNumber: string | null;
  dotNumber: string | null;
};

export function carrierDetailsOf(row: Row): CarrierDetails {
  const profile = carrierProfileOf(row);
  return {
    id: row.id,
    name: row.name,
    legalName: profile?.legalName ?? null,
    mcNumber: row.mcNumber,
    dotNumber: row.dotNumber,
    scac: profile?.scac ?? null,
    address:
      profile?.address ??
      addressOf({
        line1: row.billingLine1,
        line2: row.billingLine2,
        city: row.billingCity,
        state: row.billingState,
        postalCode: row.billingPostalCode,
        country: row.billingCountry,
      }),
    phone: profile?.phone ?? row.phone,
    email: profile?.email ?? null,
  };
}
