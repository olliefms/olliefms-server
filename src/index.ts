import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { boot } from "./boot.js";
import { loadConfig } from "./config.js";
import { waitForDatabase } from "./db/wait.js";

const version = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
const config = loadConfig(process.env);
// As a container's first process the server gets no default handling of a stop
// signal, so without this one stopping it would hang while it waits.
const quit = () => process.exit(0);
process.on("SIGINT", quit).on("SIGTERM", quit);
await waitForDatabase(config.databaseUrl, config.databaseWaitSeconds);
process.off("SIGINT", quit).off("SIGTERM", quit);
const { app, stop } = await boot(config, version);
const server = serve({ fetch: app.fetch, port: config.port }, () =>
  console.log(`olliefms-server ${version} listening on ${config.port}`),
);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    void stop().then(() => process.exit(0));
  });
}
