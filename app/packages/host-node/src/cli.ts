#!/usr/bin/env node
// neander: the device daemon (v0, local-first).
//   neander serve [--port 4317] [--home ~/.neander]   start the daemon on 127.0.0.1 and print the local URL
import { parseArgs } from "node:util";
import { Daemon } from "./daemon.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { port: { type: "string", default: process.env.NEANDER_PORT ?? "4317" }, home: { type: "string" } },
});

if (positionals[0] !== "serve") {
  console.error("usage: neander serve [--port 4317] [--home ~/.neander]");
  process.exit(2);
}

const daemon = new Daemon({ ...(values.home ? { home: values.home } : {}) });
const port = await daemon.listen(Number(values.port));
await daemon.resumeAll();
// The token rides in the fragment, which browsers never send to a server.
console.log(`neander ${daemon.hostId} listening on http://127.0.0.1:${port}/#token=${daemon.token}`);
console.log(`READY ${port}`);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) process.exit(1);
    closing = true;
    void daemon.close().finally(() => process.exit(0));
  });
}
