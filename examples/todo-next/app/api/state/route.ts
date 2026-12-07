// GET /api/state: the snapshot a device pulls (spec: pull): todos, version, lastSeq per device.
import { server } from "../server.ts";

export const GET = (req: Request) => server.http(req);
