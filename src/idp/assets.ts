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

export const PAGE_STYLE = `:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; display: flex; justify-content: center; }
main { width: 100%; max-width: 26rem; padding: 2rem 1rem; }
header { display: flex; align-items: center; gap: 0.75rem; }
.logo { max-height: 3rem; max-width: 8rem; }
.instance { font-weight: 600; }
h1 { font-size: 1.4rem; }
label { display: block; margin-top: 0.75rem; }
input[type="text"], input[type="password"] { width: 100%; box-sizing: border-box; padding: 0.5rem; font-size: 1rem; }
button { margin-top: 1rem; padding: 0.5rem 1rem; font-size: 1rem; }
.error { color: #b00020; }
.reference { font-size: 0.85rem; opacity: 0.8; }
ul.scopes { padding-left: 1.2rem; }
ul.scopes code { font-size: 0.85rem; }
.actions { display: flex; gap: 0.75rem; }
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
