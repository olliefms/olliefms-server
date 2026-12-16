// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 OG Holdings US, Inc.
//
// A sample OllieFMS module. It shows every part of the module interface in a
// few lines: a migration (counts of terminal events in its own schema), an
// event subscription, a job, settings with a secret, a connect flow against a
// pretend outside system, a CLI command, and its own scope, event kind and
// notification type (each greeting is an event and a notification). It imports nothing of the server
// but @olliefms/module-api. See docs/operations/modules.md.

import { fileURLToPath } from "node:url";
import { defineModule, RetryLater, setting } from "@olliefms/module-api";

export default defineModule({
  name: "hello",
  title: "Hello",
  description: "Counts terminal events, greets on request, and connects to a pretend outside system.",
  publisher: "OG Holdings US, Inc.",
  version: "0.1.0",
  license: "Apache-2.0",
  coreApi: "^0.2.0",
  migrations: fileURLToPath(new URL("./migrations", import.meta.url)),
  settings: {
    greeting: setting.string({ description: "What the greet job writes", default: "Hello", maxLength: 100 }),
    loud: setting.boolean({ description: "Shout the greeting", default: false }),
    authorizeUrl: setting.string({
      description: "The pretend outside system's authorize page",
      default: "https://example.com/authorize",
    }),
    apiToken: setting.string({ description: "A token for the pretend outside system", secret: true }),
  },
  scopes: {
    "hello.greetings:read": {
      description: "See the Hello module's greetings: their events and notifications",
      defaultRoles: ["dispatcher"],
    },
  },
  eventKinds: {
    "hello.greeting": { readScope: "hello.greetings:read" },
  },
  notificationTypes: {
    "hello.greeted": {
      scopes: ["hello.greetings:read"],
      title: () => "A new terminal was greeted",
      body: (d) => String(d.text ?? ""),
      path: (_entity, d) => `/terminals/${String(d.terminalId ?? "")}`,
    },
  },
  events: {
    types: ["terminal.*"],
    // Safe to repeat: a redelivered event changes nothing (last_event_id), and
    // the greeting is queued in the same transaction, once per terminal.
    async handle(event, ctx) {
      await ctx.db.transaction(async (tx) => {
        const counted = await tx.query(
          `insert into event_count (type, count, last_event_id) values ($1, 1, $2)
         on conflict (tenant_id, type) do update set count = event_count.count + 1, last_event_id = excluded.last_event_id
         where event_count.last_event_id < excluded.last_event_id`,
          [event.type, event.id],
        );
        if (counted.rowCount && event.type === "terminal.created") {
          await tx.enqueue("greet", { terminalId: event.entityId }, { dedupeKey: event.entityId });
        }
      });
    },
  },
  jobs: [
    {
      kind: "greet",
      lane: "default",
      maxAttempts: 3,
      async run(payload, ctx) {
        const { greeting, loud } = await ctx.settings();
        if (payload.fail === "retry") throw new RetryLater("the pretend outside system is busy", 1000);
        const terminalId = String(payload.terminalId ?? "?");
        const base = `${greeting}, terminal ${terminalId}`;
        const text = loud ? base.toUpperCase() : base;
        // Once per terminal, even when the job runs twice: the event and the
        // notification go with the row that was inserted, or not at all.
        await ctx.db.transaction(async (tx) => {
          const { rows } = await tx.query<{ id: string }>(
            "insert into greeting (terminal_id, text) values ($1, $2) on conflict (tenant_id, terminal_id) do nothing returning id",
            [terminalId, text],
          );
          const id = rows[0]?.id;
          if (!id) return;
          await tx.writeEvent({
            type: "hello.greeting.created",
            entityKind: "hello.greeting",
            entityId: String(id),
            payload: { terminalId, text },
          });
          await tx.notify({
            type: "hello.greeted",
            entity: { kind: "hello.greeting", id: String(id) },
            data: { terminalId, text },
            key: `greeting:${id}`,
            to: "holders",
          });
        });
      },
    },
  ],
  connect: {
    async start({ redirectUri, state, settings }) {
      const url = new URL(String(settings.authorizeUrl));
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      return { url: url.toString() };
    },
    async finish({ query }) {
      if (!query.code) throw new Error("the outside system sent no code");
      return { credentials: { code: query.code }, account: query.account ?? "pretend account" };
    },
  },
  commands: [
    {
      name: "counts",
      summary: "Show how many of each terminal event the module has seen",
      async run(_input, ctx) {
        const { rows } = await ctx.db.query<{ type: string; count: number }>(
          "select type, count from event_count order by type",
        );
        return { data: { counts: rows }, text: rows.map((r) => `${r.type} ${r.count}`) };
      },
    },
  ],
});
