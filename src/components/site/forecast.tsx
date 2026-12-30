"use client";

import {
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSun,
  LocateFixed,
  Search,
  Snowflake,
  Sun,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, message } from "@/lib/client";
import type { StructuredWeather } from "@/lib/types";

const CITIES = ["Kolkata", "London", "New York", "Tokyo", "São Paulo", "Nairobi", "Sydney", "Berlin"];
/** Time zones that still use a city's former name. */
const RENAMED: Record<string, string> = { Calcutta: "Kolkata", Saigon: "Ho Chi Minh City", Katmandu: "Kathmandu" };

/** A city in the visitor's time zone. It only decides what to show first. */
function likelyCity() {
  const [area, ...rest] = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/");
  const city = rest.at(-1)?.replaceAll("_", " ");
  return !city || area === "Etc" ? "London" : (RENAMED[city] ?? city);
}

function Sky({ condition, size = 22 }: { condition: string; size?: number }) {
  const words = condition.toLowerCase();
  const Icon = words.includes("thunder")
    ? CloudLightning
    : words.includes("snow")
      ? Snowflake
      : /rain|drizzle/.test(words)
        ? CloudRain
        : words.includes("fog")
          ? CloudFog
          : words.includes("partly")
            ? CloudSun
            : words.includes("overcast")
              ? Cloud
              : Sun;
  return <Icon size={size} aria-hidden="true" />;
}

export function Forecast() {
  const [weather, setWeather] = useState<StructuredWeather | null>(null);
  const [city, setCity] = useState("");
  const [status, setStatus] = useState("Loading the forecast");

  const load = useCallback(async (lat: number, lon: number, place: string) => {
    setWeather(await api<StructuredWeather>(`/api/weather?lat=${lat}&lon=${lon}&place=${encodeURIComponent(place)}`));
    setStatus("");
  }, []);
  const find = useCallback(
    async (name: string) => {
      setStatus(`Looking up ${name}`);
      try {
        const response = await fetch(
          `https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(name)}`,
        );
        const { results } = (await response.json()) as {
          results?: { name: string; country?: string; latitude: number; longitude: number }[];
        };
        const place = results?.[0];
        if (!place) setStatus(`No city called “${name}” was found.`);
        else await load(place.latitude, place.longitude, [place.name, place.country].filter(Boolean).join(", "));
      } catch (error) {
        setStatus(message(error));
      }
    },
    [load],
  );
  useEffect(() => {
    find(likelyCity());
  }, [find]);

  const locate = () => {
    setStatus("Finding your location");
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => load(coords.latitude, coords.longitude, "your area").catch((e) => setStatus(message(e))),
      () => setStatus("Your location is not available. Search for a city instead."),
      { timeout: 10_000 },
    );
  };

  const low = weather ? Math.min(...weather.forecast.map((d) => d.low)) : 0;
  const span = weather ? Math.max(1, Math.max(...weather.forecast.map((d) => d.high)) - low) : 1;
  return (
    <>
      <form
        className="toolbar toolbar-start"
        onSubmit={(event) => {
          event.preventDefault();
          if (city.trim()) find(city.trim());
        }}
      >
        <label className="search-field">
          <Search size={16} />
          <input
            type="search"
            placeholder="Find a city"
            aria-label="City"
            value={city}
            onChange={(e) => setCity(e.target.value)}
          />
        </label>
        <button type="button" className="btn" onClick={locate}>
          <LocateFixed size={16} /> Use my location
        </button>
        <span className="muted" role="status">
          {status}
        </span>
      </form>
      <div className="chips" role="group" aria-label="Cities">
        {CITIES.map((name) => (
          <button type="button" key={name} aria-pressed={weather?.location.startsWith(name)} onClick={() => find(name)}>
            {name}
          </button>
        ))}
      </div>
      {weather && (
        <section className="weather" aria-label={`Weather in ${weather.location}`}>
          <div className="weather-now">
            <Sky condition={weather.current.condition} size={54} />
            <p>{weather.location}</p>
            <strong>{weather.current.temperature}°</strong>
            <span>{weather.current.condition}</span>
            <small>
              Wind {Math.round(weather.current.wind_speed)} km/h. High {weather.forecast[0].high}°, low{" "}
              {weather.forecast[0].low}°.
            </small>
            <Link
              className="btn btn-small"
              href={`/chat/new?q=${encodeURIComponent(`Plan an outdoor weekend in ${weather.location} around this week's weather`)}`}
            >
              Plan a weekend
            </Link>
          </div>
          <ol className="weather-week">
            {weather.forecast.map((day, index) => (
              <li key={day.date}>
                <strong>{index === 0 ? "Today" : day.day}</strong>
                <Sky condition={day.condition} />
                <span className="muted">{day.condition}</span>
                <span className="weather-range">
                  <small>{day.low}°</small>
                  <span aria-hidden="true">
                    <i
                      style={{
                        left: `${((day.low - low) / span) * 100}%`,
                        right: `${100 - ((day.high - low) / span) * 100}%`,
                      }}
                    />
                  </span>
                  <b>{day.high}°</b>
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
