import { type Branding, type Html, html } from "./html.js";

// "Sign in" links for the pages that would otherwise end nowhere: an account
// link's last page, and the error pages a person can only leave by signing in
// anew. They lead to the apps the operator named (OFFICE_APP_URL,
// DRIVER_APP_URL), where a sign-in starts: this server's own sign-in page works
// only for an app's request. Links, never redirects, as a form may have led
// here (leavingPage).

export type App = "office" | "driver";
export type Apps = Readonly<Record<App, string | null>>;

// The app an account with these roles signs in to. Someone who also works in
// the office gets the office app, and so does a driver where the driver app's
// address isn't known: it shows each person what their scopes allow.
export function appFor(roles: readonly string[], apps: Apps): App | null {
  const driver = roles.length > 0 && roles.every((role) => role === "driver");
  if (driver && apps.driver) return "driver";
  return apps.office ? "office" : null;
}

const button = (href: string, text: string, quiet = false): Html =>
  html`<a class="${quiet ? "button quiet" : "button"}" href="${href}">${text}</a>`;

// For one account.
export const wayIn = (branding: Branding, app: App | null): Html | null => {
  const href = app && branding.apps[app];
  return href ? button(href, "Sign in") : null;
};

// For a page that doesn't know who reads it: every app there is.
export const waysIn = ({ apps }: Branding): Html | null => {
  if (apps.office && apps.driver)
    return html`${button(apps.office, "Sign in")}${button(apps.driver, "Sign in as a driver", true)}`;
  if (apps.driver) return button(apps.driver, "Sign in as a driver");
  return apps.office ? button(apps.office, "Sign in") : null;
};
