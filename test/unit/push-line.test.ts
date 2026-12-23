import { expect, it } from "vitest";
import type { NotificationsConfig } from "../../src/config.js";
import type { Db } from "../../src/db/client.js";
import type { JobRow } from "../../src/jobs/queue.js";
import { deliverPush, pushHandler, pushLine } from "../../src/push/deliver.js";

const payload = { notificationId: 7, subscriptionId: "s1" };

it("says why nothing was sent, with ids only", async () => {
  const off = await deliverPush({} as Db, { vapidSubject: null } as unknown as NotificationsConfig, payload);
  expect(pushLine(payload, off, 1)).toBe(
    "push: notification 7 to subscription s1: skipped, push is off on this server, try 1 of 5",
  );
  expect(
    pushLine(payload, { result: "failed", type: "trip.changed", urgency: "high", reason: "ETIMEDOUT" }, 3),
  ).toBe(
    "push: notification 7 (trip.changed) to subscription s1: failed, ETIMEDOUT, urgency high, try 3 of 5",
  );
});

it("logs a try that this server's own error ended, and passes the error on", async () => {
  const boom = new Error("Failed query: secret");
  const db = {
    select: () => {
      throw boom;
    },
  } as unknown as Db;
  const lines: string[] = [];
  const config = { vapidSubject: "mailto:ops@example.com" } as unknown as NotificationsConfig;
  const handler = pushHandler(db, config, undefined, undefined, (l) => lines.push(l));
  await expect(handler.run(payload, { attempts: 1 } as JobRow)).rejects.toBe(boom);
  expect(lines).toEqual([
    "push: notification 7 to subscription s1: failed, an error on this server, logged with the job, try 1 of 5",
  ]);
});
