import { checkToken, gatewayError } from "@/lib/code/gateway";
import { json } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const { model } = await checkToken(request);
    return json({ object: "list", data: [{ id: model, object: "model", owned_by: "elixpo" }] });
  } catch (error) {
    return gatewayError(error);
  }
}
