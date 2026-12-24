import { type AddressInfo, createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { checkLogo, imageInfo, LogoRefused } from "../../src/email/brand.js";
import { paletteOf } from "../../src/email/palette.js";
import { escapeHtml, renderEmail } from "../../src/email/render.js";
import {
  classifySmtpError,
  resolveTenantSmtpHost,
  SmtpTargetError,
  smtpTransport,
} from "../../src/email/transport.js";

const base = {
  DATABASE_URL: "postgres://x@localhost/x",
  AUTH_SECRET: "t".repeat(40),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};

describe("email settings", () => {
  it("is off by default and reads SMTP only when asked", () => {
    expect(loadConfig(base).email).toMatchObject({
      provider: "off",
      smtp: null,
      tenantSmtp: true,
      logRetentionDays: 30,
    });
    expect(() => loadConfig({ ...base, SMTP_HOST: "smtp.example.com" })).toThrow(/SMTP_HOST/);
  });

  it("needs a host and From, defaults to STARTTLS on 587, and refuses plain text off loopback", () => {
    const smtp = { ...base, EMAIL_PROVIDER: "smtp", EMAIL_FROM: "ops@example.com" };
    expect(() => loadConfig(smtp)).toThrow(/SMTP_HOST/);
    expect(() => loadConfig({ ...base, EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com" })).toThrow(
      /EMAIL_FROM/,
    );
    expect(loadConfig({ ...smtp, SMTP_HOST: "smtp.example.com" }).email.smtp).toEqual({
      host: "smtp.example.com",
      port: 587,
      tls: "starttls",
      user: null,
      password: null,
    });
    expect(
      loadConfig({ ...smtp, SMTP_HOST: "smtp.example.com", SMTP_TLS: "implicit" }).email.smtp?.port,
    ).toBe(465);
    expect(() => loadConfig({ ...smtp, SMTP_HOST: "smtp.example.com", SMTP_TLS: "none" })).toThrow(
      /loopback/,
    );
    expect(loadConfig({ ...smtp, SMTP_HOST: "localhost", SMTP_TLS: "none" }).email.smtp?.tls).toBe("none");
    expect(() => loadConfig({ ...smtp, SMTP_HOST: "h.example.com", SMTP_PASSWORD: "x" })).toThrow(
      /SMTP_USER/,
    );
    expect(() =>
      loadConfig({ ...smtp, EMAIL_FROM: "Ops <ops@example.com>", SMTP_HOST: "h.example.com" }),
    ).toThrow(/EMAIL_FROM/);
    expect(loadConfig({ ...base, EMAIL_TENANT_SMTP: "off" }).email.tenantSmtp).toBe(false);
  });
});

describe("the SMTP connection", () => {
  it("gives the name it was told to, since a relay may refuse a container's own", async () => {
    const heard: string[] = [];
    const relay = createServer((socket) => {
      socket.write("220 relay.test ESMTP\r\n");
      socket.on("data", (data) => {
        heard.push(data.toString());
        socket.end("421 closing\r\n");
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
    try {
      const transport = smtpTransport({
        host: "127.0.0.1",
        port: (relay.address() as AddressInfo).port,
        tls: "none",
        user: null,
        password: null,
        clientName: "mail.fleet.test",
      });
      await expect(
        transport.send({
          from: { name: "Fleet", address: "ops@fleet.test" },
          replyTo: null,
          to: "a@b.test",
          subject: "s",
          text: "t",
          html: null,
          messageId: "<1@fleet.test>",
          headers: {},
          attachments: [],
        }),
      ).rejects.toThrow();
      expect(heard[0]).toBe("EHLO mail.fleet.test\r\n");
    } finally {
      relay.close();
    }
  });
});

describe("SMTP answers", () => {
  it("suppresses only for a refusal of the recipient, never our own sign-in", () => {
    expect(
      classifySmtpError(Object.assign(new Error("x"), { responseCode: 550, response: "550 no such user" }))
        .permanent,
    ).toBe(true);
    expect(
      classifySmtpError(Object.assign(new Error("x"), { responseCode: 535, response: "535 auth" })).permanent,
    ).toBe(false);
    expect(classifySmtpError(Object.assign(new Error("x"), { responseCode: 421 })).permanent).toBe(false);
    const permanent = (response: string) =>
      classifySmtpError(Object.assign(new Error("x"), { responseCode: 550, response })).permanent;
    expect(permanent("550-5.7.1 Invalid credentials for relay [203.0.113.9].")).toBe(false);
    expect(permanent("550 5.7.1 Mail relay denied")).toBe(false);
    expect(permanent("550 5.4.5 Daily sending limit exceeded")).toBe(false);
    expect(permanent("550 5.1.1 No such user, see 5.7.1")).toBe(true);
    expect(permanent("550 Relay not permitted")).toBe(false);
    expect(permanent("550 5.1.1 <a@b.test>: User unknown in relay recipient table")).toBe(true);
    const suppresses = (response: string) =>
      classifySmtpError(Object.assign(new Error("x"), { responseCode: 550, response })).aboutAddress;
    expect(suppresses("550 no such user")).toBe(true);
    expect(suppresses("550 5.7.1 Mail relay denied")).toBe(false);
    // A policy: failed at once, and the address may still be written to.
    expect(permanent("550 5.7.1 Message rejected as spam")).toBe(true);
    expect(suppresses("550 5.7.1 Message rejected as spam")).toBe(false);
    expect(classifySmtpError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })).message).toBe(
      "ETIMEDOUT: timeout",
    );
  });

  it("refuses a tenant SMTP host inside the network", async () => {
    await expect(resolveTenantSmtpHost("10.1.2.3")).rejects.toBeInstanceOf(SmtpTargetError);
    await expect(resolveTenantSmtpHost("localhost")).rejects.toBeInstanceOf(SmtpTargetError);
    await expect(
      resolveTenantSmtpHost("mail.example", async () => [{ address: "169.254.169.254", family: 4 }]),
    ).rejects.toThrow(/private or reserved/);
    expect(
      await resolveTenantSmtpHost("mail.example", async () => [{ address: "93.184.215.14", family: 4 }]),
    ).toBe("93.184.215.14");
  });
});

describe("logo images", () => {
  const png = (w: number, h: number) => {
    const b = Buffer.from("89504e470d0a1a0a0000000d49484452000000000000000008060000001f15c489", "hex");
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  it("reads PNG, JPEG and WebP sizes from their bytes", () => {
    expect(imageInfo(png(300, 80))).toEqual({ mediaType: "image/png", width: 300, height: 80 });
    // SOI, an APP0 segment, then SOF0 with height 50 and width 200.
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0001108003200c8030122000211010311ff",
      "hex",
    );
    expect(imageInfo(jpeg)).toEqual({ mediaType: "image/jpeg", width: 200, height: 50 });
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp.writeUIntLE(639, 24, 3);
    webp.writeUIntLE(119, 27, 3);
    expect(imageInfo(webp)).toEqual({ mediaType: "image/webp", width: 640, height: 120 });
  });
  it("refuses SVG, other files, empty, and too large", () => {
    expect(imageInfo(Buffer.from("<svg></svg>"))).toBeNull();
    expect(() => checkLogo(new Uint8Array())).toThrow(LogoRefused);
    expect(() => checkLogo(png(2000, 10))).toThrow(/1024/);
    const big = Buffer.concat([png(10, 10), Buffer.alloc(600 * 1024)]);
    expect(() => checkLogo(big)).toThrow(/512 KB/);
  });
});

describe("email markup", () => {
  it("escapes everything it is given", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    const r = renderEmail(
      { name: "<Acme>", replyTo: null, mainColor: null, menuColor: null, logo: null },
      {
        heading: "Hi <there>",
        paragraphs: ["a & b"],
        action: { label: "Open", url: 'https://x.example/t/"q' },
        footer: ["stop"],
      },
    );
    expect(r.html).toContain("&lt;Acme&gt;");
    expect(r.html).toContain("a &amp; b");
    expect(r.html).toContain("https://x.example/t/&quot;q");
    expect(r.html).not.toContain("<Acme>");
    expect(r.text).toContain('Open: https://x.example/t/"q');
    expect(r.usesLogo).toBe(false);
  });

  it("is in the company's palette", () => {
    const drawn = (mainColor: string | null, menuColor: string | null = null) =>
      renderEmail(
        { name: "Acme", replyTo: null, mainColor, menuColor, logo: null },
        { heading: "Hi", paragraphs: [], action: { label: "Open", url: "https://x.example" }, footer: [] },
      ).html;
    expect(drawn(null)).toContain("background:#1f5fbf;color:#ffffff");
    // A color too pale for a button: a shade of it, with words that can be read.
    const { accent, onAccent } = paletteOf("#ffc20e").light;
    expect(onAccent).toBe("#000000");
    expect(drawn("#ffc20e")).toContain(`background:${accent};color:${onAccent}`);
  });
});
