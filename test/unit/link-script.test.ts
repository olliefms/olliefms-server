import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { LINK_SCRIPT } from "../../src/idp/assets.js";

// The one-time link pages' script, run against a minimal page: the elements
// it reads, a location with or without the fragment, and a fetch that
// records what it was asked. No browser.

const TOKEN = "A".repeat(43);
const OTHER = "B".repeat(43);

type El = {
  id: string;
  hidden: boolean;
  disabled: boolean;
  value: string;
  textContent: string;
  listeners: Record<string, Array<(event: { preventDefault(): void }) => void>>;
  addEventListener(type: string, fn: (event: { preventDefault(): void }) => void): void;
};

const element = (id: string, over: Partial<El> = {}): El => {
  const el: El = {
    id,
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    listeners: {},
    addEventListener(type, fn) {
      el.listeners[type] = [...(el.listeners[type] ?? []), fn];
    },
    ...over,
  };
  return el;
};

function page(input: {
  hash: string;
  prefilled: string;
  kind: "enrol" | "reset";
  answer?: { status: number };
}) {
  const tokenField = element("token", { value: input.prefilled });
  const csrf = element("csrf", { value: "csrf-token" });
  const els: Record<string, El> = {
    "link-missing": element("link-missing", { hidden: true }),
    "link-account": element("link-account", { hidden: true }),
  };
  if (input.kind === "enrol") {
    els["enrol-button"] = element("enrol-button", { hidden: true });
    els["enrol-status"] = element("enrol-status");
  } else {
    els["reset-submit"] = element("reset-submit", { disabled: true });
  }
  const formId = input.kind === "enrol" ? "enrol-form" : "reset-form";
  const form = Object.assign(element(formId), {
    elements: {
      namedItem: (name: string) => (name === "csrf" ? csrf : name === "token" ? tokenField : null),
    },
  });
  els[formId] = form as El;
  const fetched: Array<{ url: string; body: string }> = [];
  const replaced: string[] = [];
  const context = {
    window: {
      location: { hash: input.hash, pathname: "/idp/account/x" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
      PublicKeyCredential: () => {},
    },
    document: {
      getElementById: (id: string) => els[id] ?? null,
      querySelectorAll: (selector: string) => (selector === 'input[name="token"]' ? [tokenField] : []),
    },
    navigator: { credentials: { create: () => new Promise(() => {}) } },
    URLSearchParams,
    fetch: (url: string, init: { body: string }) => {
      fetched.push({ url, body: init.body });
      if (input.answer) {
        const status = input.answer.status;
        return Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve({}) });
      }
      return new Promise(() => {});
    },
  };
  runInNewContext(LINK_SCRIPT, context);
  return { els, tokenField, fetched, replaced, form: form as El };
}

describe("the link pages' script", () => {
  it("takes the token from the fragment and clears it from the address bar", () => {
    const { els, tokenField, replaced } = page({ hash: `#${TOKEN}`, prefilled: "", kind: "enrol" });
    expect(tokenField.value).toBe(TOKEN);
    expect(replaced).toEqual(["/idp/account/x"]);
    expect(els["enrol-button"]?.hidden).toBe(false);
    expect(els["link-missing"]?.hidden).toBe(true);
  });

  it("uses the token the server put back on a page redrawn after a mistake", () => {
    const { els, tokenField, fetched } = page({ hash: "", prefilled: TOKEN, kind: "enrol" });
    expect(els["link-missing"]?.hidden).toBe(true);
    expect(els["enrol-button"]?.hidden).toBe(false);
    expect(tokenField.value).toBe(TOKEN);
    for (const click of els["enrol-button"]?.listeners.click ?? []) click({ preventDefault() {} });
    expect(fetched).toHaveLength(1);
    expect(new URLSearchParams(fetched[0]?.body).get("token")).toBe(TOKEN);
  });

  it("prefers a valid fragment to the prefilled token", () => {
    const { tokenField } = page({ hash: `#${OTHER}`, prefilled: TOKEN, kind: "enrol" });
    expect(tokenField.value).toBe(OTHER);
  });

  it("says the page must be opened from the link only when neither is valid", () => {
    const { els } = page({ hash: "#short", prefilled: "not-a-token", kind: "enrol" });
    expect(els["link-missing"]?.hidden).toBe(false);
    expect(els["enrol-button"]?.hidden).toBe(true);
  });

  it("lets the reset form submit only with a token", () => {
    const missing = page({ hash: "", prefilled: "", kind: "reset" });
    expect(missing.els["link-missing"]?.hidden).toBe(false);
    expect(missing.els["reset-submit"]?.disabled).toBe(true);
    let prevented = false;
    for (const submit of missing.form.listeners.submit ?? []) {
      submit({
        preventDefault() {
          prevented = true;
        },
      });
    }
    expect(prevented).toBe(true);
    const ready = page({ hash: "", prefilled: TOKEN, kind: "reset" });
    expect(ready.els["link-missing"]?.hidden).toBe(true);
    expect(ready.els["reset-submit"]?.disabled).toBe(false);
  });

  it("says the network is rate limited when the server answers 429", async () => {
    const LIMITED = "Too many requests from your network. Wait a minute and try again.";
    const enrol = page({ hash: `#${TOKEN}`, prefilled: "", kind: "enrol", answer: { status: 429 } });
    for (const click of enrol.els["enrol-button"]?.listeners.click ?? []) click({ preventDefault() {} });
    const reset = page({ hash: `#${TOKEN}`, prefilled: "", kind: "reset", answer: { status: 429 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(enrol.els["enrol-status"]?.textContent).toBe(LIMITED);
    expect(reset.els["link-account"]?.textContent).toBe(LIMITED);
    expect(reset.els["link-account"]?.hidden).toBe(false);
    // Any other refusal keeps the usual text.
    const other = page({ hash: `#${TOKEN}`, prefilled: "", kind: "enrol", answer: { status: 400 } });
    for (const click of other.els["enrol-button"]?.listeners.click ?? []) click({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(other.els["enrol-status"]?.textContent).toBe("The passkey was not created. Try again.");
  });
});
