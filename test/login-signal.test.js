import assert from "node:assert/strict";
import test from "node:test";

import { createLoginSignalController } from "../src/auth/login-signal.js";

test("a signal received before browser launch closes the context when it appears", async () => {
  const closed = [];
  const controller = createLoginSignalController({ closeContext: async (context) => closed.push(context) });
  await controller.handleSignal();
  await controller.attachContext("browser");
  assert.equal(controller.interrupted, true);
  assert.deepEqual(closed, ["browser"]);
});

test("a signal received after browser launch closes it immediately", async () => {
  const closed = [];
  const controller = createLoginSignalController({ closeContext: async (context) => closed.push(context) });
  await controller.attachContext("browser");
  await controller.handleSignal();
  assert.deepEqual(closed, ["browser"]);
});
