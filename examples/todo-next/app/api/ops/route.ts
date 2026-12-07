// POST /api/ops: one device op (spec: serverReceive). 200 {ack} | 400 invalid_op | 409 out_of_order.
import { server } from "../server.ts";

export const POST = (req: Request) => server.http(req);
