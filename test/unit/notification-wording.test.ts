import { expect, it, vi } from "vitest";
import { registerModuleNotificationTypes } from "../../src/notifications/catalog.js";
import { wordingOf } from "../../src/notifications/wording.js";

const row = (type: string, payload: Record<string, unknown> = {}) => ({
  type,
  entityKind: "thing",
  entityId: "t1",
  payload,
});

it("words a core type, a module's type, and one nothing raises any more", () => {
  registerModuleNotificationTypes("wordy", {
    "wordy.ready": {
      scopes: ["trips:read"],
      webhook: true,
      urgency: "high",
      title: (d) => `Ready: ${(d.name as string).trim()}`,
      body: () => "",
      path: (e) => `/wordy/${e.id}`,
    },
  });
  expect(wordingOf(row("trip.dispatched", { tripId: "x", tripNumber: "T-1", firstStop: "Memphis" }))).toEqual(
    {
      title: "New trip T-1",
      body: "First stop: Memphis",
      path: "/trips/x",
      urgency: "normal",
    },
  );
  expect(wordingOf(row("wordy.ready", { name: "a " }))).toEqual({
    title: "Ready: a",
    body: "",
    path: "/wordy/t1",
    urgency: "high",
  });
  expect(wordingOf(row("gone.type"))).toEqual({ title: "gone.type", body: "", path: "/", urgency: "normal" });
});

it("a module that throws on an old row costs only that row its words", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(wordingOf(row("wordy.ready"))).toEqual({
    title: "wordy.ready",
    body: "",
    path: "/",
    urgency: "high",
  });
  wordingOf(row("wordy.ready"));
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
});
