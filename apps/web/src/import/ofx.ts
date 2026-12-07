// OFX bank/card statements: 1.x SGML (leaf tags often unclosed) and 2.x XML. QFX and Web Connect .qbo are OFX too.
import { parseAmount, parseDate } from './normalize';

export type OfxTxn = { date: string; amount: string; fitid: string; payee: string; memo: string };
export type Ofx = { kind: 'ofx'; format: string; accountId: string; currency: string; transactions: OfxTxn[]; issues: string[] };

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unescape = (s: string) => s.replace(/&(\w+);/g, (m, e) => entities[e.toLowerCase()] ?? m);

/** A leaf value works in both dialects: `<TAG>value` runs to the next tag or line end. */
const leaf = (block: string, tag: string) => unescape(new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(block)?.[1]?.trim() ?? '');

export function parseOfx(text: string, name = 'OFX'): Ofx {
  // shortcut: one account per file; split multi-account downloads into statements if banks commonly send them.
  const statements = text.match(/<(CC)?STMTRS>/gi)?.length ?? 0;
  if (statements > 1) throw new Error(`it holds ${statements} accounts. Download each account as its own file.`);
  const issues: string[] = [];
  const transactions: OfxTxn[] = [];
  const blocks = text.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) ?? [];
  blocks.forEach((b, i) => {
    const rawAmount = leaf(b, 'TRNAMT');
    const date = parseDate(leaf(b, 'DTPOSTED'), 'compact');
    const amount = parseAmount(rawAmount, /^-?\d+,\d+$/.test(rawAmount)); // a few banks write 12,50
    if (!date || !amount) return issues.push(`Transaction ${i + 1}: unreadable date or amount.`);
    const payee = leaf(b, 'NAME') || leaf(b, 'PAYEE') || leaf(b, 'MEMO');
    transactions.push({ date, amount, fitid: leaf(b, 'FITID') || `${date}:${amount}:${i}`, payee, memo: leaf(b, 'MEMO') });
  });
  const credit = /<CCSTMTRS>/i.test(text);
  const ver = /<\?OFX/i.test(text) ? '2.x' : '1.x'; // 2.x files carry an <?OFX …?> XML processing instruction
  return {
    kind: 'ofx',
    format: `${name} ${ver}${credit ? ' credit card' : ''} statement`,
    accountId: leaf(text, 'ACCTID'),
    currency: leaf(text, 'CURDEF'),
    transactions,
    issues,
  };
}

/** Looks like OFX regardless of extension. */
export const isOfx = (text: string) => /^\s*OFXHEADER|<OFX>/i.test(text.slice(0, 2000));
