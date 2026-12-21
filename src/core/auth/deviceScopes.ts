import { SCOPE, type Scope } from "./scopes.js";

// What a truck device credential holds. A device acts for its truck, so every
// record scope here is a :self one.
export const TRUCK_DEVICE_SCOPES: readonly Scope[] = Object.freeze([
  SCOPE.meRead,
  SCOPE.loadsReadSelf,
  SCOPE.tripsReadSelf,
  SCOPE.stopsReadSelf,
  SCOPE.stopsWriteSelf,
  SCOPE.checkCallsReadSelf,
  SCOPE.checkCallsWriteSelf,
  SCOPE.assetsWriteSelf,
  SCOPE.positionsWriteSelf,
  SCOPE.blobsReadSelf,
  SCOPE.blobsWriteSelf,
  SCOPE.maintenanceReadSelf,
  SCOPE.maintenanceWriteSelf,
  SCOPE.hosReadSelf,
  SCOPE.hosWriteSelf,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
]);
