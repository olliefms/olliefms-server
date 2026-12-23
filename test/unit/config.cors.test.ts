import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};

const origins = (value: string) => loadConfig({ ...base, CORS_ORIGINS: value }).corsOrigins;

describe("CORS_ORIGINS", () => {
  it("is empty when unset, empty or only separators", () => {
    expect(loadConfig(base).corsOrigins).toEqual([]);
    expect(origins("")).toEqual([]);
    expect(origins(" , ")).toEqual([]);
  });

  it("reads a comma list of origins", () => {
    expect(origins("https://app.example.com, http://localhost:5173")).toEqual([
      "https://app.example.com",
      "http://localhost:5173",
    ]);
  });

  it("normalises each to scheme://host[:port], once", () => {
    expect(
      origins(
        "HTTPS://App.Example.COM/,https://app.example.com:443,http://a.test:80,http://[::1]:8080/," +
          "https://bücher.example",
      ),
    ).toEqual([
      "https://app.example.com",
      "http://a.test",
      "http://[::1]:8080",
      "https://xn--bcher-kva.example",
    ]);
  });

  it("keeps {tenant} where it is a whole first label over a domain of its own", () => {
    expect(origins("HTTPS://{tenant}.Driver.Example.com:443/,http://{tenant}.localhost:5173")).toEqual([
      "https://{tenant}.driver.example.com",
      "http://{tenant}.localhost:5173",
    ]);
  });

  it.each([
    "https://{tenant}.com",
    "https://{tenant}",
    "https://{tenant}.example.",
    "https://app-{tenant}.example.com",
    "https://app.{tenant}.example.com",
    "https://{tenant}.{tenant}.example.com",
    "https://{company}.example.com",
    "https://{tenant}.example.com/app",
    "*",
    "null",
    "https://*.example.com",
    "https://a.example,*",
    "https://app.example.com/app",
    "https://app.example.com//",
    "https://app.example.com/.",
    "https://app.example.com/a/..",
    "https://app.example.com\\",
    "https://app.example.com?",
    "https://app.example.com?x=1",
    "https://app.example.com#x",
    "https://user:secret@app.example.com",
    "https://@app.example.com",
    "app.example.com",
    "localhost:3000",
    "//app.example.com",
    "https://",
    "https:app.example.com",
    "ftp://app.example.com",
    "file:///tmp",
    "https://app.example.com:port",
    "https://app example.com",
    "https://app.exam\tple.com",
    "https://a.example https://b.example",
  ])("refuses %j at boot, without echoing it", (value) => {
    let message = "";
    try {
      origins(value);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Invalid configuration: CORS_ORIGINS: /);
    expect(message).not.toContain("secret");
  });

  it("applies in external mode too", () => {
    const config = loadConfig({
      ...base,
      OIDC_ISSUER: "https://id.example.com",
      CORS_ORIGINS: "https://app.example.com",
    });
    expect(config.corsOrigins).toEqual(["https://app.example.com"]);
  });
});
