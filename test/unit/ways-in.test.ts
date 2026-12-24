import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { errorPage } from "../../src/idp/errors.js";
import type { Branding } from "../../src/idp/html.js";
import { appFor } from "../../src/idp/waysIn.js";
import { DEFAULT_TENANT_ID, runInTenant } from "../../src/tenancy/context.js";
import { noteTenant, tenantConfig } from "../../src/tenancy/urls.js";

const read = (env: Record<string, string>) =>
  loadConfig({
    DATABASE_URL: "postgres://x",
    AUTH_SECRET: "x".repeat(40),
    PUBLIC_BASE_URL: "https://admin.fleet.test",
    RP_ID: "admin.fleet.test",
    ...env,
  });

describe("OFFICE_APP_URL and DRIVER_APP_URL", () => {
  it("are read for the company in hand", () => {
    const config = tenantConfig(
      read({ OFFICE_APP_URL: "{base_url}/", DRIVER_APP_URL: "https://{tenant}.driver.fleet.test/" }),
    );
    const acme = "0190a000-0000-7000-8000-0000000000aa";
    noteTenant({ id: acme, slug: "acme", baseUrl: "https://acme.fleet.test" });
    runInTenant(acme, () => {
      expect(config.officeAppUrl).toBe("https://acme.fleet.test/");
      expect(config.driverAppUrl).toBe("https://acme.driver.fleet.test/");
    });
    // The default company has no slug anyone chose.
    runInTenant(DEFAULT_TENANT_ID, () => {
      expect(config.officeAppUrl).toBe("https://admin.fleet.test/");
      expect(config.driverAppUrl).toBeNull();
    });
  });

  it("are nothing when unset", () => {
    expect(tenantConfig(read({})).officeAppUrl).toBeNull();
    expect(read({ OFFICE_APP_URL: "" }).officeAppUrl).toBeNull();
  });

  it.each([
    "app.example.com",
    "javascript:alert(1)",
    "https://user:pw@app.example.com/",
    "https://app{tenant}.example.com/",
    "https://{tenant}.com/",
    "https://{tenant}.com?x.y",
    "https://{tenant}.com#a.b",
    "{base_url}.evil.example/",
    "https://app.example.com/{base_url}",
    "https://app.example.com/{slug}",
    "https://app.example.com\\@evil.example/",
  ])("refuse %s", (url) => {
    expect(() => read({ OFFICE_APP_URL: url })).toThrow(/OFFICE_APP_URL/);
    expect(() => read({ DRIVER_APP_URL: url })).toThrow(/DRIVER_APP_URL/);
  });
});

describe("the ways in", () => {
  const both = { office: "https://o.test/", driver: "https://d.test/" };

  it("are the driver app for a driver alone", () => {
    expect(appFor(["driver"], both)).toBe("driver");
    expect(appFor(["driver", "owner"], both)).toBe("office");
    expect(appFor([], both)).toBe("office");
    expect(appFor(["driver"], { ...both, driver: null })).toBe("office");
    expect(appFor(["owner"], { ...both, office: null })).toBeNull();
  });

  const text = (apps: Branding["apps"], code: Parameters<typeof errorPage>[1]) =>
    errorPage({ instanceName: "Fleet", hasLogo: false, company: null, apps }, code).text();

  it("are on the pages a person leaves by signing in anew, and no others", async () => {
    for (const code of ["link_invalid", "invalid_request", "session_invalid", "signed_out"] as const) {
      const page = await text(both, code);
      expect(page, code).toContain('href="https://o.test/">Sign in</a>');
      expect(page, code).toContain('href="https://d.test/">Sign in as a driver</a>');
      expect(await text({ office: null, driver: null }, code), code).not.toContain("<a ");
    }
    const driverOnly = await text({ ...both, office: null }, "link_invalid");
    expect(driverOnly).toContain('href="https://d.test/">Sign in as a driver</a>');
    expect(driverOnly).not.toContain(">Sign in</a>");
    expect(await text(both, "invalid_request")).not.toContain("Go back to the application");
    expect(await text(both, "server_error")).not.toContain("<a ");
    expect(await text(both, "invalid_redirect")).not.toContain("<a ");
  });
});
