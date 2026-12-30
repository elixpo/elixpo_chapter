import { type NextRequest, NextResponse } from "next/server";

export const config = {
  matcher: [
    "/chat/:path*",
    "/studio/:path*",
    "/library/:path*",
    "/projects/:path*",
    "/settings/:path*",
    "/code/:path*",
    "/skills/:path*",
    "/tasks/:path*",
  ],
};

/**
 * Sends signed-out visitors to sign in before an app page loads. This is only a
 * convenience: every API route checks the session itself.
 */
export function middleware(request: NextRequest) {
  if (process.env.NODE_ENV !== "production" && process.env.DEV_SKIP_AUTH === "true") {
    return NextResponse.next();
  }
  if (request.cookies.has("elixpo_session")) return NextResponse.next();
  const login = new URL("/api/auth/login", request.url);
  login.searchParams.set("next", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(login);
}
