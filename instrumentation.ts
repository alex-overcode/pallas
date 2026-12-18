// Runs once when a server instance starts (Next.js instrumentation). A
// missing or malformed PUBLIC_BASE_URL (or other required setting) stops the
// start with one clear message, instead of failing later on a live call with
// signature errors. While the app is down, Twilio's fallback TwiML Bin
// (README) still connects calls.

export async function register() {
  const { configProblems, pallasConfigProblem } = await import("./lib/env");
  // Not fatal: the HIGH flow falls back to the recorded warning.
  const pallas = pallasConfigProblem();
  if (pallas) console.error(`[pallas] ${pallas}: using the recorded warning instead of the agent`);
  const problems = configProblems();
  if (problems.length) {
    const message = `Pallas is not configured:\n  - ${problems.join("\n  - ")}\nSee .env.example.`;
    console.error(message);
    throw new Error(message);
  }
}
