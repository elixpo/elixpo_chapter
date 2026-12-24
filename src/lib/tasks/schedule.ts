/** When a task runs. Shared by the server and the Tasks page, so it imports nothing. */

export const REPEATS = {
  once: "Once",
  daily: "Every day",
  weekdays: "Every weekday",
  weekly: "Every week",
  monthly: "Every month",
} as const;
export type Repeat = keyof typeof REPEATS;
export const isRepeat = (value: unknown): value is Repeat => typeof value === "string" && Object.hasOwn(REPEATS, value);

export interface Schedule {
  repeat: Repeat;
  /** "HH:MM" on the person's clock. */
  time: string;
  /** IANA name, such as "Europe/Berlin". */
  zone: string;
  /** "YYYY-MM-DD", for once. */
  date?: string | null;
  /** 0 is Sunday, for weekly. */
  days?: number[];
  /** 1 to 31, for monthly. A shorter month uses its last day. */
  monthDay?: number | null;
}

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_MS = 86_400_000;

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The clock in a zone at one moment, written as if it were UTC. */
function wallClock(at: number, zone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

const offset = (at: number, zone: string) => wallClock(at, zone) - Math.floor(at / 1000) * 1000;

/**
 * The moment a clock in the zone shows `wall`. When the clocks go back and it
 * shows that time twice, the first one counts. When they go forward and skip it,
 * the task runs as much later as was skipped: 02:30 becomes 03:30.
 */
function toInstant(wall: number, zone: string): number {
  const before = offset(wall - DAY_MS, zone);
  const after = offset(wall + DAY_MS, zone);
  const first = wall - before;
  if (offset(first, zone) === before) return first;
  const second = wall - after;
  return offset(second, zone) === after ? second : first;
}

const lastOfMonth = (day: Date) => new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();

function runsOn(day: Date, schedule: Schedule): boolean {
  switch (schedule.repeat) {
    case "once":
      return day.toISOString().slice(0, 10) === schedule.date;
    case "daily":
      return true;
    case "weekdays":
      return day.getUTCDay() >= 1 && day.getUTCDay() <= 5;
    case "weekly":
      return schedule.days?.includes(day.getUTCDay()) ?? false;
    case "monthly":
      return day.getUTCDate() === Math.min(schedule.monthDay ?? 1, lastOfMonth(day));
  }
}

/** The first run after a moment, or null when there is none. */
export function nextRun(schedule: Schedule, after = Date.now()): number | null {
  const [hour, minute] = schedule.time.split(":").map(Number);
  const clock = (hour * 60 + minute) * 60_000;
  if (schedule.repeat === "once") {
    const at = toInstant(Date.parse(`${schedule.date}T00:00:00Z`) + clock, schedule.zone);
    return at > after ? at : null;
  }
  const today = Math.floor(wallClock(after, schedule.zone) / DAY_MS) * DAY_MS;
  // From the day before, because a skipped hour can push a run past midnight.
  for (let n = -1; n <= 63; n++) {
    const day = today + n * DAY_MS;
    if (!runsOn(new Date(day), schedule)) continue;
    const at = toInstant(day + clock, schedule.zone);
    if (at > after) return at;
  }
  return null;
}

/** What is wrong with a schedule, or null. */
export function scheduleProblem(schedule: Schedule): string | null {
  if (!isRepeat(schedule.repeat)) return "Choose how often the task runs.";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time ?? "")) return "Give the time as HH:MM.";
  if (!isTimeZone(schedule.zone)) return "Choose a time zone from the list.";
  if (schedule.repeat === "once") {
    const at = /^\d{4}-\d\d-\d\d$/.test(schedule.date ?? "") ? new Date(`${schedule.date}T00:00:00Z`) : null;
    if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== schedule.date) {
      return "Give the date as YYYY-MM-DD.";
    }
  }
  if (schedule.repeat === "weekly") {
    const days = schedule.days ?? [];
    if (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
      return "Choose at least one day of the week.";
    }
  }
  if (schedule.repeat === "monthly") {
    const day = schedule.monthDay ?? 0;
    if (!Number.isInteger(day) || day < 1 || day > 31) return "Choose a day of the month from 1 to 31.";
  }
  return null;
}

const ordinal = (n: number) =>
  `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** "Every weekday at 08:00" */
export function whenText(schedule: Schedule): string {
  const at = `at ${schedule.time}`;
  switch (schedule.repeat) {
    case "once": {
      const day = new Date(`${schedule.date}T00:00:00Z`);
      return `Once on ${day.toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" })} ${at}`;
    }
    case "weekly": {
      const days = [...(schedule.days ?? [])].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((day) => DAYS[day]);
      const last = days.pop();
      return `Every ${days.length ? `${days.join(", ")} and ${last}` : last} ${at}`;
    }
    case "monthly":
      return `On the ${ordinal(schedule.monthDay ?? 1)} of every month ${at}`;
    default:
      return `${REPEATS[schedule.repeat]} ${at}`;
  }
}

/** A moment on the clock of the task's zone, such as "Mon 4 Jan, 08:00". */
export const showTime = (at: number, zone: string) =>
  new Date(at).toLocaleString("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
