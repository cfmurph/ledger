// Report periods as local 'YYYY-MM-DD' strings (en-CA formats dates that way).
const iso = (y: number, m: number, d: number) => new Date(y, m, d).toLocaleDateString('en-CA');

export const today = () => new Date().toLocaleDateString('en-CA');

export const periods = {
  'this-month': 'This month',
  'this-quarter': 'This quarter',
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
    'this-quarter': [iso(y, q, 1), iso(y, q + 3, 0)],
    'this-year': [iso(y, 0, 1), iso(y, 11, 31)],
    'last-year': [iso(y - 1, 0, 1), iso(y - 1, 11, 31)],
  }[p];
  return { from, to };
}
