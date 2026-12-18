// Both pages poll once a second and also get a fresh state back from their
// buttons. Responses can arrive out of order (a slow poll answering after a
// newer one, or after the button's answer). This decides whether a response
// may replace what is on screen. Pure, so the test scripts can check it.

export interface Snapshot {
  id?: string;
  /** Call version (lib/state.ts): grows with every change of the call. */
  v?: number;
}

export interface PollGate {
  /** Tickets handed out, one per request, in send order. */
  issued: number;
  /** Ticket of the response now on screen. */
  applied: number;
}

export const newGate = (): PollGate => ({ issued: 0, applied: 0 });

/** Take a ticket just before sending a request. */
export function takeTicket(gate: PollGate): number {
  return ++gate.issued;
}

/**
 * May this response replace what is on screen? For the same call the version
 * decides (a newer version always wins, even from an earlier request, e.g. a
 * button's answer overtaken by a poll that read before the change); equal
 * versions go by request order (transcript and event lists grow without a
 * version change). A different call, or nothing shown yet, goes by request
 * order. On true, the gate records the ticket.
 */
export function acceptResponse(gate: PollGate, ticket: number, shown: Snapshot | null, incoming: Snapshot | null): boolean {
  if (shown && incoming && shown.id === incoming.id) {
    const was = shown.v ?? 0;
    const now = incoming.v ?? 0;
    if (now < was) return false;
    if (now === was && ticket < gate.applied) return false;
  } else if (ticket < gate.applied) {
    return false;
  }
  gate.applied = Math.max(gate.applied, ticket);
  return true;
}
