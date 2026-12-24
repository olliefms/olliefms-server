import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clientNetwork,
  normalizeAddress,
  parseCidr,
  resolveClientAddress,
  setClientAddressWarner,
  trustedProxySet,
} from "../../src/core/http/clientAddress.js";
import { signInKeys } from "../../src/idp/accountLimit.js";
import { LOGO_MAX_BYTES, loadLogo, sniffImage } from "../../src/idp/branding.js";
import { colorStyle, wordsOn } from "../../src/idp/company.js";
import { Csrf, originAllowed } from "../../src/idp/csrf.js";
import { errorCodeOf } from "../../src/idp/errors.js";
import { escapeHtml, html, leavingPage } from "../../src/idp/html.js";

describe("a company's color", () => {
  it("carries words that can be read, on any color", () => {
    expect(wordsOn("#0a7b55")).toBe("#ffffff");
    expect(wordsOn("#ffd400")).toBe("#000000");
    expect(wordsOn("#ffffff")).toBe("#000000");
    const light = (hex: string) =>
      [1, 3, 5]
        .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, i) => sum + c * ([0.2126, 0.7152, 0.0722][i] as number), 0);
    for (let n = 0; n < 16 ** 3; n++) {
      const color = `#${n.toString(16).padStart(3, "0").replace(/./g, "$&$&")}`;
      const [a, b] = [light(color), light(wordsOn(color))];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < 4.5) expect.fail(`${color} ${ratio}`);
    }
  });

  it("makes a stylesheet of a color and of nothing else", () => {
    expect(colorStyle("0a7b55.css")).toContain("--band: #0a7b55; --accent: #0a7b55; --on-accent: #ffffff;");
    expect(colorStyle("0a7b55-1d2f66.css")).toContain("--band: #1d2f66; --accent: #0a7b55;");
    for (const file of [
      "0a7b55",
      "0A7B55.css",
      "red.css",
      "0a7b5.css",
      "0a7b55;}*{.css",
      "0a7b55.css.css",
      "0a7b55-.css",
      "0a7b55-1d2f66-1d2f66.css",
      "",
    ])
      expect(colorStyle(file), file).toBeNull();
  });
});

describe("the client address", () => {
  const none = trustedProxySet([]);
  const proxy = trustedProxySet(["10.0.0.0/8", "::1/128"]);

  it.each([
    // [peer, X-Forwarded-For, trusted, client]
    ["203.0.113.5", [], none, "203.0.113.5"],
    // An untrusted peer's X-Forwarded-For is ignored, whatever it says.
    ["203.0.113.5", ["198.51.100.1"], none, "203.0.113.5"],
    ["203.0.113.5", ["198.51.100.1"], proxy, "203.0.113.5"],
    // A trusted peer: right to left, the first untrusted hop.
    ["10.0.0.1", ["198.51.100.1"], proxy, "198.51.100.1"],
    ["10.0.0.1", ["192.0.2.66, 198.51.100.1, 10.0.0.9"], proxy, "198.51.100.1"],
    ["10.0.0.1", ["192.0.2.66", "198.51.100.1"], proxy, "198.51.100.1"],
    // A malformed hop stops the walk at the last trusted one.
    ["10.0.0.1", ["198.51.100.1, garbage"], proxy, "10.0.0.1"],
    ["10.0.0.1", ["198.51.100.1, unknown, 10.0.0.2"], proxy, "10.0.0.2"],
    // Every hop trusted: the leftmost.
    ["10.0.0.1", ["10.0.0.7"], proxy, "10.0.0.7"],
    // IPv4-mapped IPv6 is the IPv4 address.
    ["::ffff:203.0.113.5", [], none, "203.0.113.5"],
    ["2001:db8::1", [], none, "2001:db8:0:0:0:0:0:1"],
  ] as const)("peer %s with %j", (peer, xff, trusted, client) => {
    expect(resolveClientAddress(peer, xff, trusted)).toBe(client);
  });

  it("is unusable without a peer, or on loopback (a local proxy nobody trusts, or a dev run)", () => {
    expect(resolveClientAddress(undefined, [], none)).toBeNull();
    expect(resolveClientAddress("127.0.0.1", ["203.0.113.5"], none)).toBeNull();
    expect(resolveClientAddress("::1", [], none)).toBeNull();
    expect(resolveClientAddress("::ffff:127.0.0.1", [], none)).toBeNull();
    // A trusted loopback proxy: the client behind it.
    expect(resolveClientAddress("::1", ["203.0.113.5"], proxy)).toBe("203.0.113.5");
  });

  it("is counted in its /24 or /56", () => {
    expect(clientNetwork("203.0.113.77")).toBe("203.0.113.0/24");
    expect(clientNetwork("2001:db8:aa:bb:1:2:3:4")).toBe("2001:db8:aa:0::/56");
    expect(clientNetwork("2001:db8:aa:12ff:1:2:3:4")).toBe("2001:db8:aa:1200::/56");
    // Two /64s of one /56 are one network.
    expect(clientNetwork("2001:db8:aa:1201::1")).toBe(clientNetwork("2001:db8:aa:12fe::1"));
    expect(clientNetwork("2001:db8::1")).toBe("2001:db8:0:0::/56");
    // A Tailscale device is counted alone, not with its whole tailnet.
    expect(clientNetwork("fd7a:115c:a1e0::1")).toBe("fd7a:115c:a1e0:0:0:0:0:1/128");
    expect(clientNetwork("fd7a:115c:a1e0::2")).not.toBe(clientNetwork("fd7a:115c:a1e0::1"));
    expect(clientNetwork("fd7a:115c:a1e1::1")).toBe("fd7a:115c:a1e1:0::/56");
    expect(normalizeAddress("[2001:DB8::1]")).toBe("2001:db8:0:0:0:0:0:1");
    expect(normalizeAddress("fe80::1%eth0")).toBe("fe80:0:0:0:0:0:0:1");
  });

  it("reads hops with a port, and IPv4 written as IPv6 in any form, as the IPv4 address", () => {
    expect(normalizeAddress("203.0.113.9:443")).toBe("203.0.113.9");
    expect(normalizeAddress("[2001:db8::1]:8443")).toBe("2001:db8:0:0:0:0:0:1");
    expect(normalizeAddress("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(normalizeAddress("0:0:0:0:0:ffff:cb00:7109")).toBe("203.0.113.9");
    expect(normalizeAddress("::cb00:7109")).toBe("203.0.113.9");
    expect(normalizeAddress("::203.0.113.9")).toBe("203.0.113.9");
    expect(normalizeAddress("[::ffff:203.0.113.9]:80")).toBe("203.0.113.9");
    // ::1 and :: are IPv6 themselves, not IPv4-compatible addresses.
    expect(normalizeAddress("::1")).toBe("0:0:0:0:0:0:0:1");
    expect(normalizeAddress("::")).toBe("0:0:0:0:0:0:0:0");
    for (const bad of ["203.0.113.9:", "203.0.113.9:99999", "[2001:db8::1", "2001:db8::1:80x"])
      expect(normalizeAddress(bad), bad).toBeNull();
    const proxy = trustedProxySet(["10.0.0.0/8"]);
    expect(resolveClientAddress("10.0.0.1", ["198.51.100.1:5555"], proxy)).toBe("198.51.100.1");
    expect(resolveClientAddress("10.0.0.1", ["[2001:db8::7]:5555"], proxy)).toBe("2001:db8:0:0:0:0:0:7");
    // Hex-mapped loopback is loopback: no usable address.
    expect(resolveClientAddress("::ffff:7f00:1", [], trustedProxySet([]))).toBeNull();
    expect(trustedProxySet(["203.0.113.0/24"]).contains("::ffff:cb00:7109")).toBe(true);
  });

  it("warns once per process about X-Forwarded-For from an untrusted private peer, and about an unreadable hop", () => {
    const warnings: string[] = [];
    setClientAddressWarner((message) => warnings.push(message));
    try {
      const none = trustedProxySet([]);
      const proxy = trustedProxySet(["10.0.0.0/8"]);
      // A public peer, or no header: nothing to say. (A loopback peer has a
      // warning of its own: test/unit/limit-warnings.test.ts.)
      resolveClientAddress("203.0.113.5", ["198.51.100.1"], none);
      resolveClientAddress("172.18.0.1", [], none);
      expect(warnings).toEqual([]);
      // A private peer that is not trusted sends the header: a proxy nobody listed.
      resolveClientAddress("172.18.0.1", ["198.51.100.1"], none);
      resolveClientAddress("192.168.1.9", ["198.51.100.1"], none);
      resolveClientAddress("fd00::1", ["198.51.100.1"], none);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/TRUSTED_PROXIES/);
      // A trusted peer's hop that cannot be read.
      resolveClientAddress("10.0.0.1", ["198.51.100.1, garbage"], proxy);
      resolveClientAddress("10.0.0.1", ["nonsense"], proxy);
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toMatch(/X-Forwarded-For/);
    } finally {
      setClientAddressWarner(undefined);
    }
  });

  it("parses TRUSTED_PROXIES entries", () => {
    expect(parseCidr("10.0.0.0/8")).toEqual({ family: "ipv4", address: "10.0.0.0", prefix: 8 });
    expect(parseCidr("::1")).toEqual({ family: "ipv6", address: "::1", prefix: 128 });
    for (const bad of ["10.0.0.0/33", "10.0.0.0/", "x/8", "10.0.0.0/-1", ""])
      expect(parseCidr(bad)).toBeNull();
  });

  it("keys the limiter on (identifier, network), and on the identifier alone without one", () => {
    expect(signInKeys("name:alice", "203.0.113.0/24")).toEqual({
      failure: "name:alice net:203.0.113.0/24",
      pace: "pace:name:alice",
    });
    expect(signInKeys("name:alice", null)).toEqual({ failure: "name:alice", pace: null });
  });
});

describe("the html tag", () => {
  it("escapes every interpolated value, arrays included, but not its own output", () => {
    const evil = `<script>alert("x")</script>'&\``;
    const out = html`<p title="${evil}">${evil}${[evil, html`<b>ok</b>`]}</p>`.text;
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;&#96;");
    expect(out).toContain("<b>ok</b>");
    expect(escapeHtml(`"'<>&`)).toBe("&quot;&#39;&lt;&gt;&amp;");
  });

  it("leaves for a client by a page, whose address cannot break out of it", async () => {
    const to = `https://app.example.com/cb?code=a&state=${encodeURIComponent('"><script>')};'x`;
    const res = leavingPage(
      { instanceName: "Fleet", hasLogo: false, company: null, apps: { office: null, driver: null } },
      to,
      ["a=1", "b=2"],
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self';");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    const page = await res.text();
    const address = escapeHtml(new URL(to).href);
    expect(page).toContain(`<meta http-equiv="refresh" content="0;url=${address}">`);
    expect(page).toContain(`<a href="${address}">Continue</a>`);
    expect(page).not.toContain("<script>");
  });
});

describe("CSRF", () => {
  const csrf = new Csrf("s".repeat(40));

  it("accepts the token for its own cookie value, session and subject only", () => {
    const value = Csrf.newCookieValue();
    expect(csrf.checkPreSession(value, csrf.preSessionToken(value))).toBe(true);
    expect(csrf.checkPreSession(Csrf.newCookieValue(), csrf.preSessionToken(value))).toBe(false);
    expect(csrf.checkPreSession(undefined, csrf.preSessionToken(value))).toBe(false);
    expect(csrf.checkPreSession(value, null)).toBe(false);
    expect(new Csrf("o".repeat(40)).checkPreSession(value, csrf.preSessionToken(value))).toBe(false);
    const token = csrf.sessionToken("consent", "session-1", "sig-1");
    expect(csrf.checkSession("consent", "session-1", "sig-1", token)).toBe(true);
    expect(csrf.checkSession("consent", "session-2", "sig-1", token)).toBe(false);
    expect(csrf.checkSession("consent", "session-1", "sig-2", token)).toBe(false);
    expect(csrf.checkSession("logout", "session-1", "sig-1", token)).toBe(false);
  });

  it("requires Origin to be the issuer's, never missing or null", () => {
    const at = (origin?: string) => new Headers(origin === undefined ? {} : { origin });
    expect(originAllowed(at("https://fleet.example.com"), "https://fleet.example.com")).toBe(true);
    expect(originAllowed(at(), "https://fleet.example.com")).toBe(false);
    expect(originAllowed(at("null"), "https://fleet.example.com")).toBe(false);
    expect(originAllowed(at("https://evil.example"), "https://fleet.example.com")).toBe(false);
  });
});

describe("the error page codes", () => {
  it("are a fixed list; anything else is invalid_request", () => {
    expect(errorCodeOf("client_disabled")).toBe("client_disabled");
    expect(errorCodeOf("unsupported_response_type")).toBe("unsupported_request");
    expect(errorCodeOf("<script>")).toBe("invalid_request");
    expect(errorCodeOf("toString")).toBe("invalid_request");
    expect(errorCodeOf(undefined)).toBe("invalid_request");
  });
});

describe("the logo", () => {
  const dir = mkdtempSync(join(tmpdir(), "idp-logo-"));
  const file = (name: string, bytes: Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  const idp = (logoFile: string | null) => ({
    issuer: "https://fleet.example.com/idp",
    signingAlg: "RS256" as const,
    accessTokenTtlSeconds: 900,
    clientsFile: null,
    tenantClientsFile: null,
    instanceName: "x",
    logoFile,
    bootstrapOwner: null,
    dcr: null,
    cimd: null,
    companySignInCidrs: [],
  });
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(16),
  ]);

  it("is typed from its bytes: PNG, JPEG or WebP", () => {
    expect(sniffImage(png)).toBe("image/png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  });

  it("is read at boot, and a bad one fails it", () => {
    expect(loadLogo(idp(null))).toBeNull();
    expect(loadLogo(idp(file("ok.png", png)))?.contentType).toBe("image/png");
    expect(() => loadLogo(idp(file("x.svg", Buffer.from("<svg/>"))))).toThrow(/IDP_LOGO_FILE: must be a PNG/);
    const big = Buffer.concat([png, Buffer.alloc(LOGO_MAX_BYTES)]);
    expect(() => loadLogo(idp(file("big.png", big)))).toThrow(/IDP_LOGO_FILE: must be at most 256 KiB/);
    expect(() => loadLogo(idp(join(dir, "missing.png")))).toThrow(/IDP_LOGO_FILE: the file cannot be read/);
  });
});
