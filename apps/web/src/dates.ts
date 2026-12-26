// Report periods as local 'YYYY-MM-DD' strings (en-CA formats dates that way).
const iso = (y: number, m: number, d: number) => new Date(y, m, d).toLocaleDateString('en-CA');

export const today = () => new Date().toLocaleDateString('en-CA');

export const periods = {
  'this-month': 'This month',
  'last-month': 'Last month',
  'this-quarter': 'This quarter',
  'last-quarter': 'Last quarter',
  'this-year': 'This year',
  'last-year': 'Last year',
  custom: 'Custom',
};
export type Period = keyof typeof periods;

/** First and last day of a named period containing `now`. Day 0 of next month = last day of this one. */
export function period(p: Exclude<Period, 'custom'>, now = new Date()) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const q = m - (m % 3);
  const [from, to] = {
    'this-month': [iso(y, m, 1), iso(y, m + 1, 0)],
    'last-month': [iso(y, m - 1, 1), iso(y, m, 0)],
    'this-quarter': [iso(y, q, 1), iso(y, q + 3, 0)],
    'last-quarter': [iso(y, q - 3, 1), iso(y, q, 0)],
    'this-year': [iso(y, 0, 1), iso(y, 11, 31)],
    'last-year': [iso(y - 1, 0, 1), iso(y - 1, 11, 31)],
  }[p];
  return { from, to };
}

const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
/** '2026-12-04' → 'Dec 4, 2026'. Built as a local date: `new Date('2026-12-04')` would be UTC and show Dec 3 in the Americas. */
export function fmtDate(s: string) {
  const [y, m, d] = s.split('-').map(Number);
  return dateFmt.format(new Date(y, m - 1, d));
}

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
/** '2026-12-04' → 'Fri, Dec 4', for days close to today. */
export function fmtDay(s: string) {
  const [y, m, d] = s.split('-').map(Number);
  return dayFmt.format(new Date(y, m - 1, d));
}

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** '14:30' → '2:30 p.m.', in the reader's own format. */
export const fmtTime = (hhmm: string) => clock.format(new Date(2000, 0, 1, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5))));

/** Short month names in the user's locale: ['Jan', 'Feb', …]. */
export const monthNames = Array.from({ length: 12 }, (_, i) =>
  new Intl.DateTimeFormat(undefined, { month: 'short' }).format(new Date(2000, i, 1)),
);
