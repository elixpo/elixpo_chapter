export interface CurrentWeather {
  datetime: string;
  temperature: number;
  condition: string;
  wind_speed: number;
}

export interface ForecastDay {
  day: string;
  date: string;
  high: number;
  low: number;
  condition: string;
}

export interface StructuredWeather {
  location: string;
  current: CurrentWeather;
  forecast: ForecastDay[];
}
