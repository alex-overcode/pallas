// Password for the operator page and its API (HTTP Basic auth, any user name).
// The caregiver page /d/<token> and Twilio webhooks are not covered: they
// have their own protection (random token, Twilio signature).

import { NextResponse, type NextRequest } from "next/server";

export function proxy(request: NextRequest) {
  const password = process.env.OPERATOR_PASSWORD;
  if (!password) {
    return new NextResponse("Set OPERATOR_PASSWORD to open the operator page", { status: 503 });
  }
  const header = request.headers.get("authorization") ?? "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    let decoded: string;
    try {
      decoded = atob(encoded);
    } catch {
      return new NextResponse("Authentication required", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="Pallas operator"' },
      });
    }
    const given = decoded.slice(decoded.indexOf(":") + 1);
    if (safeEqual(given, password)) return NextResponse.next();
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Pallas operator"' },
  });
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const config = {
  matcher: ["/operator/:path*", "/api/operator/:path*", "/api/calls/:path*"],
};
