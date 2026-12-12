import { describe, expect, it } from "vitest";
import { pushEndpointAllowed } from "../../src/push/keys.js";
import { newSecret, sign, signatureHeader, verify } from "../../src/webhooks/sign.js";
import { addressAllowed, parseTarget, resolveTarget, WebhookTargetError } from "../../src/webhooks/ssrf.js";

const STRICT = { allowHttp: false, allowedCidrs: [] as string[] };

describe("webhook signatures (Standard Webhooks)", () => {
  it("matches the specification's example", () => {
    // From the Standard Webhooks reference libraries' tests.
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
    const body = '{"test": 2432232314}';
    expect(sign(secret, id, 1614265330, body)).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("verifies with either secret while a rotated one still signs", () => {
    const old = newSecret();
    const fresh = newSecret();
    expect(fresh).toMatch(/^whsec_[A-Za-z0-9+/=]{32}$/);
    const header = signatureHeader([fresh, old], "ntf_1", 100, "{}");
    expect(header.split(" ")).toHaveLength(2);
    expect(verify(fresh, "ntf_1", 100, "{}", header)).toBe(true);
    expect(verify(old, "ntf_1", 100, "{}", header)).toBe(true);
    expect(verify(newSecret(), "ntf_1", 100, "{}", header)).toBe(false);
    // Any change to the id, time or body breaks it.
    expect(verify(fresh, "ntf_2", 100, "{}", header)).toBe(false);
    expect(verify(fresh, "ntf_1", 101, "{}", header)).toBe(false);
    expect(verify(fresh, "ntf_1", 100, "{ }", header)).toBe(false);
  });
});

describe("webhook target guard", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
  ])("refuses %s", (address) => {
    expect(addressAllowed(address)).toBe(false);
  });

  it.each(["93.184.215.14", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (address) => {
    expect(addressAllowed(address)).toBe(true);
  });

  it("lets an operator open a private range", () => {
    expect(addressAllowed("10.20.0.5", ["10.20.0.0/16"])).toBe(true);
    expect(addressAllowed("10.21.0.5", ["10.20.0.0/16"])).toBe(false);
  });

  it("holds the URL to https, with no credentials or fragment", () => {
    expect(() => parseTarget("http://93.184.215.14/hook", STRICT)).toThrow(WebhookTargetError);
    expect(parseTarget("http://93.184.215.14/hook", { ...STRICT, allowHttp: true }).protocol).toBe("http:");
    expect(() => parseTarget("https://u:p@93.184.215.14/", STRICT)).toThrow(/user name/);
    expect(() => parseTarget("https://93.184.215.14/#x", STRICT)).toThrow(/fragment/);
    expect(() => parseTarget("ftp://93.184.215.14/", STRICT)).toThrow(WebhookTargetError);
    expect(() => parseTarget("not a url", STRICT)).toThrow(/not a URL/);
  });

  it("checks every address a name resolves to, and pins the first", async () => {
    const resolver = (addresses: string[]) => async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    const ok = await resolveTarget("https://hooks.example.com/x", STRICT, resolver(["93.184.215.14"]));
    expect(ok.address).toBe("93.184.215.14");
    expect(ok.family).toBe(4);
    await expect(
      resolveTarget("https://hooks.example.com/x", STRICT, resolver(["93.184.215.14", "10.0.0.1"])),
    ).rejects.toThrow(/private or reserved/);
    await expect(resolveTarget("https://hooks.example.com/x", STRICT, resolver([]))).rejects.toThrow(
      /did not resolve/,
    );
    await expect(
      resolveTarget("https://hooks.example.com/x", STRICT, async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow(/did not resolve/);
    await expect(resolveTarget("https://localhost/x", STRICT, resolver(["93.184.215.14"]))).rejects.toThrow(
      /local host/,
    );
    await expect(resolveTarget("https://[::ffff:127.0.0.1]/x", STRICT)).rejects.toThrow(
      /private or reserved/,
    );
    await expect(resolveTarget("https://169.254.169.254/latest", STRICT)).rejects.toThrow(WebhookTargetError);
  });
});

describe("push endpoint hosts", () => {
  const hosts = ["fcm.googleapis.com", "*.push.apple.com"];
  it("allows the listed push services over https only", () => {
    expect(pushEndpointAllowed("https://fcm.googleapis.com/fcm/send/abc", hosts)).toBe(true);
    expect(pushEndpointAllowed("https://web.push.apple.com/abc", hosts)).toBe(true);
    expect(pushEndpointAllowed("http://fcm.googleapis.com/fcm/send/abc", hosts)).toBe(false);
    expect(pushEndpointAllowed("https://push.apple.com.evil.test/abc", hosts)).toBe(false);
    expect(pushEndpointAllowed("https://169.254.169.254/", hosts)).toBe(false);
    expect(pushEndpointAllowed("nonsense", hosts)).toBe(false);
  });
});
