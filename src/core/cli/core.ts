import type { CommandModule } from "../../cli/runner.js";
import { demoCommands } from "../../demo/cli.js";
import { documentCommands } from "../../documents/cli.js";
import { emailCommands } from "../../email/cli.js";
import { iftaCommands } from "../../ifta/cli.js";
import { tenantCommands } from "../../tenancy/cli.js";
import { v2Commands } from "../../v2import/cli.js";
import { deliveryCommands } from "../../webhooks/cli.js";
import { deviceCommands } from "./device.js";
import { oidcCommands } from "./oidc.js";
import { principalCommands } from "./principal.js";
import { tlsCommands } from "./tls.js";

// The commands of the core: the local principal directory, truck devices,
// the trusted issuer, the document purge and the TLS check. They work in either mode, except oidc verify (external mode).
export const coreCommands: CommandModule = {
  commands: [
    ...principalCommands,
    ...deviceCommands,
    ...oidcCommands,
    ...documentCommands,
    ...deliveryCommands,
    ...tenantCommands,
    ...demoCommands,
    ...emailCommands,
    ...iftaCommands,
    ...v2Commands,
    ...tlsCommands,
  ],
};
