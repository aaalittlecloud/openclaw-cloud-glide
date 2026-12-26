import assert from "node:assert/strict";
import test from "node:test";

import { logDebug, logError } from "../src/types.ts";

test("logDebug is optional and emits only when the host supports it", () => {
  const messages = [];
  logDebug({ info: () => {}, warn: () => {}, debug: (message) => messages.push(message) }, "verbose detail");
  assert.deepEqual(messages, ["verbose detail"]);
  assert.doesNotThrow(() => logDebug({ info: () => {}, warn: () => {} }, "ignored detail"));
});

test("logError prefers error and falls back to warn", () => {
  const errors = [];
  const warnings = [];
  logError(
    { info: () => {}, warn: (message) => warnings.push(message), error: (message) => errors.push(message) },
    "failed",
  );
  logError({ info: () => {}, warn: (message) => warnings.push(message) }, "degraded");
  assert.deepEqual(errors, ["failed"]);
  assert.deepEqual(warnings, ["degraded"]);
});
