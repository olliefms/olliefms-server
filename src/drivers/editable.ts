// Which driver profile fields the driver may change on their own profile
// (PATCH /v1/me/driver, me:write). Every other field is the fleet's
// (drivers:write; pay rates also pay:write). This list is the one place that
// decides it: the self-service route accepts exactly these, and
// GET /v1/me/driver names them in editableFields so a client can tell.
export const DRIVER_EDITABLE_FIELDS = [
  "phone",
  "email",
  "hasPet",
  "smokes",
  "emergencyContact",
  "mailingAddress",
] as const;
export type DriverEditableField = (typeof DRIVER_EDITABLE_FIELDS)[number];

export const CDL_CLASSES = ["A", "B", "C"] as const;
// H hazardous materials, N tank vehicle, P passenger, S school bus, T double
// or triple trailers, X tank vehicle with hazardous materials.
export const CDL_ENDORSEMENTS = ["H", "N", "P", "S", "T", "X"] as const;
