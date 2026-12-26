/**
 * Pure scheduling math. No timers here — the host owns the timer; this module
 * only answers "what happens next, and when".
 */

export type BrowseFlow = "video" | "news";

export type Planned =
  | { kind: "browse"; flow: BrowseFlow; atMs: number; label: string }
  | { kind: "write"; atMs: number; label: string };

export type ScheduleConfig = {
  video: { enabled: boolean; times: string[] };
  news: { enabled: boolean; times: string[] };
};

/** Write windows, local time. */
export const WRITE_WINDOWS: ReadonlyArray<{ start: string; end: string }> = [
  { start: "09:00", end: "13:00" },
  { start: "16:00", end: "22:00" },
];

/** Local-midnight-safe day offset: setDate is correct across DST boundaries. */
function addDays(ms: number, days: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

export function minutesOf(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

export function atLocal(dayMs: number, minutes: number): number {
  const d = new Date(dayMs);
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d.getTime();
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Every browse slot the config enables, tagged with its flow. */
export function browseSlots(config: ScheduleConfig): { flow: BrowseFlow; minutes: number }[] {
  const slots: { flow: BrowseFlow; minutes: number }[] = [];
  if (config.video.enabled) for (const t of config.video.times) slots.push({ flow: "video", minutes: minutesOf(t) });
  if (config.news.enabled) for (const t of config.news.times) slots.push({ flow: "news", minutes: minutesOf(t) });
  const seen = new Set<string>();
  return slots
    .filter((s) => {
      const key = `${s.flow}:${s.minutes}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.minutes - b.minutes);
}

/** Next browse slot strictly after `nowMs`, scanning today then tomorrow. */
export function nextBrowseAt(config: ScheduleConfig, nowMs: number): { atMs: number; flow: BrowseFlow } | null {
  const slots = browseSlots(config);
  if (!slots.length) return null;
  const day = startOfLocalDay(nowMs);
  for (let offset = 0; offset <= 1; offset += 1) {
    for (const slot of slots) {
      const at = atLocal(addDays(day, offset), slot.minutes);
      if (at > nowMs) return { atMs: at, flow: slot.flow };
    }
  }
  return null;
}

/**
 * Next write time: a random minute inside the next window that still has room.
 * `random` is injectable so tests are deterministic. The pick never lands on
 * the window's end minute, and the floor minute keeps at least 60 s of headroom.
 */
export function nextWriteAt(nowMs: number, random: () => number = Math.random): number | null {
  const day = startOfLocalDay(nowMs);
  for (let offset = 0; offset <= 1; offset += 1) {
    for (const window of WRITE_WINDOWS) {
      const start = atLocal(addDays(day, offset), minutesOf(window.start));
      const end = atLocal(addDays(day, offset), minutesOf(window.end));
      let from = Math.max(start, nowMs + 60_000); // never in the past, keep 1 min of headroom
      from = Math.ceil(from / 60_000) * 60_000; // align to a minute boundary
      if (from >= end) continue;
      const spanMinutes = Math.floor((end - from) / 60_000);
      const sample = Number(random());
      const normalized = Number.isFinite(sample) ? Math.max(0, Math.min(sample, 0.999999999999)) : 0;
      const pick = Math.min(Math.floor(normalized * spanMinutes), spanMinutes - 1);
      return from + pick * 60_000;
    }
  }
  return null;
}

export type PlanOptions = {
  /** When true (already wrote successfully today and nothing new), skip the write candidate. */
  skipWrite?: boolean;
};

/** The earliest thing to do next, browse or write. */
export function planNext(
  config: ScheduleConfig,
  nowMs: number,
  random: () => number = Math.random,
  options: PlanOptions = {},
): Planned | null {
  const browse = nextBrowseAt(config, nowMs);
  const write = options.skipWrite ? null : nextWriteAt(nowMs, random);
  const candidates: Planned[] = [];
  if (browse !== null) {
    candidates.push({ kind: "browse", flow: browse.flow, atMs: browse.atMs, label: browse.flow });
  }
  if (write !== null) candidates.push({ kind: "write", atMs: write, label: "write" });
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.atMs - b.atMs);
  return candidates[0];
}

/** "HH:MM" in local time, for logs and status output. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "YYYY-MM-DD HH:mm" in local time, for memory prompts. */
export function formatWhen(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatClock(ms)}`;
}
