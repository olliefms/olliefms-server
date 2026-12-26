// The driver record's kind, as its table, its events and its event visibility
// name it. It is the domain entity, a person who drives, and not the IdP role
// of the same name: the core names no role (test/unit/boundary.test.ts), and
// this file is the one place the word is spelled as a value.
export const DRIVER_KIND = "driver" as const;

// The trip's, here because its policy registers it while the modules load:
// this file imports nothing, so the value is there whichever loads first.
export const TRIP_KIND = "trip" as const;
