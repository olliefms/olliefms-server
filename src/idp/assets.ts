// The IdP pages' only script and stylesheet, served from /idp/assets with the
// pages' CSP. Kept as strings so the build ships them with the code.

// Passkey sign-in, no framework. It asks the server for a challenge (with the
// page's CSRF token), lets the browser's authenticator answer it, and submits
// the answer in the page's own passkey form, so the server answers the form
// post with a redirect as for a password. Without script the button stays
// hidden and the password form (when offered) still works.
export const PASSKEY_SCRIPT = `"use strict";
(function () {
  var form = document.getElementById("passkey-form");
  var button = document.getElementById("passkey-button");
  var status = document.getElementById("passkey-status");
  if (!form || !button || !window.PublicKeyCredential || !navigator.credentials) return;
  button.hidden = false;
  function fromB64u(text) {
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var raw = atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function toB64u(buffer) {
    var bytes = new Uint8Array(buffer);
    var raw = "";
    for (var i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    return btoa(raw).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  button.addEventListener("click", function () {
    button.disabled = true;
    status.textContent = "";
    var body = new URLSearchParams();
    body.set("csrf", form.elements.namedItem("csrf").value);
    fetch("/idp/sign-in/passkey-options", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    })
      .then(function (res) {
        if (res.status === 429) throw new Error("limited");
        if (!res.ok) throw new Error("options");
        return res.json();
      })
      .then(function (options) {
        return navigator.credentials.get({
          publicKey: {
            challenge: fromB64u(options.challenge),
            rpId: options.rpId,
            timeout: options.timeout,
            userVerification: "required",
            allowCredentials: [],
          },
        });
      })
      .then(function (credential) {
        var r = credential.response;
        var answer = {
          id: credential.id,
          rawId: toB64u(credential.rawId),
          type: credential.type,
          clientExtensionResults: credential.getClientExtensionResults(),
          response: {
            clientDataJSON: toB64u(r.clientDataJSON),
            authenticatorData: toB64u(r.authenticatorData),
            signature: toB64u(r.signature),
          },
        };
        if (r.userHandle) answer.response.userHandle = toB64u(r.userHandle);
        form.elements.namedItem("passkey_response").value = JSON.stringify(answer);
        form.submit();
      })
      .catch(function (err) {
        button.disabled = false;
        status.textContent =
          err && err.message === "limited"
            ? "Too many requests from your network. Wait a minute and try again."
            : "Passkey sign-in did not complete. Try again.";
      });
  });
})();
`;

// OllieFMS's own mark, for a server that has set no logo.
export const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path fill="#0d3b30" d="M0 0h512v512H0z"/><circle cx="256" cy="256" r="112" fill="none" stroke="#fff" stroke-width="52"/><path stroke="#5cc3a6" stroke-width="52" stroke-linecap="round" d="M300 300l76 76"/></svg>`;

// The app's own signed-out page and colours (olliefms-app, src/theme/builtin.ts
// and .outside in src/styles.css), so signing in looks like part of it: change
// both. A company's color comes over these from its own sheet (company.ts).
export const PAGE_STYLE = `:root {
  color-scheme: light dark;
  --background: #f1f5f3; --surface: #ffffff; --text: #17211f; --muted: #55635f;
  --border: #dce4e1; --control: #7d8f89; --accent: #0e5a47; --on-accent: #ffffff;
  --danger: #a02a10; --danger-soft: #fbe5de; --warning: #754800; --warning-soft: #fbebc6;
  --band: #0d3b30; --edge: transparent; --focus: var(--accent);
  font: 100%/1.5 system-ui, sans-serif;
  color: var(--text);
  background: var(--background);
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #101715; --surface: #18211e; --text: #edf3f1; --muted: #a5b5b0;
    --border: #2c3935; --control: #6e827b; --accent: #5cc3a6; --on-accent: #06231b;
    --danger: #ffb3a1; --danger-soft: #4a2018; --warning: #ffd48a; --warning-soft: #43320f;
    --band: #1d3a32;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; padding: min(14vh, 8rem) 1rem 1rem; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; align-items: center; gap: 1rem; background: linear-gradient(var(--band), var(--band)) top / 100% calc(min(14vh, 8rem) + 5.5rem) no-repeat; }
main { width: 100%; max-width: 25rem; padding: 2rem; background: var(--surface); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 12px 32px rgb(0 0 0 / 0.14); overflow-wrap: anywhere; }
header { display: flex; flex-direction: column; align-items: center; gap: 0.75rem; margin-bottom: 1.5rem; text-align: center; }
.logo { max-height: 5rem; max-width: 100%; }
.mark { width: 3.5rem; height: 3.5rem; border-radius: 14px; }
.instance { margin: 0; font-size: 1.25rem; font-weight: 700; line-height: 1.3; }
h1 { margin: 0 0 0.5rem; font-size: 1.1rem; line-height: 1.3; }
p { margin: 0 0 0.75rem; }
a { color: inherit; }
label { display: block; margin: 1rem 0 0.25rem; font-weight: 600; }
input[type="text"], input[type="password"] { width: 100%; min-height: 2.75rem; padding: 0.5rem 0.75rem; font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--control); border-radius: 10px; }
button { width: 100%; min-height: 2.75rem; margin-top: 1.25rem; padding: 0.5rem 1.1rem; font: inherit; font-weight: 600; color: var(--on-accent); background: var(--accent); border: 1px solid var(--edge); border-radius: 10px; cursor: pointer; }
a.button { display: block; margin-top: 1.25rem; padding: 0.6rem 1.1rem; font-weight: 600; text-align: center; text-decoration: none; color: var(--on-accent); background: var(--accent); border: 1px solid var(--edge); border-radius: 10px; }
a.button.quiet { margin-top: 0.75rem; color: var(--text); background: var(--surface); border-color: var(--control); }
a.button ~ .reference { margin-top: 1.25rem; }
button:disabled { opacity: 0.7; cursor: default; }
form + #passkey-form button, button[value="deny"] { color: var(--text); background: var(--surface); border-color: var(--control); }
form + #passkey-form button { margin-top: 0.75rem; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
[role="status"] { margin: 0.75rem 0 0; }
[role="status"]:empty { margin: 0; }
.error, .notice { padding: 0.75rem; border-radius: 7px; }
.error { color: var(--danger); background: var(--danger-soft); }
.notice { color: var(--warning); background: var(--warning-soft); }
.roles button { margin-top: 0.75rem; }
.roles small { display: block; font-weight: 400; }
.roles + .reference, details + .reference { margin-top: 1rem; }
details { margin-top: 1rem; }
summary { cursor: pointer; }
.reference { font-size: 0.85rem; color: var(--muted); }
ul { margin: 0 0 0.75rem; padding-left: 1.2rem; }
details { margin-bottom: 0.75rem; }
summary { padding: 0.25rem 0; color: var(--muted); cursor: pointer; }
.scopes { max-height: 40vh; margin-top: 0.5rem; padding: 0.75rem; overflow-y: auto; font-size: 0.9rem; border: 1px solid var(--border); border-radius: 7px; }
.scopes li { margin-bottom: 0.4rem; }
.scopes code { font-size: 0.8rem; color: var(--muted); }
ul.far { font-weight: 600; }
p:has(+ ul.far) { margin-bottom: 0.25rem; }
/* The consent page: Allow and Deny stay in view, however long the rest is. */
.consent { position: sticky; bottom: 0; margin: 0 -1rem -1rem; padding: 0.75rem 1rem 1rem; background: var(--surface); border-top: 1px solid var(--border); border-radius: 0 0 14px 14px; }
.consent button { margin-top: 0; }
html:has(.consent) { scroll-padding-bottom: 6rem; }
@media (max-width: 30rem) {
  body:has(.consent) { padding-top: 1rem; }
  main:has(.consent) { padding: 1.25rem; }
  main:has(.consent) header { margin-bottom: 1rem; }
  main:has(.consent) header:has(.mark) { flex-direction: row; justify-content: center; }
  main:has(.consent) .mark { width: 2.5rem; height: 2.5rem; }
  main:has(.consent) .logo { max-height: 3.5rem; }
}
.actions { display: flex; gap: 0.75rem; }
footer { font-size: 0.85rem; color: var(--muted); }
/* Logos are made for white, as the tracking page and email show them. */
@media (prefers-color-scheme: dark) { .logo { padding: 0.75rem; background: #ffffff; border-radius: 10px; } }
@media (forced-colors: active) { button, a.button { border-color: ButtonText; } }
`;

// The one-time link pages' script (src/idp/linkPages.ts). The link's token is
// in the URL's fragment, which the browser never sends: this moves it into
// the page's hidden token fields and takes it out of the address bar and the
// history entry. A page the server drew again after a mistake has no fragment
// any more; the server put the token back in the hidden field, and that is
// used instead. Only when neither is a token does the page say it must be
// opened from the link, and the reset form then cannot be submitted. On the
// reset page it asks the server which account the link is for; on the
// enrolment page it asks for registration options (with the page's CSRF token
// and the link's token), names the account they are for, lets the
// authenticator create a passkey, and submits the answer in the page's own
// form. Without script nothing can be submitted. Text goes in as text only.
export const LINK_SCRIPT = `"use strict";
(function () {
  var shape = /^[A-Za-z0-9_-]{43}$/;
  var token = window.location.hash.slice(1);
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  var fields = document.querySelectorAll('input[name="token"]');
  if (!shape.test(token)) token = fields.length ? fields[0].value : "";
  var missing = document.getElementById("link-missing");
  var account = document.getElementById("link-account");
  var reset = document.getElementById("reset-form");
  var submit = document.getElementById("reset-submit");
  if (!shape.test(token)) {
    if (missing) missing.hidden = false;
    if (submit) submit.disabled = true;
    if (reset) {
      reset.addEventListener("submit", function (event) {
        event.preventDefault();
      });
    }
    return;
  }
  for (var i = 0; i < fields.length; i++) fields[i].value = token;
  function name(text) {
    if (!account || typeof text !== "string" || !text) return;
    account.textContent = "For the account " + text;
    account.hidden = false;
  }
  function request(path, form) {
    var body = new URLSearchParams();
    body.set("csrf", form.elements.namedItem("csrf").value);
    body.set("token", token);
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }).then(function (res) {
      if (res.status === 429) throw new Error("limited");
      if (!res.ok) throw new Error("refused");
      return res.json();
    });
  }
  var limited = "Too many requests from your network. Wait a minute and try again.";
  function isLimited(err) {
    return Boolean(err && err.message === "limited");
  }
  if (reset) {
    if (submit) submit.disabled = false;
    request("/idp/account/reset/account", reset)
      .then(function (a) {
        name(a.username);
      })
      .catch(function (err) {
        if (!isLimited(err) || !account) return;
        account.textContent = limited;
        account.hidden = false;
      });
    return;
  }
  var form = document.getElementById("enrol-form");
  var button = document.getElementById("enrol-button");
  var status = document.getElementById("enrol-status");
  if (!form || !button || !status) return;
  if (!window.PublicKeyCredential || !navigator.credentials) {
    status.textContent = "This browser cannot create a passkey.";
    return;
  }
  button.hidden = false;
  function fromB64u(text) {
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var raw = atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function toB64u(buffer) {
    var bytes = new Uint8Array(buffer);
    var raw = "";
    for (var i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    return btoa(raw).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  button.addEventListener("click", function () {
    button.disabled = true;
    status.textContent = "";
    request("/idp/account/enrol/options", form)
      .then(function (o) {
        name(o.user && o.user.name);
        return navigator.credentials.create({
          publicKey: {
            challenge: fromB64u(o.challenge),
            rp: o.rp,
            user: { id: fromB64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
            pubKeyCredParams: o.pubKeyCredParams,
            timeout: o.timeout,
            attestation: o.attestation,
            authenticatorSelection: o.authenticatorSelection,
            excludeCredentials: (o.excludeCredentials || []).map(function (c) {
              return { id: fromB64u(c.id), type: c.type, transports: c.transports };
            }),
          },
        });
      })
      .then(function (credential) {
        var r = credential.response;
        var answer = {
          id: credential.id,
          rawId: toB64u(credential.rawId),
          type: credential.type,
          clientExtensionResults: credential.getClientExtensionResults ? credential.getClientExtensionResults() : {},
          response: {
            clientDataJSON: toB64u(r.clientDataJSON),
            attestationObject: toB64u(r.attestationObject),
            transports: r.getTransports ? r.getTransports() : [],
          },
        };
        if (credential.authenticatorAttachment) answer.authenticatorAttachment = credential.authenticatorAttachment;
        form.elements.namedItem("passkey_response").value = JSON.stringify(answer);
        form.submit();
      })
      .catch(function (err) {
        button.disabled = false;
        status.textContent = isLimited(err) ? limited : "The passkey was not created. Try again.";
      });
  });
})();
`;
