import { UUID_RE } from "../../cli/args.js";
import { type AuditDraft, audited } from "../../cli/audit.js";
import { notFound, usage } from "../../cli/errors.js";
import { table } from "../../cli/output.js";
import type { Command } from "../../cli/runner.js";
import { deviceStatus } from "../../policy/devices.js";
import { type DeviceWithStatus, listDevices, revokeDevice } from "../auth/devices.js";

// Truck-bound devices, in either mode. There is no enrol and no rotate here:
// enrolment is an API call by a devices:write principal, and the CLI never
// handles a device secret.

// What the CLI shows of a device. Never the secret's hash.
const present = (row: DeviceWithStatus) => ({
  id: row.id,
  truckId: row.truckId,
  name: row.name,
  status: deviceStatus(row),
  scopes: row.scopes,
  enrolledBy: row.enrolledBy,
  createdAt: row.createdAt,
  secretRotatedAt: row.secretRotatedAt,
  lastUnlockAt: row.lastUnlockAt,
  revokedAt: row.revokedAt,
});

function deviceRef(value: string | undefined, what = "<device>"): string {
  if (value === undefined || !UUID_RE.test(value)) throw usage(`${what} must be a device id`);
  return value.toLowerCase();
}

const list: Command = {
  name: "device list",
  synopsis: "[--truck T]",
  summary: "List enrolled devices with their truck and status. --truck T lists one truck's.",
  options: { truck: { type: "string" } },
  prepare(input) {
    const truckValue = input.string("truck");
    const truckId = truckValue === undefined ? undefined : deviceRef(truckValue, "--truck");
    return async ({ db }) => {
      const rows = await listDevices(db, { truckId });
      return {
        data: { devices: rows.map(present) },
        text: table([
          ["ID", "TRUCK", "STATUS", "NAME", "LAST UNLOCK"],
          ...rows.map((row) => [
            row.id,
            row.truckId,
            deviceStatus(row),
            row.name,
            row.lastUnlockAt?.toISOString() ?? "-",
          ]),
        ]),
      };
    };
  },
};

const revoke: Command = {
  name: "device revoke",
  synopsis: "<device>",
  summary:
    "Revoke a device for good: its bearers stop working at once, its open streams end within a heartbeat, " +
    "its secret stops unlocking, and its principal is disabled. Revoking it again changes nothing.",
  args: [1, 1],
  prepare(input) {
    const id = deviceRef(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: id, detail: { deviceId: id } };
      const done = await audited(db, "device revoke", draft, async (tx) => {
        const revoked = await revokeDevice(tx, id);
        if (!revoked) throw notFound("device-not-found", "no such device");
        Object.assign(draft.detail, {
          truckId: revoked.device.truckId,
          changed: revoked.changed,
          credentialsDeleted: revoked.credentialsDeleted,
        });
        return revoked;
      });
      return {
        data: { device: present(done.device), credentialsDeleted: done.credentialsDeleted },
        text: [
          done.changed ? `revoked device ${done.device.id}` : `device ${done.device.id} was already revoked`,
          `device credentials removed: ${done.credentialsDeleted}`,
        ],
      };
    };
  },
};

export const deviceCommands: readonly Command[] = [list, revoke];
