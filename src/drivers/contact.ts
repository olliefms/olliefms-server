import type { driver } from "../db/schema/index.js";

// A driver's emergency contact and mailing address (decision ME4). The API
// shows each as one object, or null when not given; the table keeps them as
// columns. A write replaces the whole object, or clears it with null.

type Row = typeof driver.$inferSelect;

export type EmergencyContact = {
  name: string;
  phone: string;
  relationship: string | null;
};

export type MailingAddress = {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
};

export type EmergencyContactInput = { name: string; phone: string; relationship?: string | null | undefined };
export type MailingAddressInput = {
  line1: string;
  line2?: string | null | undefined;
  city: string;
  state: string;
  postalCode: string;
  country?: string | undefined;
};

export const CONTACT_GROUPS = ["emergencyContact", "mailingAddress"] as const;

export const emergencyContactOf = (row: Row): EmergencyContact | null =>
  row.emergencyContactName === null || row.emergencyContactPhone === null
    ? null
    : {
        name: row.emergencyContactName,
        phone: row.emergencyContactPhone,
        relationship: row.emergencyContactRelationship,
      };

export const mailingAddressOf = (row: Row): MailingAddress | null =>
  row.mailingLine1 === null ||
  row.mailingCity === null ||
  row.mailingState === null ||
  row.mailingPostalCode === null
    ? null
    : {
        line1: row.mailingLine1,
        line2: row.mailingLine2,
        city: row.mailingCity,
        state: row.mailingState,
        postalCode: row.mailingPostalCode,
        country: row.mailingCountry ?? "US",
      };

export function emergencyContactColumns(value: EmergencyContactInput | null) {
  return {
    emergencyContactName: value?.name ?? null,
    emergencyContactPhone: value?.phone ?? null,
    emergencyContactRelationship: value?.relationship ?? null,
  };
}

export function mailingAddressColumns(value: MailingAddressInput | null) {
  return {
    mailingLine1: value?.line1 ?? null,
    mailingLine2: value?.line2 ?? null,
    mailingCity: value?.city ?? null,
    mailingState: value?.state ?? null,
    mailingPostalCode: value?.postalCode ?? null,
    mailingCountry: value ? (value.country ?? "US") : null,
  };
}

// The columns a patch sets and the group names that changed.
export function contactChanges(
  before: Row | null,
  patch: {
    emergencyContact?: EmergencyContactInput | null | undefined;
    mailingAddress?: MailingAddressInput | null | undefined;
  },
): { set: Partial<Row>; changed: string[] } {
  const set: Partial<Row> = {};
  const changed: string[] = [];
  const apply = (group: string, cols: Record<string, unknown>) => {
    let differs = false;
    for (const [key, value] of Object.entries(cols)) {
      if (!before || before[key as keyof Row] !== value) differs = true;
    }
    if (differs) {
      Object.assign(set, cols);
      changed.push(group);
    }
  };
  if (patch.emergencyContact !== undefined) {
    apply("emergencyContact", emergencyContactColumns(patch.emergencyContact));
  }
  if (patch.mailingAddress !== undefined) {
    apply("mailingAddress", mailingAddressColumns(patch.mailingAddress));
  }
  return { set, changed };
}
