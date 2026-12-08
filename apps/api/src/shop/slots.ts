/**
 * Free start times (minutes after local midnight) for one barber on one day.
 * Works in the shop's wall-clock minutes; Postgres converts to and from real instants with the shop's time zone.
 */
export function slots(
  hours: { start: number; end: number } | undefined,
  booked: [start: number, end: number][],
  minutes: number,
  opts: { step?: number; after?: number } = {},
) {
  if (!hours) return [];
  const step = opts.step ?? 15;
  const out: number[] = [];
  for (let t = hours.start; t + minutes <= hours.end; t += step)
    if (t >= (opts.after ?? 0) && booked.every(([s, e]) => t + minutes <= s || t >= e)) out.push(t);
  return out;
}

/** '09:30' or '09:30:00' → 570. */
export const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** 570 → '09:30'. */
export const fromMinutes = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
