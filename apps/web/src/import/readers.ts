// Reads an uploaded file into rows of text. Parsing happens in the browser; the raw file never leaves it.
import Papa from 'papaparse';
import { isIif, parseIif, type Iif } from './iif';
import { isOfx, parseOfx, type Ofx } from './ofx';

export type Table = { kind: 'table'; format: string; headers: string[]; rows: string[][] };
export type Parsed = Table | Ofx | Iif;

const SHEET = /\.(xlsx|xlsm|xls|ods)$/i;
const OFX = /\.(ofx|qfx|qbo)$/i;

export async function readFile(file: File): Promise<Parsed> {
  if (SHEET.test(file.name)) return parseWorkbook(await file.arrayBuffer());
  const text = decode(await file.arrayBuffer());
  if (OFX.test(file.name)) return parseOfx(text, file.name.split('.').pop()!.toUpperCase());
  if (/\.iif$/i.test(file.name)) return parseIif(text);
  return parseText(text);
}

/** UTF-8 when valid, else Windows-1252 (what older Windows exports, e.g. Sage 50, often write). */
export function decode(buf: ArrayBuffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

/** Text files are sniffed, so an OFX saved as .txt still reads as OFX. */
export function parseText(text: string): Parsed {
  return isOfx(text) ? parseOfx(text) : isIif(text) ? parseIif(text) : parseDelimited(text);
}

/** CSV, TSV, semicolon- or pipe-separated; delimiter detected. */
export function parseDelimited(text: string): Table {
  const { data, meta } = Papa.parse<string[]>(text.replace(/^﻿/, ''), { skipEmptyLines: 'greedy' });
  const names: Record<string, string> = { ',': 'CSV', '\t': 'TSV', ';': 'Semicolon-separated', '|': 'Pipe-separated' };
  return toTable(data, names[meta.delimiter] ?? 'Delimited text');
}

/** SheetJS is ~400 KB, so it loads only when a spreadsheet is opened. */
export async function parseWorkbook(buf: ArrayBuffer): Promise<Table> {
  const { read, utils } = await import('xlsx');
  const wb = read(buf, { type: 'array' });
  // shortcut: first sheet with data only; add a sheet picker if multi-sheet workbooks show up.
  for (const name of wb.SheetNames) {
    const rows = utils.sheet_to_json<string[]>(wb.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false });
    if (rows.length) return toTable(rows.map((r) => r.map(String)), `Excel (${name})`);
  }
  return { kind: 'table', format: 'Excel', headers: [], rows: [] };
}

/**
 * Bank exports often put account details above the real header. The header is the first row
 * with as many filled cells as the most common row length.
 */
function toTable(raw: string[][], format: string): Table {
  const rows = raw.map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean));
  const filled = (r: string[]) => r.filter(Boolean).length;
  const counts = new Map<number, number>();
  for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
  const width = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
  const at = Math.max(0, rows.findIndex((r) => r.length === width && filled(r) >= Math.min(2, width)));
  const headers = (rows[at] ?? []).map((h, i) => h || `Column ${i + 1}`);
  const body = rows.slice(at + 1).map((r) => headers.map((_, i) => r[i] ?? ''));
  return { kind: 'table', format, headers, rows: body };
}
