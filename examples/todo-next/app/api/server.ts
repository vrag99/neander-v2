// The one server instance both route handlers share.
// ILLUSTRATIVE: not compiled in this repo (no Next.js install here). It assumes a create-next-app
// project with this folder's src/ copied in and `allowImportingTsExtensions` in tsconfig.
//
// Demo store: in memory, one per server process. A real store commits the list, the version and
// the device's lastSeq in one transaction (see Store in src/server/server.ts).
import { createServer, memoryStore } from "../../src/server/server.ts";

export const server = createServer({
  store: memoryStore(),
  log: (line) => console.log(JSON.stringify(line)), // the lines a production monitor replays against the model
});
