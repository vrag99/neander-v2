// The import-graph rules behind the 0003 seams. A rule never seen failing does not count (SYSTEM §5.1).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const APP = fileURLToPath(new URL("../../../app/", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [APP + "tools/check-boundaries.mjs", ...args], { encoding: "utf8" });

test("the app tree passes the boundary rules", () => {
  const res = run();
  assert.equal(res.status, 0, res.stderr);
});

for (const fixture of readdirSync(APP + "tools/fixtures")) {
  test(`planted violation is caught: ${fixture}`, () => {
    const res = run("--root", `${APP}tools/fixtures/${fixture}`);
    assert.equal(res.status, 1, `fixture passed: ${res.stdout}`);
  });
}
