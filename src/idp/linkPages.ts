import { createHash, randomBytes } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { and, asc, eq, gt, inArray, like, lt, sql } from "drizzle-orm";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../cli/args.js";
import { type AuditDraft, recordAudit } from "../cli/audit.js";
import { errorChain } from "../cli/errors.js";
import { effectiveStatus } from "../cli/output.js";
import type { Config, IdpConfig } from "../config.js";
import { type PrincipalEnv, revokeUserCredentials } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { passkey as passkeyTable, verification } from "../db/schema/auth.js";
import { findActiveAccount } from "./account.js";
import { clearIdentifier, signInFailureKey } from "./accountLimit.js";
import { hashPassword, writePassword } from "./accountOps.js";
import { passkeyRegistered } from "./accountStore.js";
import { LINK_SCRIPT } from "./assets.js";
import { findUser, passwordLimits, revocation } from "./cli/accounts.js";
import { Csrf, originAllowed } from "./csrf.js";
import { errorPage } from "./errors.js";
import { type Branding, html, layout, pageResponse } from "./html.js";
import { clearCookie, idpCookieNames, idpNow, readCookie } from "./idpSession.js";
import {
  DONE_PAGE,
  ENROL_OPTIONS_PATH,
  ENROL_PAGE,
  findLink,
  LINK_SCRIPT_PATH,
  type LinkPurpose,
  RESET_ACCOUNT_PATH,
  RESET_PAGE,
  spendLink,
  TOKEN_RE,
} from "./links.js";
import { passkeyAlgorithms } from "./passkeyAlgorithms.js";
import { type App, appFor, wayIn, waysIn } from "./waysIn.js";

// The pages a one-time link opens (src/idp/links.ts): set a new password, or
// enrol a passkey. The link authenticates only that one change and makes no IdP
// session: the last page links to the app where the account signs in.
//
// As the other IdP pages (src/idp/pages.ts): every page through the html tag,
// no inline script or style, form-action 'self', no-store, frames refused,
// Referrer-Policy same-origin (so the browser still sends Origin on the page's
// own POSTs; the token is in the fragment, which is never a referrer). Every
// POST needs Origin equal to the issuer's and a double-submit CSRF token under
// the "link" label, and its form is size-capped and shape-checked before any
// lookup. Every failure about the link itself (unknown, expired, used,
// replaced, another purpose, an account that is not active) is one page,
// link_invalid, with no audit row: the request is unauthenticated.

export type LinkPagesDeps = { db: Db; config: Config; branding: Branding };

const FORM_TYPE = /^application\/x-www-form-urlencoded/i;
// Each form's own cap, under the /idp body limit: the enrolment form carries a
// passkey's answer (at most 16 KiB), the others a token and two passwords.
const FORM_MAX = { reset: 8 * 1024, enrol: 24 * 1024, options: 1024 } as const;
const PASSKEY_RESPONSE_MAX = 16 * 1024;
const PASSKEY_NAME_MAX = 64;
// A credential id: base64url, at most 1366 characters (1024 bytes).
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,1366}$/;
// The transports a passkey may record; anything else in the answer is dropped.
const TRANSPORTS = new Set(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);
// Enrolment challenges: in the verification table under their own prefix, as
// sign-in's (src/idp/signInPlugin.ts), bound to the link they were made for.
export const ENROL_CHALLENGE_PREFIX = "idp-passkey-enrol:";
const ENROL_CHALLENGE_SECONDS = 5 * 60;
const CHALLENGE_PRUNE_BATCH = 32;
const challengeIdentifier = (challenge: string) =>
  `${ENROL_CHALLENGE_PREFIX}${createHash("sha256").update(challenge).digest("base64url")}`;

// With a "Sign in" link under it, and without: this server may not know where
// the apps are (OFFICE_APP_URL, DRIVER_APP_URL). An account's first password is
// set here too, so the first says nothing of an old one.
const DONE_SIGN_IN: Record<LinkPurpose, string> = {
  "password-reset": "Your password is set. Sign in with it.",
  "passkey-enrol": "Your passkey is registered. Sign in with it.",
};
const DONE_TEXT: Record<LinkPurpose, string> = {
  "password-reset": "Your new password is set. Go back to your application and sign in with it.",
  "passkey-enrol": "Your passkey is registered. Go back to your application and sign in with it.",
};

// The form's fields, or null: not a form, over the cap, a field repeated, or
// a field this form does not have.
async function readForm(c: Context, max: number, fields: readonly string[]): Promise<URLSearchParams | null> {
  if (!FORM_TYPE.test(c.req.header("content-type") ?? "")) return null;
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > max) return null;
  const text = await c.req.text();
  if (text.length > max) return null;
  const params = new URLSearchParams(text);
  for (const key of new Set(params.keys())) {
    if (!fields.includes(key) || params.getAll(key).length > 1) return null;
  }
  return params;
}

export function mountLinkPages(app: OpenAPIHono<PrincipalEnv>, deps: LinkPagesDeps) {
  const { db, config, branding } = deps;
  if (!config.idp) throw new Error("the link pages need built-in mode");
  // Read per request: they follow the tenant's address (src/tenancy/urls.ts).
  const liveIdp = () => config.idp as IdpConfig;
  const issuerOrigin = () => new URL(liveIdp().issuer).origin;
  const cookies = () => idpCookieNames(liveIdp().issuer);
  const csrf = new Csrf(config.authSecret);

  const invalid = (detail: string) => errorPage(branding, "link_invalid", { detail });
  const refuse = (detail: string) => errorPage(branding, "forbidden", { detail });

  const csrfCookieLine = (value: string) =>
    `${cookies().csrf}=${value}; Path=/; HttpOnly; SameSite=Lax${cookies().secure ? "; Secure" : ""}`;
  const csrfValueOf = (headers: Headers) => {
    const current = readCookie(headers, cookies().csrf);
    if (current && /^[A-Za-z0-9_-]{43}$/.test(current)) return { value: current, fresh: false };
    return { value: Csrf.newCookieValue(), fresh: true };
  };
  // Origin, then the CSRF token, before anything is looked up.
  const allowed = (c: Context, form: URLSearchParams) =>
    originAllowed(c.req.raw.headers, issuerOrigin()) &&
    csrf.checkPreSession(readCookie(c.req.raw.headers, cookies().csrf), form.get("csrf"), "link");

  // A page of one of the forms. token: the link's, put back on a page shown
  // again after a mistake (its fragment is gone by then); otherwise the script
  // fills it in from the fragment.
  const page = (
    c: Context,
    input: { title: string; body: (csrfToken: string) => ReturnType<typeof html>; status?: number },
  ) => {
    const value = csrfValueOf(c.req.raw.headers);
    const headers = new Headers();
    if (value.fresh) headers.append("set-cookie", csrfCookieLine(value.value));
    return pageResponse(
      layout(branding, input.title, input.body(csrf.preSessionToken(value.value, "link")), {
        script: LINK_SCRIPT_PATH,
      }),
      { status: input.status ?? 200, hasForm: true, headers },
    );
  };

  // Reloading a page takes the link's token away, and so does going back to it
  // once the link is used.
  const missingWays = () => {
    const ways = waysIn(branding);
    return ways ? html`<p>Open that link again. If you have already used it, sign in.</p>${ways}` : "";
  };

  // link-account: the script names the account the link is for there, as text.
  const noScript = () => html`<noscript><p>This page needs JavaScript.</p></noscript>
<div id="link-missing" hidden>
<p class="error" role="alert">This page must be opened from the link you were given.</p>
${missingWays()}
</div>
<p id="link-account" hidden></p>`;

  // The last page, a page of its own so that reloading it posts nothing again.
  // Whoever was signed in at this browser is not any more: on a shared computer
  // that may be someone else, and the next sign-in would be theirs, unasked.
  // Only the cookie goes: apps they are signed in to stay so.
  const finished = (purpose: LinkPurpose, roles: readonly string[]) => {
    const app: App | null = appFor(roles, branding.apps);
    const res = seeOther(`${DONE_PAGE}?purpose=${purpose}${app ? `&app=${app}` : ""}`);
    res.headers.append("set-cookie", clearCookie(cookies().session, cookies().secure));
    return res;
  };

  // ---- Password reset -----------------------------------------------------

  const resetPage = (c: Context, options: { token?: string; message?: string; status?: number } = {}) =>
    page(c, {
      title: "Choose a password",
      ...(options.status !== undefined ? { status: options.status } : {}),
      body: (token) => html`${noScript()}
${options.message ? html`<p class="error" role="alert">${options.message}</p>` : ""}
<form method="post" action="${RESET_PAGE}" id="reset-form">
<input type="hidden" name="csrf" value="${token}">
<input type="hidden" name="token" value="${options.token ?? ""}">
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="new-password" required>
<label for="confirm">Repeat the password</label>
<input type="password" id="confirm" name="confirm" autocomplete="new-password" required>
<button type="submit" id="reset-submit" disabled>Set password</button>
</form>`,
    });

  app.get(RESET_PAGE, (c) => resetPage(c));

  // Which account a live reset link is for, for the page to name it. Every
  // other token (unknown, expired, spent, replaced, another purpose, an
  // account that is not active) gets one answer, the one the enrolment
  // options give, so this tells nothing the reset form's own answer does not.
  // Nothing is spent.
  app.post(RESET_ACCOUNT_PATH, async (c) => {
    const refused = (status: 400 | 403) =>
      c.json({ error: "refused" }, status, { "cache-control": "no-store" });
    if (!originAllowed(c.req.raw.headers, issuerOrigin())) return refused(403);
    const form = await readForm(c, FORM_MAX.options, ["csrf", "token"]);
    if (!form) return refused(400);
    if (!allowed(c, form)) return refused(403);
    const found = await findLink(db, form.get("token") ?? "", "password-reset");
    const account = found ? await findActiveAccount(db, found.userId) : undefined;
    if (!found || !account || !config.authLocalSignIn) return refused(400);
    return c.json({ username: account.username ?? account.displayName }, 200, {
      "cache-control": "no-store",
    });
  });

  app.post(RESET_PAGE, async (c) => {
    if (!originAllowed(c.req.raw.headers, issuerOrigin())) return refuse("reset post: origin");
    const form = await readForm(c, FORM_MAX.reset, ["csrf", "token", "password", "confirm"]);
    if (!form) return invalid("reset post: not a reset form");
    if (!allowed(c, form)) return refuse("reset post: csrf");
    const token = form.get("token") ?? "";
    if (!TOKEN_RE.test(token)) return invalid("reset post: token shape");
    // Before any password work: a token that names no live link costs a read.
    const found = await findLink(db, token, "password-reset");
    if (!found || !(await findActiveAccount(db, found.userId))) return invalid("reset post: no live link");
    if (!config.authLocalSignIn) return invalid("reset post: local sign-in is off");
    const password = form.get("password") ?? "";
    const again = (message: string) => resetPage(c, { token, message, status: 400 });
    if (password !== (form.get("confirm") ?? "")) return again("The two passwords are not the same.");
    const limits = await passwordLimits(db, config);
    if (password.length < limits.minPasswordLength || password.length > limits.maxPasswordLength) {
      return again(
        `The password must be ${limits.minPasswordLength} to ${limits.maxPasswordLength} characters.`,
      );
    }
    const hash = await hashPassword(db, config, password);
    const done = await db.transaction(
      async (tx) => {
        const user = await lockActive(tx, found.userId);
        if (!user) return null;
        const link = await spendLink(tx, token, "password-reset", user.id);
        if (!link) return null;
        await writePassword(tx, config, user.id, hash);
        // As `user password set`: signed out everywhere (consents stay), which
        // also ends the user's other link.
        const removed = revocation(await revokeUserCredentials(tx, user.id));
        // As `user unlock`: the limiter's rows for the account's username.
        if (user.username) await clearIdentifier(tx, signInFailureKey(user.username));
        await audit(tx, user, { purpose: "password-reset", linkId: link.id, ...removed });
        return user;
      },
      { isolationLevel: "read committed" },
    );
    if (!done) return invalid("reset post: link spent or account changed");
    return finished("password-reset", done.roles);
  });

  // ---- Passkey enrolment --------------------------------------------------

  const enrolPage = (c: Context, options: { token?: string; message?: string; status?: number } = {}) =>
    page(c, {
      title: "Add a passkey",
      ...(options.status !== undefined ? { status: options.status } : {}),
      body: (token) => html`${noScript()}
${options.message ? html`<p class="error" role="alert">${options.message}</p>` : ""}
<form method="post" action="${ENROL_PAGE}" id="enrol-form">
<input type="hidden" name="csrf" value="${token}">
<input type="hidden" name="token" value="${options.token ?? ""}">
<input type="hidden" name="passkey_response" value="">
<label for="name">A name for this passkey (optional)</label>
<input type="text" id="name" name="name" maxlength="${PASSKEY_NAME_MAX}" autocomplete="off">
<button type="button" id="enrol-button" hidden>Create a passkey</button>
<p id="enrol-status" role="status"></p>
</form>`,
    });

  app.get(ENROL_PAGE, (c) => enrolPage(c));

  app.post(ENROL_OPTIONS_PATH, async (c) => {
    const refused = (status: 400 | 403) =>
      c.json({ error: "refused" }, status, { "cache-control": "no-store" });
    if (!originAllowed(c.req.raw.headers, issuerOrigin())) return refused(403);
    const form = await readForm(c, FORM_MAX.options, ["csrf", "token"]);
    if (!form) return refused(400);
    if (!allowed(c, form)) return refused(403);
    // Not spent here: the options only make a challenge for this link.
    const found = await findLink(db, form.get("token") ?? "", "passkey-enrol");
    const account = found ? await findActiveAccount(db, found.userId) : undefined;
    if (!found || !account) return refused(400);
    await pruneChallenges(db);
    const held = await db
      .select({ credentialID: passkeyTable.credentialID, transports: passkeyTable.transports })
      .from(passkeyTable)
      .where(eq(passkeyTable.userId, account.id))
      .orderBy(asc(passkeyTable.createdAt));
    const options = await generateRegistrationOptions({
      rpName: liveIdp().instanceName,
      rpID: config.rpId,
      userName: account.username ?? account.id,
      userDisplayName: account.displayName,
      userID: new TextEncoder().encode(account.id),
      challenge: randomBytes(32),
      timeout: ENROL_CHALLENGE_SECONDS * 1000,
      attestationType: "none",
      excludeCredentials: held.map((p) => ({
        id: p.credentialID,
        ...(p.transports ? { transports: p.transports.split(",").filter(Boolean) as never[] } : {}),
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      supportedAlgorithmIDs: passkeyAlgorithms(),
    });
    const now = idpNow();
    await db.insert(verification).values({
      identifier: challengeIdentifier(options.challenge),
      value: JSON.stringify({ linkId: found.id }),
      expiresAt: new Date(now.getTime() + ENROL_CHALLENGE_SECONDS * 1000),
      createdAt: now,
      updatedAt: now,
    });
    return c.json(options, 200, { "cache-control": "no-store" });
  });

  app.post(ENROL_PAGE, async (c) => {
    if (!originAllowed(c.req.raw.headers, issuerOrigin())) return refuse("enrol post: origin");
    const form = await readForm(c, FORM_MAX.enrol, ["csrf", "token", "passkey_response", "name"]);
    if (!form) return invalid("enrol post: not an enrolment form");
    if (!allowed(c, form)) return refuse("enrol post: csrf");
    const token = form.get("token") ?? "";
    if (!TOKEN_RE.test(token)) return invalid("enrol post: token shape");
    const found = await findLink(db, token, "passkey-enrol");
    if (!found || !(await findActiveAccount(db, found.userId))) return invalid("enrol post: no live link");
    const again = (message: string) => enrolPage(c, { token, message, status: 400 });
    const name = (form.get("name") ?? "").trim();
    if (name.length > PASSKEY_NAME_MAX || UNSAFE_NAME.test(name)) {
      return again(
        `A passkey's name is at most ${PASSKEY_NAME_MAX} printable characters, with no bidirectional controls.`,
      );
    }
    const response = parseRegistration(form.get("passkey_response") ?? "");
    const challenge = response ? challengeOf(response) : null;
    if (!response || !challenge) return again("The passkey was not created. Try again.");
    // Spent before anything else is checked, so a challenge is answered once,
    // and only for the link it was made for.
    const [spent] = await db
      .delete(verification)
      .where(
        and(
          eq(verification.identifier, challengeIdentifier(challenge)),
          gt(verification.expiresAt, idpNow()),
        ),
      )
      .returning({ value: verification.value });
    if (!spent || linkIdOf(spent.value) !== found.id) return again("The passkey was not created. Try again.");
    let registered: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      registered = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: issuerOrigin(),
        expectedRPID: config.rpId,
        expectedType: "webauthn.create",
        requireUserVerification: true,
        supportedAlgorithmIDs: passkeyAlgorithms(),
      });
    } catch {
      return again("The passkey was not created. Try again.");
    }
    const info = registered.registrationInfo;
    if (!registered.verified || !info || !info.userVerified) {
      return again("The passkey was not created. Try again.");
    }
    const credential = info.credential;
    // The credential the authenticator made is the one the answer names, and
    // of a size a credential id can have.
    if (credential.id !== response.id || !CREDENTIAL_ID_RE.test(credential.id)) {
      return again("The passkey was not created. Try again.");
    }
    const duplicate = () =>
      again("This passkey is already registered. Use it to sign in, or create another.");
    if (await passkeyRegistered(db, credential.id)) return duplicate();
    let outcome: { roles: readonly string[] } | null;
    try {
      outcome = await db.transaction(
        async (tx) => {
          const user = await lockActive(tx, found.userId);
          if (!user) return null;
          const link = await spendLink(tx, token, "passkey-enrol", user.id);
          if (!link) return null;
          // In exactly the form better-auth's passkey plugin wrote, so passkeys
          // registered before #18 and these read alike at the sign-in page.
          const [made] = await tx
            .insert(passkeyTable)
            .values({
              name: name || "Passkey",
              userId: user.id,
              credentialID: credential.id,
              publicKey: Buffer.from(credential.publicKey).toString("base64"),
              counter: credential.counter,
              deviceType: info.credentialDeviceType,
              backedUp: info.credentialBackedUp,
              transports: knownTransports(response.response.transports),
              createdAt: new Date(),
              aaguid: info.aaguid,
            })
            .returning({ id: passkeyTable.id });
          // Adding a passkey signs nobody out.
          await audit(tx, user, { purpose: "passkey-enrol", linkId: link.id, passkeyId: made?.id });
          return user;
        },
        { isolationLevel: "read committed" },
      );
    } catch (err) {
      // Another registration of this credential won the race to the unique index.
      if (errorChain(err).some((e) => e.code === "23505" && e.constraint === "passkey_credentialID_idx")) {
        return duplicate();
      }
      throw err;
    }
    if (!outcome) return invalid("enrol post: link spent or account changed");
    return finished("passkey-enrol", outcome.roles);
  });

  // ---- Done page and script -------------------------------------------------

  app.get(DONE_PAGE, (c) => {
    const purpose = c.req.query("purpose");
    if (purpose !== "password-reset" && purpose !== "passkey-enrol") {
      return pageResponse(
        layout(branding, "Done", waysIn(branding) ?? html`<p>Go back to your application and sign in.</p>`),
      );
    }
    // Anyone may write the address of this page: it only picks one of the
    // operator's own two.
    const app = c.req.query("app");
    const way = wayIn(branding, app === "office" || app === "driver" ? app : null);
    return pageResponse(
      layout(branding, "Done", html`<p>${way ? DONE_SIGN_IN[purpose] : DONE_TEXT[purpose]}</p>${way ?? ""}`),
    );
  });

  app.get(
    LINK_SCRIPT_PATH,
    () =>
      new Response(LINK_SCRIPT, {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        },
      }),
  );

  // The account's user row locked (no key update), its principal's with it,
  // and both active; else undefined. The redeeming transaction's first lock.
  async function lockActive(tx: Tx, userId: string) {
    const user = await findUser(tx, userId, { lock: true });
    return user && effectiveStatus(user) === "active" ? user : undefined;
  }

  // One row per redemption, as the server's own act for the user. No token,
  // URL or password: the link's id and purpose only.
  async function audit(
    tx: Tx,
    user: { id: string; username: string | null; principalId: string | null },
    detail: Record<string, unknown>,
  ) {
    const draft: AuditDraft = {
      target: user.id,
      detail: { userId: user.id, username: user.username, ...detail },
    };
    await recordAudit(
      tx,
      "user link redeem",
      draft,
      { result: "ok" },
      {
        osUser: "(server)",
        actorPrincipalId: user.principalId,
        actorClientId: null,
      },
    );
  }
}

function seeOther(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
}

// A registration answer: JSON, an object, at most 16 KiB, with the fields the
// verifier reads as strings.
function parseRegistration(raw: string): RegistrationResponseJSON | null {
  if (raw.length === 0 || raw.length > PASSKEY_RESPONSE_MAX) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const r = parsed as {
    id?: unknown;
    rawId?: unknown;
    response?: { clientDataJSON?: unknown; attestationObject?: unknown };
  };
  if (typeof r.id !== "string" || !CREDENTIAL_ID_RE.test(r.id) || typeof r.rawId !== "string") return null;
  if (
    !r.response ||
    typeof r.response.clientDataJSON !== "string" ||
    typeof r.response.attestationObject !== "string"
  ) {
    return null;
  }
  return parsed as RegistrationResponseJSON;
}

// The answer's transports that are known ones, once each, as the passkey
// plugin stores them: comma-joined.
function knownTransports(given: unknown): string {
  if (!Array.isArray(given)) return "";
  const kept = given.filter((t): t is string => typeof t === "string" && TRANSPORTS.has(t));
  return [...new Set(kept)].join(",");
}

// The challenge the client data names, or null when it cannot be read.
function challengeOf(response: RegistrationResponseJSON): string | null {
  const clientData = response.response.clientDataJSON;
  if (clientData.length > 4096) return null;
  try {
    const parsed = JSON.parse(Buffer.from(clientData, "base64url").toString("utf8")) as {
      challenge?: unknown;
    };
    return typeof parsed.challenge === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(parsed.challenge)
      ? parsed.challenge
      : null;
  } catch {
    return null;
  }
}

function linkIdOf(value: string): string | null {
  try {
    const parsed = JSON.parse(value) as { linkId?: unknown };
    return typeof parsed.linkId === "string" ? parsed.linkId : null;
  } catch {
    return null;
  }
}

async function pruneChallenges(db: Db): Promise<void> {
  const doomed = db
    .select({ id: verification.id })
    .from(verification)
    .where(
      and(like(verification.identifier, `${ENROL_CHALLENGE_PREFIX}%`), lt(verification.expiresAt, idpNow())),
    )
    .orderBy(verification.expiresAt)
    .limit(CHALLENGE_PRUNE_BATCH);
  await db.delete(verification).where(inArray(verification.id, sql`(${doomed})`));
}
