import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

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
  driverHeaders = (await signInAs(t, "r9.driver", "correct horse battery")).headers;
  await createUser(t, { username: "r9.owner", password: "correct horse battery", roles: ["owner"] });
  ownerHeaders = (await signInAs(t, "r9.owner", "correct horse battery")).headers;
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
    errors: [{ path, message: "Invalid uuid" }],
  };
}

describe("non-UUID credential and API key ids", () => {
  it("returns 400 problem+json and does not log a database error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases = [
      ["DELETE", `/v1/users/${driverId}/credentials/not-a-uuid`, driverHeaders, "credId"],
      ["DELETE", `/v1/users/not-a-uuid/credentials/${NIL_UUID}`, ownerHeaders, "id"],
      ["GET", "/v1/users/not-a-uuid/credentials", ownerHeaders, "id"],
      ["DELETE", `/v1/users/${driverId}/api-keys/not-a-uuid`, driverHeaders, "keyId"],
      ["POST", "/v1/users/not-a-uuid/api-keys", ownerHeaders, "id"],
      ["GET", "/v1/users/not-a-uuid/api-keys", ownerHeaders, "id"],
      ["DELETE", `/v1/users/not-a-uuid/api-keys/${NIL_UUID}`, ownerHeaders, "id"],
      ["POST", "/v1/users/00000000000040008000000000000000/api-keys", ownerHeaders, "id"],
    ] as const;
    try {
      for (const [method, path, headers, field] of cases) {
        const res = await t.app.request(path, {
          method,
          headers: method === "POST" ? { ...headers, "content-type": "application/json" } : headers,
          ...(method === "POST" ? { body: JSON.stringify({ name: "ci" }) } : {}),
        });
        expect(res.status, path).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(validation(field));
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("still answers 404 for a UUID that is not a credential or key", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const credential = await t.app.request(`/v1/users/${driverId}/credentials/${NIL_UUID}`, {
        method: "DELETE",
        headers: driverHeaders,
      });
      expect(credential.status).toBe(404);
      expect(credential.headers.get("content-type")).toContain("application/problem+json");
      expect(await credential.json()).toMatchObject({
        type: "https://olliefms.org/problems/not-found",
        status: 404,
      });
      const key = await t.app.request(`/v1/users/${driverId}/api-keys/${NIL_UUID}`, {
        method: "DELETE",
        headers: driverHeaders,
      });
      expect(key.status).toBe(404);
      expect(await key.json()).toMatchObject({
        type: "https://olliefms.org/problems/not-found",
        status: 404,
      });
      const list = await t.app.request(`/v1/users/${driverId}/credentials`, { headers: driverHeaders });
      expect(list.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
