// Work that runs after the response is sent. On Vercel, next/server after()
// keeps the function alive until it is done. Outside a request (the test
// scripts) after() is not available, so the task just starts; tests wait for
// it with settleBackground().

import { after } from "next/server";
import { errorCode } from "./redact";

const running = new Set<Promise<unknown>>();

export function background(task: () => Promise<unknown>): void {
  try {
    after(task);
  } catch {
    const p = task()
      .catch((err) => console.error("[background] task failed:", errorCode(err)))
      .finally(() => running.delete(p));
    running.add(p);
  }
}

/** Test helper: wait until every task started outside a request has finished. */
export async function settleBackground(): Promise<void> {
  while (running.size) await Promise.all([...running]);
}
