import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
  RP_ORIGIN: "https://fleet.example.com",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.role).toBe("all");
    expect(c.dataDir).toBe("./data");
    expect(c.pipelineConcurrency).toBe(1);
    expect(c.blobPresignTtlSecs).toBe(300);
    expect(c.positionRetentionDays).toBe(90);
    expect(c.deviceQuietMinutes).toBe(30);
    expect(c.ollamaBaseUrl).toBe("http://localhost:11434");
    expect(c.modelProvider).toBe("ollama");
    expect(c.authLocalSignIn).toBe(true);
  });
  it("rejects a short AUTH_SECRET", () => {
    expect(() => loadConfig({ ...base, AUTH_SECRET: "short" })).toThrow(/AUTH_SECRET/);
  });
  it("rejects the old .env.example AUTH_SECRET placeholder", () => {
    expect(() =>
      loadConfig({ ...base, AUTH_SECRET: "change-me-to-at-least-32-random-bytes-please" }),
    ).toThrow(/AUTH_SECRET.*placeholder/);
  });
  it("rejects an unknown ROLE", () => {
    expect(() => loadConfig({ ...base, ROLE: "batch" })).toThrow(/ROLE/);
  });
  it("strips a trailing slash from PUBLIC_BASE_URL", () => {
    expect(loadConfig({ ...base, PUBLIC_BASE_URL: "https://x.example/" }).publicBaseUrl).toBe(
      "https://x.example",
    );
  });
});
