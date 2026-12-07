// Turns the many ways exports write amounts and dates into the API's exact forms.
import { fromUnits, toUnits } from '../money';

/**
 * '1,234.56', '(1,234.56)', '-$1,234.56', '1.234,56' (decimalComma), '12.50 CR' → exact API string, or null if unreadable.
 * Accounting signs: CR and parentheses are negative, DR positive.
 */
export function parseAmount(raw: string, decimalComma = false): string | null {
  let s = raw.trim().replace(/[\s ']/g, '');
  if (!s) return null;
  let negative = false;
  const suffix = /(CR|DR)$/i.exec(s);
  if (suffix) {
    negative = suffix[1].toUpperCase() === 'CR';
    s = s.slice(0, -2);
  }
  if (/^\(.*\)$/.test(s)) {
    negative = !negative;
    s = s.slice(1, -1);
  }
  if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  s = s.replace(/^[A-Za-z]{3}|[A-Za-z]{3}$/g, '').replace(/[$€£¥]/g, ''); // USD, CAD, symbols
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) s = s.slice(1);
  s = decimalComma ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return null;
  const units = toUnits(s.endsWith('.') ? s.slice(0, -1) : s);
  return units === null ? null : fromUnits(negative ? -units : units);
}

/** True when most samples look like '1.234,56' or '12,5' rather than '1,234.56'. */
export function detectDecimalComma(samples: string[]) {
  let comma = 0;
  let dot = 0;
  for (const s of samples) {
    if (/\d,\d{1,2}(\D*)$/.test(s) && !/\d\.\d{1,2}(\D*)$/.test(s)) comma++;
    else if (/\d\.\d{1,2}(\D*)$/.test(s)) dot++;
  }
  return comma > dot;
}

export const dateFormats = {
  ymd: 'Year-month-day (2026-12-04)',
  mdy: 'Month/day/year (12/04/2026)',
  dmy: 'Day/month/year (04/12/2026)',
  compact: 'YYYYMMDD (20261204)',
  text: 'Month name (Dec 4, 2026 / 4-Dec-2026)',
  serial: 'Excel serial number (46360)',
};
export type DateFormat = keyof typeof dateFormats;

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');
const year4 = (y: string) => (y.length === 2 ? (Number(y) < 70 ? 2000 : 1900) + Number(y) : Number(y));

/** Validated 'YYYY-MM-DD', or null (also null for impossible dates like Feb 30). */
function ymd(y: number, m: number, d: number) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

export function parseDate(raw: string, format: DateFormat): string | null {
  const s = raw.trim().replace(/[T ]\d{1,2}:\d{2}.*$/, ''); // drop a time part
  let m: RegExpExecArray | null;
  switch (format) {
    case 'ymd':
      m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
      return m && ymd(+m[1], +m[2], +m[3]);
    case 'mdy':
      m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s);
      return m && ymd(year4(m[3]), +m[1], +m[2]);
    case 'dmy':
      m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s);
      return m && ymd(year4(m[3]), +m[2], +m[1]);
    case 'compact':
      m = /^(\d{4})(\d{2})(\d{2})/.exec(s); // OFX dates carry time and zone after the first 8 digits
      return m && ymd(+m[1], +m[2], +m[3]);
    case 'text': {
      m = /^(\d{1,2})[ -]([A-Za-z]{3,})\.?[ ,-]+(\d{4}|\d{2})$/.exec(s) ?? null;
      if (m) return monthDate(m[2], m[1], m[3]);
      m = /^([A-Za-z]{3,})\.? (\d{1,2}),? (\d{4})$/.exec(s);
      return m && monthDate(m[1], m[2], m[3]);
    }
    case 'serial': {
      if (!/^\d{4,5}(\.\d+)?$/.test(s)) return null;
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86400000); // Excel's day 0
      return ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
  }
}

function monthDate(name: string, day: string, year: string) {
  const i = months.indexOf(name.slice(0, 3).toLowerCase());
  return i < 0 ? null : ymd(year4(year), i + 1, +day);
}

/** Formats that read every non-empty sample. More than one (e.g. mdy and dmy for 03/04/2026) means the user must pick. */
export function detectDateFormats(samples: string[]): DateFormat[] {
  const filled = samples.map((s) => s.trim()).filter(Boolean);
  if (!filled.length) return [];
  return (Object.keys(dateFormats) as DateFormat[]).filter((f) => filled.every((s) => parseDate(s, f)));
}
