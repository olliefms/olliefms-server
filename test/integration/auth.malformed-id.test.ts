import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

let t: TestApp;
let driverId: string;
let driverHeaders: Record<string, string>;
let ownerHeaders: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  const driver = await createUser(t, {
    username: "r9.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  driverId = driver.id;
  driverHeaders = (await accessTokenFor(t, "r9.driver")).headers;
  await createUser(t, { username: "r9.owner", password: "correct horse battery", roles: ["owner"] });
  ownerHeaders = (await accessTokenFor(t, "r9.owner")).headers;
});
afterAll(async () => {
  await t.stop();
});

function validation(path: string) {
  return {
    type: "https://olliefms.org/problems/validation",
    title: "Validation Failed",
    status: 400,
    detail: "One or more fields are invalid",
    errors: [{ path, message: "Invalid UUID" }],
  };
}

describe("non-UUID user and credential ids", () => {
  it("returns 400 problem+json and does not log a database error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases = [
      ["DELETE", `/v1/users/${driverId}/credentials/not-a-uuid`, driverHeaders, "credId"],
      ["DELETE", `/v1/users/not-a-uuid/credentials/${NIL_UUID}`, ownerHeaders, "id"],
      ["GET", "/v1/users/not-a-uuid/credentials", ownerHeaders, "id"],
      ["GET", "/v1/users/00000000000040008000000000000000/credentials", ownerHeaders, "id"],
    ] as const;
    try {
      for (const [method, path, headers, field] of cases) {
        const res = await t.app.request(path, { method, headers });
        expect(res.status, path).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(validation(field));
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("still answers 404 for a UUID that is not a credential", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const credential = await t.app.request(`/v1/users/${driverId}/credentials/${NIL_UUID}`, {
        method: "DELETE",
        headers: ownerHeaders,
      });
      expect(credential.status).toBe(404);
      expect(credential.headers.get("content-type")).toContain("application/problem+json");
      expect(await credential.json()).toMatchObject({
        type: "https://olliefms.org/problems/not-found",
        status: 404,
      });
      const list = await t.app.request(`/v1/users/${driverId}/credentials`, { headers: ownerHeaders });
      expect(list.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
