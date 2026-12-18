// What may reach the server console (Vercel logs keep it): no full phone
// numbers, no model text, no provider error messages, only error codes.
// The operator page's event log (Redis, 24 h, password) keeps the details.

/** "+43 699 111 222" -> "+43•••22". Leaves SIDs, times and short numbers alone. */
export function maskPhones(text: string): string {
  return text.replace(/(?<![\w])\+?\d[\d ()-]{5,}\d(?![\w])/g, (m) => {
    const digits = m.replace(/\D/g, "");
    if (digits.length < 7) return m;
    return `${m.startsWith("+") ? "+" : ""}${digits.slice(0, 2)}•••${digits.slice(-2)}`;
  });
}

/**
 * An error message that may be shown on the operator page or stored: never a
 * serialized Redis command (the Upstash SDK appends "command was: [...]",
 * which can hold transcript text), never a full phone number, capped in length.
 */
export function safeErrorText(err: unknown): string {
  let message = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
  const cut = message.search(/,?\s*command was\s*:/i);
  if (cut >= 0) message = message.slice(0, cut);
  message = maskPhones(message).replace(/\s+/g, " ").trim();
  if (message.length > 160) message = `${message.slice(0, 157)}...`;
  const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
  return typeof code === "number" ? `${message} (Twilio ${code})` : message || "error";
}

/** A short reference to find a failure in the server log without putting details in the answer. */
export function errorRef(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** A short, content-free description of an error: provider code or HTTP status, never its message. */
export function errorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof e.code === "number" || (typeof e.code === "string" && /^[\w-]{1,20}$/.test(e.code))) return `code ${e.code}`;
    if (typeof e.status === "number") return `HTTP ${e.status}`;
    if (typeof e.name === "string" && e.name !== "Error") return e.name;
  }
  return "error";
}
