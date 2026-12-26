import { useEffect, useState, type FormEvent } from 'react';
import { api, type Company } from './api';
import { CostSelect, costAccount } from './Costs';
import { fmtDate, period, today } from './dates';
import { fmt, timesRate, toUnits } from './money';
import { addReceiptAfter, ReceiptFields } from './Receipts';
import { PageHeader, toast } from './ui';

type GstReturn = {
  from: string;
  to: string;
  line101: string;
  line105: string;
  line108: string;
  line109: string;
  paid: { id: string; date: string } | null;
};

const lastPeriod = {
  monthly: 'last-month',
  quarterly: 'last-quarter',
  annual: 'last-year',
} as const;

/** The GST34 return for a period: the numbers to type into CRA's GST/HST NETFILE, then record it as filed. */
export function Gst({ company }: { company: Company }) {
  const [{ from, to }, setRange] = useState(period(lastPeriod[company.gst_period]));
  const [r, setR] = useState<GstReturn>();
  const [error, setError] = useState('');
  const load = () => api<GstReturn>(`/reports/gst?from=${from}&to=${to}`).then(setR, (e: Error) => setError(e.message));
  useEffect(() => void (from && to && from <= to && load()), [from, to]);

  async function record() {
    try {
      await api('/reports/gst/pay', { from, to });
      toast(toUnits(r!.line109)! < 0n ? 'GST refund recorded as received into checking.' : 'GST return recorded as paid from checking.');
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const refund = r && toUnits(r.line109)! < 0n;
  return (
    <>
      <PageHeader title="GST return">
        <label className="field inline">
          From
          <input type="date" value={from} onChange={(e) => setRange({ from: e.target.value, to })} />
        </label>
        <label className="field inline">
          To
          <input type="date" value={to} onChange={(e) => setRange({ from, to: e.target.value })} />
        </label>
      </PageHeader>
      {error && <p role="alert">{error}</p>}
      {!company.gst_number && <p className="muted">Add your GST registration number in Settings to charge GST on booth rent.</p>}
      {r && (
        <section className="card report-sheet">
          <h2>
            {fmtDate(r.from)} – {fmtDate(r.to)} {company.gst_number && <span className="muted">· {company.gst_number}</span>}
          </h2>
          <table>
            <tbody>
              <tr>
                <td>101</td>
                <td>Sales and other revenue</td>
                <td className="num">{fmt(r.line101)}</td>
              </tr>
              <tr>
                <td>105</td>
                <td>GST collected</td>
                <td className="num">{fmt(r.line105)}</td>
              </tr>
              <tr>
                <td>108</td>
                <td>Input tax credits (GST you paid)</td>
                <td className="num">{fmt(r.line108)}</td>
              </tr>
              <tr className="total">
                <td>109</td>
                <td>Net tax {refund ? '(refund due to you)' : 'to pay'}</td>
                <td className="num">{fmt(r.line109)}</td>
              </tr>
            </tbody>
          </table>
          {r.paid ? (
            <p className="muted">Recorded as filed on {fmtDate(r.paid.date)}.</p>
          ) : (
            <p className="row">
              <button className="button primary" onClick={record} disabled={!toUnits(r.line105) && !toUnits(r.line108)}>
                Record as filed {refund ? '(refund to checking)' : '(paid from checking)'}
              </button>
              <span className="muted">File on CRA's GST/HST NETFILE or My Business Account first.</span>
            </p>
          )}
        </section>
      )}
    </>
  );
}

/** A bill paid on the spot, with the GST on it claimed back. */
export function Expense({ company }: { company: Company }) {
  const [amount, setAmount] = useState('');
  const [gst, setGst] = useState<string>(); // undefined = work it out from the amount
  const [key] = useState(() => crypto.randomUUID()); // one expense, however many clicks
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const autoGst = company.gst_number && toUnits(amount) ? timesRate(amount, company.sales_tax_rate).replace(/(\.\d\d)00$/, '$1') : '';

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const f = Object.fromEntries(form) as Record<string, string>;
    const file = form.get('receipt') as File;
    setBusy(true);
    try {
      const { id } = await api<{ id: string }>('/expenses', {
        account_id: await costAccount(f.account),
        amount,
        gst: (gst ?? autoGst) || '0',
        paid_from: f.paid_from,
        memo: f.memo,
        supplier: f.supplier,
        supplier_gst: f.supplier_gst || undefined,
        date: f.date,
        key,
      });
      await addReceiptAfter(id, file, 'Expense recorded.');
      location.hash = '#/journal';
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="Record an expense" />
      <section className="card">
        <form className="settings-form" onSubmit={save}>
          <label className="field">
            Who you paid
            <input name="supplier" maxLength={100} />
          </label>
          <label className="field">
            What it's for
            <CostSelect />
          </label>
          <label className="field">
            Amount before GST
            <input required inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="field">
            GST paid
            <input inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={gst ?? autoGst} onChange={(e) => setGst(e.target.value)} placeholder="0.00" />
          </label>
          <ReceiptFields amount={amount} gst={gst ?? autoGst} />
          <label className="field">
            Paid from
            <select name="paid_from">
              <option value="checking">Checking</option>
              <option value="cash">Cash drawer</option>
            </select>
          </label>
          <label className="field">
            Date
            <input name="date" type="date" defaultValue={today()} required />
          </label>
          <label className="field">
            Memo
            <input name="memo" placeholder="e.g. December rent" />
          </label>
          {error && <p role="alert">{error}</p>}
          <div>
            <button className="button primary" disabled={busy}>
              Save
            </button>
          </div>
        </form>
      </section>
    </>
  );
}

type Amount = { line: string; amount: string };
type Pack = {
  year: number;
  lines: Record<string, string>;
  t2125: { income: Amount[]; cogs: Amount[]; expenses: Amount[]; net: string };
  partners: { name: string; amount: string }[];
  t4: Record<string, string>[];
  renter_t4: Record<string, string>[];
  gst: { from: string; to: string; filed: string }[];
  renters: { name: string; rent_charged: string; paid_out: string }[];
  accounts: {
    id: string;
    code: string;
    name: string;
    type: string;
    tax_line: string | null;
  }[];
  checks: string[];
};
type Partner = { effective_from: string; name: string; share: string };

const totals: Record<string, string> = {
  '8299': 'Gross business income',
  '8300': 'Opening inventory',
  '8320': 'Purchases during the year',
  '8500': 'Closing inventory',
  '8519': 'Gross profit',
  '9368': 'Total business expenses',
};
const t4Boxes = [
  ['box14', '14 Employment income'],
  ['box16', '16 CPP'],
  ['box16a', '16A CPP2'],
  ['box18', '18 EI premiums'],
  ['box22', '22 Income tax'],
  ['box24', '24 EI insurable earnings'],
  ['box26', '26 CPP pensionable earnings'],
  ['employer_cpp', 'Employer CPP'],
  ['employer_ei', 'Employer EI'],
] as const;

// CRA's boxes for self-employed barbers and hairdressers: box 14 stays blank.
const renterBoxes = [
  ['box83', 'Code 83 Gross earnings'],
  ['box24', '24 EI insurable earnings'],
  ['box18', '18 EI premiums'],
  ['employer_ei', 'Employer EI'],
] as const;

/** Saves rows as a CSV file the accountant or tax software can open. */
export function downloadCsv(name: string, rows: (string | number)[][]) {
  // A text cell starting with = + - @ would run as a formula in Excel; the leading ' keeps it text. Numbers stay numbers.
  const cell = (c: string | number) => (typeof c === 'string' && /^[=+\-@]/.test(c) && !/^-?\d/.test(c) ? `'${c}` : String(c));
  const text = rows.map((r) => r.map((c) => `"${cell(c).replaceAll('"', '""')}"`).join(',')).join('\r\n');
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })),
    download: name,
  });
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Year-end numbers for the accountant: T2125, partner shares, T4s, GST, booth renters, and what to fix first. */
export function TaxPack() {
  const thisYear = Number(today().slice(0, 4));
  const [year, setYear] = useState(thisYear - (Number(today().slice(5, 7)) < 4 ? 1 : 0)); // early in the year, last year's pack is the one due
  const [pack, setPack] = useState<Pack>();
  const [partners, setPartners] = useState<Partner[]>([]);
  const [error, setError] = useState('');
  const load = () => {
    api<Pack>(`/reports/tax-pack?year=${year}`).then(setPack, (e: Error) => setError(e.message));
    api<Partner[]>('/partners').then(setPartners);
  };
  useEffect(load, [year]);
  const label = (line: string) => totals[line] ?? pack?.lines[line] ?? '';
  const rows = (xs: Amount[]) =>
    xs.map((x) => (
      <tr key={x.line} className={totals[x.line] ? 'total' : undefined}>
        <td>{x.line}</td>
        <td>{label(x.line)}</td>
        <td className="num">{fmt(x.amount)}</td>
      </tr>
    ));

  async function mapLine(accountId: string, tax_line: string) {
    try {
      await api(`/accounts/${accountId}/tax-line`, { tax_line: tax_line || null }, 'PUT');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function saveShares(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const names = f.getAll('name').map(String);
    const shares = f.getAll('share').map(String);
    const list = names.map((name, i) => ({ name: name.trim(), share: shares[i] })).filter((p) => p.name);
    try {
      await api('/partners', { effective_from: f.get('effective_from'), partners: list }, 'PUT');
      toast('Ownership saved.');
      setError('');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (!pack) return error ? <p role="alert">{error}</p> : null;
  const t2125 = [...pack.t2125.income, ...pack.t2125.cogs, ...pack.t2125.expenses];
  const latest = partners.filter((p) => p.effective_from === partners.at(-1)?.effective_from);
  return (
    <>
      <PageHeader title={`Tax pack ${pack.year}`}>
        <select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[thisYear, thisYear - 1, thisYear - 2].map((y) => (
            <option key={y}>{y}</option>
          ))}
        </select>
        <button className="button" onClick={() => print()}>
          Print
        </button>
      </PageHeader>
      {error && <p role="alert">{error}</p>}

      {pack.checks.length > 0 && (
        <section className="card">
          <h2>Before you send this to your accountant</h2>
          <ul>
            {pack.checks.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="card report-sheet">
        <div className="card-head">
          <h2>T2125: Statement of business activities</h2>
          <button
            className="link"
            onClick={() =>
              downloadCsv(`t2125-${pack.year}.csv`, [
                ['Line', 'Description', 'Amount'],
                ...t2125.map((x) => [x.line, label(x.line), x.amount]),
                ['9369', 'Net income', pack.t2125.net],
              ])
            }
          >
            Download CSV
          </button>
        </div>
        <table>
          <tbody>
            {rows(pack.t2125.income)}
            {rows(pack.t2125.cogs)}
            {rows(pack.t2125.expenses)}
            <tr className="total">
              <td>9369</td>
              <td>Net income before adjustments</td>
              <td className="num">{fmt(pack.t2125.net)}</td>
            </tr>
          </tbody>
        </table>
        <p className="muted">Capital cost allowance (CCA) on equipment and the business-use-of-home are left to your accountant.</p>
      </section>

      <section className="card">
        <h2>Each owner's share</h2>
        <table className="list-table">
          <tbody>
            {pack.partners.map((p) => (
              <tr key={p.name}>
                <td>{p.name}</td>
                <td className="num">{fmt(p.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <form className="partners-form" onSubmit={saveShares} key={partners.length}>
          <p className="muted">Taking on a partner? Set everyone's share from the day it starts. Each owner reports their share on their own T2125.</p>
          <label className="field inline">
            From
            <input type="date" name="effective_from" required defaultValue={latest[0]?.effective_from ?? `${pack.year}-01-01`} />
          </label>
          {[...(latest.length ? latest : [{ name: 'Owner', share: '100' }]), { name: '', share: '' }, { name: '', share: '' }].map((p, i) => (
            <div className="row" key={i}>
              <input name="name" aria-label="Owner name" placeholder="Name" defaultValue={p.name} />
              <input name="share" aria-label="Share (%)" placeholder="%" inputMode="decimal" size={6} defaultValue={p.share ? Number(p.share) : ''} />
            </div>
          ))}
          <button className="button">Save shares</button>
        </form>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>T4 slips (employees)</h2>
          {pack.t4.length > 0 && (
            <button
              className="link"
              onClick={() =>
                downloadCsv(`t4-${pack.year}.csv`, [['Employee', 'SIN', ...t4Boxes.map(([, l]) => l)], ...pack.t4.map((r) => [r.name, '', ...t4Boxes.map(([k]) => r[k])])])
              }
            >
              Download CSV
            </button>
          )}
        </div>
        {pack.t4.length ? (
          <div className="table-scroll">
            <table className="list-table">
              <thead>
                <tr>
                  <th>Employee</th>
                  {t4Boxes.map(([k, l]) => (
                    <th key={k} className="num">
                      {l}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pack.t4.map((r) => (
                  <tr key={r.name}>
                    <td>{r.name}</td>
                    {t4Boxes.map(([k]) => (
                      <td key={k} className="num">
                        {fmt(r[k])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No payroll this year.</p>
        )}
        <p className="muted">SINs and addresses aren't stored here; your accountant or payroll software adds them. Check boxes 24 and 26 against CRA's yearly maximums.</p>
      </section>

      <section className="card">
        <h2>GST returns recorded</h2>
        {pack.gst.length ? (
          <ul>
            {pack.gst.map((g) => (
              <li key={g.from}>
                {fmtDate(g.from)} – {fmtDate(g.to)}, recorded {fmtDate(g.filed)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None recorded for {pack.year}.</p>
        )}
      </section>

      {pack.renters.length > 0 && (
        <section className="card">
          <h2>Booth renters</h2>
          <table className="list-table stack">
            <thead>
              <tr>
                <th>Renter</th>
                <th className="num">Rent charged, with GST</th>
                <th className="num">Paid out to them</th>
              </tr>
            </thead>
            <tbody>
              {pack.renters.map((r) => (
                <tr key={r.name}>
                  <td className="main">{r.name}</td>
                  <td className="num" data-label="Rent charged, with GST">
                    {fmt(r.rent_charged)}
                  </td>
                  <td className="num" data-label="Paid out to them">
                    {fmt(r.paid_out)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {pack.renter_t4.length > 0 && (
        <section className="card">
          <div className="card-head">
            <h2>T4 slips (chair renters)</h2>
            <button
              className="link"
              onClick={() =>
                downloadCsv(`t4-renters-${pack.year}.csv`, [
                  ['Renter', 'SIN', '14 Employment income', '28 Exempt', '29 Employment code', ...renterBoxes.map(([, l]) => l)],
                  ...pack.renter_t4.map((r) => [r.name, '', '', 'CPP/QPP', '13', ...renterBoxes.map(([k]) => r[k])]),
                ])
              }
            >
              Download CSV
            </button>
          </div>
          <table className="list-table stack">
            <thead>
              <tr>
                <th>Renter</th>
                {renterBoxes.map(([k, l]) => (
                  <th key={k} className="num">
                    {l}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pack.renter_t4.map((r) => (
                <tr key={r.name}>
                  <td className="main">{r.name}</td>
                  {renterBoxes.map(([k, l]) => (
                    <td key={k} className="num" data-label={l}>
                      {fmt(r[k])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">Leave box 14 blank, use code 13 in box 29 and mark CPP/QPP exempt in box 28. Have your accountant check these before filing.</p>
        </section>
      )}

      <section className="card">
        <h2>Which T2125 line each account goes on</h2>
        <table className="list-table stack">
          <tbody>
            {pack.accounts.map((a) => (
              <tr key={a.id}>
                <td className="main">
                  {a.code} {a.name}
                </td>
                <td>
                  <select aria-label={`T2125 line for ${a.name}`} value={a.tax_line ?? ''} onChange={(e) => mapLine(a.id, e.target.value)}>
                    <option value="">Not set ({a.type === 'income' ? 'other income' : 'other expenses'})</option>
                    {Object.entries(pack.lines)
                      .filter(([line]) => line < '8300' === (a.type === 'income'))
                      .map(([line, l]) => (
                        <option key={line} value={line}>
                          {line} {l}
                        </option>
                      ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
