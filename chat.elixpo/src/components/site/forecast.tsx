"use client";

import { LocateFixed } from "lucide-react";
import { useState } from "react";
import { api, message } from "@/lib/client";
import type { StructuredWeather } from "@/lib/types";

export function Forecast() {
  const [weather, setWeather] = useState<StructuredWeather | null>(null);
  const [city, setCity] = useState("");
  const [status, setStatus] = useState("");

  const load = async (lat: number, lon: number, place: string) => {
    setWeather(await api<StructuredWeather>(`/api/weather?lat=${lat}&lon=${lon}&place=${encodeURIComponent(place)}`));
    setStatus("");
  };
  const locate = () => {
    setStatus("Finding your location");
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => load(coords.latitude, coords.longitude, "Your area").catch((e) => setStatus(message(e))),
      () => setStatus("Your location is not available. Search for a city instead."),
      { timeout: 10_000 },
    );
  };
  const find = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!city.trim()) return;
    setStatus("Searching");
    try {
      const response = await fetch(
        `https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city.trim())}`,
      );
      const place = (
        (await response.json()) as {
          results?: { name: string; country?: string; latitude: number; longitude: number }[];
        }
      ).results?.[0];
      if (!place) setStatus(`No city called “${city.trim()}” was found.`);
      else await load(place.latitude, place.longitude, [place.name, place.country].filter(Boolean).join(", "));
    } catch (error) {
      setStatus(message(error));
    }
  };

  return (
    <>
      <form className="toolbar" style={{ justifyContent: "flex-start" }} onSubmit={find}>
        <input
          className="input"
          placeholder="City"
          aria-label="City"
          value={city}
          onChange={(e) => setCity(e.target.value)}
        />
        <button type="submit" className="btn btn-dark">
          Search
        </button>
        <button type="button" className="btn" onClick={locate}>
          <LocateFixed size={16} /> Use my location
        </button>
        <span className="muted" role="status">
          {status}
        </span>
      </form>
      {weather && (
        <>
          <h2 style={{ margin: "2.5rem 0 1.2rem", fontSize: "clamp(1.8rem, 3.4vw, 3rem)", letterSpacing: "-0.05em" }}>
            {weather.current.temperature}° and {weather.current.condition.toLowerCase()} in {weather.location}
          </h2>
          <div className="forecast">
            {weather.forecast.map((day) => (
              <div key={day.date}>
                <strong>{day.day}</strong>
                <p style={{ margin: "0.7rem 0 0.3rem", fontSize: "1.4rem" }}>
                  {day.high}° <span className="muted">{day.low}°</span>
                </p>
                <span className="muted">{day.condition}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
