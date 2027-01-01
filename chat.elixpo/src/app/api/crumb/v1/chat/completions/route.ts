import { completions, gatewayError } from "@/lib/code/gateway";

/** Models for Crumb. It signs in with a gateway key, not with a session cookie. */
export async function POST(request: Request) {
  try {
    return await completions(request);
  } catch (error) {
    return gatewayError(error);
  }
}
