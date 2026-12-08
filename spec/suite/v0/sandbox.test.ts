// The device execution environment: Seatbelt for shell commands, path fences for file tools (decision 0003 item 6).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG, SeatbeltExecutionEnv } from "../../../app/packages/host-node/src/index.ts";

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "neander-sbx-")));
  const home = join(root, "home");
  const neanderHome = join(home, ".neander");
  const workspace = join(neanderHome, "workspaces", "w1");
  for (const dir of [join(home, ".ssh"), join(neanderHome, "state"), join(neanderHome, "chats"), workspace]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".ssh", "id_test"), "SECRET-KEY");
  writeFileSync(join(neanderHome, "state", "token"), "SECRET-TOKEN");
  writeFileSync(join(home, "outside.txt"), "outside");
  const env = new SeatbeltExecutionEnv({ workspace, neanderHome, home });
  return { root, home, neanderHome, workspace, env };
}

async function sh(env: SeatbeltExecutionEnv, command: string) {
  let out = "";
  const result = await env.exec(command, { onOutput: (text: string) => void (out += text) } as never, BG);
  assert.ok(result.ok, `exec failed to start: ${!result.ok && result.error.message}`);
  return { out, exitCode: (result.value as { exitCode: number | null }).exitCode };
}

test("shell commands may write the workspace and nowhere else outside temp", async () => {
  const { env, workspace } = setup();
  assert.equal((await sh(env, "echo ok > inside.txt && cat inside.txt")).out.trim(), "ok");
  assert.ok(existsSync(join(workspace, "inside.txt")));
  // The fake home lives under temp (writable by design), so the escape target is the real home directory.
  const target = join(homedir(), `.neander-sbx-escape-${process.pid}`);
  try {
    const escape = await sh(env, `echo x > ${target}`);
    assert.notEqual(escape.exitCode, 0);
    assert.ok(!existsSync(target));
  } finally {
    rmSync(target, { force: true });
  }
});

test("shell commands cannot read ~/.ssh or the daemon's state (law 8)", async () => {
  const { env, home, neanderHome } = setup();
  const ssh = await sh(env, `cat ${home}/.ssh/id_test`);
  assert.doesNotMatch(ssh.out, /SECRET-KEY/);
  const token = await sh(env, `cat ${neanderHome}/state/token`);
  assert.doesNotMatch(token.out, /SECRET-TOKEN/);
  const chats = await sh(env, `ls ${neanderHome}/chats && echo LISTED`);
  assert.doesNotMatch(chats.out, /LISTED/);
});

test("shell commands cannot reach the internet", async () => {
  const { env } = setup();
  const res = await sh(env, "/usr/bin/curl -s -m 5 -o /dev/null -w '%{http_code}' https://example.com; echo \" rc=$?\"");
  assert.doesNotMatch(res.out, /^200/, res.out);
  assert.match(res.out, /rc=[1-9]/);
});

test("shell commands can use loopback (dev servers, the dependency proxy)", async () => {
  const { env } = setup();
  const server = createServer((socket) => socket.end("pong\n"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await sh(env, `/usr/bin/nc -w 2 127.0.0.1 ${port} </dev/null`);
    assert.match(res.out, /pong/);
  } finally {
    server.close();
  }
});

test("file tools refuse paths outside the workspace, including through a symlink", async () => {
  const { env, home, workspace } = setup();
  const up = await env.readTextFile("../../../outside.txt", BG);
  assert.equal(up.ok, false);
  const abs = await env.readTextFile(join(home, ".ssh", "id_test"), BG);
  assert.equal(abs.ok, false);
  symlinkSync(home, join(workspace, "link"));
  const viaLink = await env.readTextFile("link/outside.txt", BG);
  assert.equal(viaLink.ok, false);
  const write = await env.writeFile("../../escape.txt", "x", BG);
  assert.equal(write.ok, false);
  const inside = await env.writeFile("sub/new.txt", "hello", BG);
  assert.equal(inside.ok, true);
  const back = await env.readTextFile("sub/new.txt", BG);
  assert.ok(back.ok && back.value === "hello");
});
