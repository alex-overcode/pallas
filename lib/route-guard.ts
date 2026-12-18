// Last line of defence for routes: an exception never reaches the framework's
// logger (which would print serialized Redis commands, transcript text,
// numbers or tokens). Only an error code and a reference are logged; the
// client gets the reference, no details.

import { errorCode, errorRef } from "./redact";

export function guarded<A extends unknown[]>(handler: (...args: A) => Promise<Response> | Response) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      const ref = errorRef();
      console.error(`[route] failed: ${errorCode(err)} ref=${ref}`);
      return Response.json({ error: "Internal error", ref }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  };
}
