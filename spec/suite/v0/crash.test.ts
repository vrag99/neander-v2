// The first crash test (SYSTEM §9 rule 9, single-process form for decision 0003): kill -9 the daemon while a tool
// runs, restart it, and check what the user is told and what happened in the workspace.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { boot, createChat, entriesOf, events, submit, tempHome } from "./driver.ts";

const MARKER = "marker.txt";
const markerLines = (workspace: string) =>
  existsSync(join(workspace, MARKER)) ? readFileSync(join(workspace, MARKER), "utf8").split("\n").filter(Boolean).length : 0;

test("kill -9 mid-tool: the run ends, the call is reported interrupted, the effect happened at most once (laws 1, 5, 10)", async () => {
  const home = tempHome();
  let d = await boot(home);
  const chat = await createChat(d);
  const command = `bash sleep 1.5; echo ran >> ${MARKER}`;
  const { submissionId } = await submit(d, chat.id, command, "crash-1");
  // Wait until the bash call is running, then kill the whole daemon.
  await events(d, chat.id, (seen) => seen.some((e) => (e.type === "live" || e.type === "snapshot") && e.live.tools.some((t) => t.name === "bash")));
  await d.kill9();

  await sleep(2500); // past the command's own end: a surviving child would have written by now (F11)
  const afterCrash = markerLines(chat.workspace);

  d = await boot(home);
  try {
    // A client retry after the restart finds the same submission (law 10), not a second one.
    const retry = await submit(d, chat.id, command, "crash-1");
    assert.equal(retry.submissionId, submissionId);

    const seen = await events(d, chat.id, (s) => entriesOf(s).some((e) => e.kind === "assistant" && e.toolCalls.length === 0));
    const entries = entriesOf(seen);
    const result = entries.find((e) => e.kind === "tool-result");
    assert.ok(result && result.kind === "tool-result");
    // Law 5: the system does not claim the command ran or did not run. It says it was interrupted.
    assert.equal(result.isError, true);
    assert.match(result.text, /interrupted/);
    // Law 1: the call was not launched again after the restart.
    await sleep(2000);
    assert.equal(markerLines(chat.workspace), afterCrash, "no relaunch after restart");
    assert.ok(afterCrash <= 1, `effect at most once, saw ${afterCrash}`);
    assert.equal(entries.filter((e) => e.kind === "user").length, 1);
  } finally {
    await d.stop();
  }
});

// F11 / law 3: today the shell child is spawned detached and outlives a killed daemon (seen in M0: the marker is
// written after the daemon died). Until M1's process-tree work lands, this is recorded as a known failure, not hidden.
test("no process from a killed daemon's tool keeps running (F11, law 3)", { todo: "M1: process-group reaping on restart" }, async () => {
  const home = tempHome();
  let d = await boot(home);
  const chat = await createChat(d);
  await submit(d, chat.id, `bash sleep 1.5; echo ran >> ${MARKER}`, "orphan-1");
  await events(d, chat.id, (seen) => seen.some((e) => (e.type === "live" || e.type === "snapshot") && e.live.tools.some((t) => t.name === "bash")));
  await d.kill9();
  d = await boot(home);
  await sleep(2500);
  await d.stop();
  assert.equal(markerLines(chat.workspace), 0, "the orphaned child wrote after its daemon died");
});
