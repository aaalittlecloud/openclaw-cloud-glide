import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

test("manifest declares every runtime tool", async () => {
  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(
    new Set(manifest.contracts.tools),
    new Set(["cloud_glide_status", "cloud_glide_write_memory"]),
  );
});
