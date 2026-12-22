import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { notThereYet, waitForDatabase } from "../../src/db/wait.js";

const coded = (code: string, message = "secret-host") => Object.assign(new Error(message), { code });
const URL = "postgres://u:hunter2@localhost/db";

describe("waiting for the database at boot", () => {
  it("tries again until it answers, and says so once", async () => {
    const lines: string[] = [];
    // The first as node reports a name with several addresses that all fail.
    const answers = [
      Object.assign(new AggregateError([coded("ETIMEDOUT"), coded("ENETUNREACH")]), { code: "ETIMEDOUT" }),
      coded("ECONNREFUSED"),
      coded("57P03"),
      null,
    ];
    let tries = 0;
    await waitForDatabase(URL, 10, {
      attempt: async () => {
        const answer = answers[tries++];
        if (answer) throw answer;
      },
      pauseMs: 1,
      log: (line) => lines.push(line),
    });
    expect(tries).toBe(4);
    expect(lines).toEqual(["waiting up to 10 seconds for the database (ETIMEDOUT)", "the database answers"]);
  });

  it.each(["28P01", "28000", "3D000", "ERR_TLS_CERT_ALTNAME_INVALID"])(
    "fails at once on %s, which waiting does not change",
    async (code) => {
      let tries = 0;
      const attempt = async () => {
        tries++;
        throw coded(code);
      };
      await expect(waitForDatabase(URL, 10, { attempt, pauseMs: 1 })).rejects.toMatchObject({ code });
      expect(tries).toBe(1);
    },
  );

  it("gives up with the last error when the time is over", async () => {
    const attempt = async () => {
      throw coded("ECONNREFUSED");
    };
    await expect(waitForDatabase(URL, 0.05, { attempt, pauseMs: 10, log: () => {} })).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  });

  it("does not try at all when turned off", async () => {
    const attempt = async () => {
      throw new Error("tried");
    };
    await waitForDatabase(URL, 0, { attempt });
  });

  it("takes only its own errors without a code as no answer", () => {
    expect(notThereYet(new Error("timeout expired"))).toBe("no answer");
    expect(notThereYet(new Error("Connection terminated unexpectedly"))).toBe("no answer");
    expect(notThereYet(new Error("SASL: client password must be a string"))).toBeNull();
    expect(notThereYet("ECONNREFUSED")).toBeNull();
  });

  it("waits for a socket file, not for a missing certificate", () => {
    expect(notThereYet(Object.assign(coded("ENOENT"), { syscall: "connect" }))).toBe("ENOENT");
    expect(notThereYet(Object.assign(coded("ENOENT"), { syscall: "open" }))).toBeNull();
  });

  it("waits when any of a name's addresses may still answer", () => {
    const both = (...codes: string[]) =>
      Object.assign(new AggregateError(codes.map((code) => coded(code))), { code: codes[0] });
    expect(notThereYet(both("EAFNOSUPPORT", "ECONNREFUSED"))).toBe("ECONNREFUSED");
    expect(notThereYet(both("EAFNOSUPPORT", "EADDRNOTAVAIL"))).toBeNull();
  });

  it("gives a try no longer than what is left", async () => {
    const given: number[] = [];
    await waitForDatabase(URL, 2, { attempt: async (ms) => void given.push(ms) });
    await waitForDatabase(URL, 60, { attempt: async (ms) => void given.push(ms) });
    expect(given[0]).toBeLessThanOrEqual(2_000);
    expect(given[1]).toBe(5_000);
  });
});

describe("a real connection", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it("is made anew for each try", async () => {
    let connections = 0;
    // Closes the first; answers the second as a database that refuses the user.
    server = createServer((socket) => {
      socket.on("error", () => {});
      if (++connections === 1) return void socket.destroy();
      socket.once("data", () => {
        const fields = Buffer.from("SFATAL\0C28P01\0Mno\0\0");
        const head = Buffer.alloc(5);
        head.write("E");
        head.writeInt32BE(fields.length + 4, 1);
        socket.end(Buffer.concat([head, fields]));
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    await expect(
      waitForDatabase(`postgres://u:p@127.0.0.1:${port}/db`, 10, { pauseMs: 1, log: () => {} }),
    ).rejects.toMatchObject({ code: "28P01" });
    expect(connections).toBe(2);
  });

  it("does not wait for a refusal's connection to close", async () => {
    server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        const fields = Buffer.from("SFATAL\0C28P01\0Mno\0\0");
        const head = Buffer.alloc(5);
        head.write("E");
        head.writeInt32BE(fields.length + 4, 1);
        socket.write(Buffer.concat([head, fields]));
        setTimeout(() => socket.destroy(), 4_000).unref();
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const start = Date.now();
    await expect(waitForDatabase(`postgres://u:p@127.0.0.1:${port}/db`, 10)).rejects.toMatchObject({
      code: "28P01",
    });
    expect(Date.now() - start).toBeLessThan(3_000);
  });
});

describe("DATABASE_WAIT_SECONDS", () => {
  const base = {
    DATABASE_URL: URL,
    AUTH_SECRET: "x".repeat(32),
    PUBLIC_BASE_URL: "https://fleet.example.com",
    RP_ID: "fleet.example.com",
  };
  it("is a minute unless set, and 0 turns it off", () => {
    expect(loadConfig(base).databaseWaitSeconds).toBe(60);
    expect(loadConfig({ ...base, DATABASE_WAIT_SECONDS: "" }).databaseWaitSeconds).toBe(60);
    expect(loadConfig({ ...base, DATABASE_WAIT_SECONDS: "0" }).databaseWaitSeconds).toBe(0);
    expect(loadConfig({ ...base, DATABASE_WAIT_SECONDS: "3600" }).databaseWaitSeconds).toBe(3600);
  });
  it.each(["-1", "1.5", "3601", "a minute"])("refuses %s", (value) => {
    expect(() => loadConfig({ ...base, DATABASE_WAIT_SECONDS: value })).toThrow(
      /DATABASE_WAIT_SECONDS: must be a whole number of seconds, 0 to 3600/,
    );
  });
});
