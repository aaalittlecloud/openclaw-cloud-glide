import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

test("dependency policy keeps OpenClaw peer compatibility and scoped overrides", () => {
  assert.deepEqual(packageJson.dependencies, {});
  assert.equal(packageJson.devDependencies.openclaw, "^2026.12.21");
  assert.equal(packageJson.devDependencies.typescript, "^7.1.2");
  assert.equal(packageJson.peerDependencies.openclaw, ">=2026.11.5");
  assert.deepEqual(packageJson.overrides, {
    openclaw: {
      parse5: "8.1.1",
    },
  });
});
