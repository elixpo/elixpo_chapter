import { getCached, setCache } from "@/lib/kv";
import { errorResponse, HttpError, json } from "@/lib/server/http";
import type { StructuredWeather } from "@/lib/types";
import { getStructuredWeather } from "@/lib/weather";

export async function GET(request: Request) {
  try {
    const query = new URL(request.url).searchParams;
    const lat = Number(query.get("lat"));
    const lon = Number(query.get("lon"));
    const place = (query.get("place") ?? "Your area").slice(0, 80);
    if (!query.get("lat") || !query.get("lon") || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) {
      throw new HttpError(400, "A latitude and longitude are required.", "bad_request");
    }
    const key = `weather:v2:${lat.toFixed(1)}:${lon.toFixed(1)}`;
    const cached = await getCached<StructuredWeather>(key);
    if (cached) return json({ ...cached, location: place });
    const weather = await getStructuredWeather(lat, lon, place);
    if (!weather) throw new HttpError(502, "The forecast is not available right now.", "provider");
    await setCache(key, weather);
    return json(weather);
  } catch (error) {
    return errorResponse(error);
  }
}
