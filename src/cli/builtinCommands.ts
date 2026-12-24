import { failed } from "./errors.js";
import type { Command, CommandModule } from "./runner.js";

// The built-in identity provider's commands, by name, with their help text. In
// external mode (OIDC_ISSUER set) the provider is not loaded, yet each of these
// must still be recognised, listed in help as unavailable, and refused with exit
// 4 managed_by_idp. A test checks that this list is exactly the commands
// src/idp registers.
const BUILTIN_COMMANDS: ReadonlyArray<Pick<Command, "name" | "synopsis" | "summary">> = [
  {
    name: "create-owner",
    synopsis: "--username U [--name N] [--email E] [--password-file F | --prompt] [--if-none]",
    summary:
      "Create the first owner. Refused when any user holds the owner role; with --if-none that does nothing.",
  },
  {
    name: "user add",
    synopsis:
      "--username U --role R... [--scope S...] [--name N] [--email E [--email-verified]] [--password-file F] [--allow-privileged]",
    summary: "Create a user. Repeat --role and --scope for each value.",
  },
  {
    name: "user list",
    synopsis: "[--status active|disabled] [--role R]",
    summary:
      "List users. active means the user and its principal are both active; disabled matches every other user.",
  },
  {
    name: "user show",
    synopsis: "<user>",
    summary: "Show one user and how many credentials they hold.",
  },
  {
    name: "user disable",
    synopsis: "<user> [--reason T]",
    summary: "Disable a user and sign them out everywhere. The reason is audited.",
  },
  {
    name: "user enable",
    synopsis: "<user>",
    summary: "Set a user active, signing a disabled one out everywhere first.",
  },
  {
    name: "user role set",
    synopsis: "<user> <role>...",
    summary: "Replace a user's roles.",
  },
  {
    name: "user role add",
    synopsis: "<user> <role>...",
    summary: "Add roles to a user.",
  },
  {
    name: "user role remove",
    synopsis: "<user> <role>...",
    summary: "Remove roles from a user.",
  },
  {
    name: "user scope grant",
    synopsis: "<user> <scope>... [--allow-privileged]",
    summary: "Add extra scopes on top of a user's roles.",
  },
  {
    name: "user scope revoke",
    synopsis: "<user> <scope>...",
    summary: "Remove stored extra scopes, including values that could no longer be granted.",
  },
  {
    name: "user scope list",
    synopsis: "<user>",
    summary: "Show the scopes a user's roles give and the extra scopes stored on them.",
  },
  {
    name: "user password set",
    synopsis: "<user> [--password-file F]",
    summary: "Set a user's password and sign them out everywhere.",
  },
  {
    name: "user password reset-link",
    synopsis: "<user> [--ttl D]",
    summary:
      "Print a one-time link where the user chooses a new password (there is no mailer). It replaces any " +
      "earlier one, expires after --ttl (default 1h, 5m to 72h), and dies when the user is signed out.",
  },
  {
    name: "user passkey list",
    synopsis: "<user>",
    summary: "List a user's passkeys: id, name and date.",
  },
  {
    name: "user passkey reset",
    synopsis: "<user> [--credential ID] [--link [--ttl D]]",
    summary:
      "Delete one or all of a user's passkeys and sign them out everywhere. --link also prints a one-time " +
      "link where the user enrols a new passkey (default 1h, 5m to 72h).",
  },
  {
    name: "user sessions revoke",
    synopsis: "<user>",
    summary: "Sign a user out everywhere: every session and refresh token.",
  },
  {
    name: "user unlock",
    synopsis: "<user>",
    summary: "Clear a user's sign-in limiter rows on every network, so they may try again at once.",
  },
  {
    name: "idp key rotate",
    synopsis: "",
    summary:
      "Make a new signing key for IDP_SIGNING_ALG and retire the others. A retired key stays published " +
      "until every token it signed has expired. Also the fix when AUTH_SECRET or IDP_SIGNING_ALG changed.",
  },
  {
    name: "idp client add",
    synopsis:
      "--name N --redirect-uri U... [--post-logout-redirect-uri U...] [--public | --auth-method M] " +
      "[--scope S...] [--first-party]",
    summary:
      "Register an OAuth client for the authorization code flow with PKCE. Confidential unless --public; " +
      "its secret is printed once. --first-party skips consent. --scope limits what it may ask for.",
  },
  {
    name: "idp client list",
    synopsis: "",
    summary: "List the OAuth clients, never their secrets.",
  },
  {
    name: "idp client remove",
    synopsis: "<client>",
    summary:
      "Remove a client with its refresh tokens, unspent codes and consents. Access tokens it holds run out.",
  },
  {
    name: "idp client disable",
    synopsis: "<client>",
    summary:
      "Disable a client: it can no longer authorize or get tokens, and its refresh tokens and unspent " +
      "codes are removed. Consents stay.",
  },
  {
    name: "idp client enable",
    synopsis: "<client>",
    summary:
      "Enable a disabled client. Its unspent codes are removed; refresh tokens are not restored. Consents stay.",
  },
  {
    name: "idp client rotate-secret",
    synopsis: "<client>",
    summary: "Give a confidential client a new secret, printed once. The old secret stops working at once.",
  },
  {
    name: "idp company-sign-in show",
    synopsis: "",
    summary: "Show the company's own sign-in server, never its secret, and how many people are connected.",
  },
  {
    name: "idp company-sign-in off",
    synopsis: "",
    summary:
      "Turn the company's own sign-in server off: no longer offered or required. Who is connected is kept, " +
      "so an administrator can turn it on again.",
  },
  {
    name: "idp service-account create",
    synopsis:
      "--name N --scope S... [--allow-privileged] [--description T] " +
      "[--auth-method client_secret_basic|client_secret_post]",
    summary:
      "Register a service account: an OAuth client using client_credentials, for exactly the scopes listed, " +
      "and its principal, together. system:admin, users:write and the operator's instance:read, " +
      "instance:provision, instance:support and instance:write need --allow-privileged. The secret is " +
      "printed once.",
  },
  {
    name: "idp service-account list",
    synopsis: "[--status enabled|disabled]",
    summary: "List the service accounts with their scopes, principal and last use, never their secrets.",
  },
  {
    name: "idp service-account disable",
    synopsis: "<client>",
    summary:
      "Disable a service account: its client gets no new token and its principal is disabled, so a token " +
      "already issued is refused at once.",
  },
  {
    name: "idp service-account enable",
    synopsis: "<client>",
    summary: "Enable a service account: its client and its principal, even one disabled on its own.",
  },
  {
    name: "idp service-account rotate-secret",
    synopsis: "<client>",
    summary:
      "Give a service account a new secret, printed once. The old secret stops working at once; tokens " +
      "already issued run out.",
  },
  {
    name: "idp service-account delete",
    synopsis: "<client>",
    summary:
      "Delete a service account's client. Its principal is disabled and unlinked, and kept for history; " +
      "its tokens stop working at once.",
  },
];

// Refused before prepare runs, so prepare is never called.
export const unavailableBuiltinCommands: CommandModule = {
  commands: BUILTIN_COMMANDS.map((command) => ({
    ...command,
    builtinOnly: true,
    prepare: () => {
      throw failed("this command needs the built-in identity provider");
    },
  })),
};
