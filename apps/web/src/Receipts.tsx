import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { fmtDate, today } from './dates';
import { fromUnits, money, toUnits } from './money';
import { Empty, PageHeader, toast } from './ui';

export type Purchase = {
  id: string; // its journal entry
  date: string;
  memo: string | null;
  total: string;
  gst: string;
  receipts: number;
  supplier_gst: string | null;
  needs_receipt: boolean;
  needs_gst_number: boolean;
};
type Receipt = { id: string; name: string; type: string };

/** What the browser accepts for a GST number, with or without spaces and the RT part. */
const gstInput = { name: 'supplier_gst', pattern: '[0-9]{5} ?[0-9]{4}( ?[Rr][Tt] ?[0-9]{4})?', title: '9 digits, often followed by RT0001', placeholder: '123456789 RT0001' };
const MAX = 5 * 1024 * 1024;
const LONGEST = 2000; // pixels: small print stays readable, and a photo comes to well under 1 MB

/** Shrinks a photo to a JPEG, which also drops where it was taken. PDFs go as they are. */
async function prepare(file: File): Promise<Blob> {
  if (file.type === 'application/pdf') return file;
  try {
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, LONGEST / Math.max(img.width, img.height));
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#fff'; // a see-through PNG would turn black
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.8));
    if (blob) return blob;
  } catch {
    // fall through to the message below
  }
  throw new Error("Ledger can't read that file. Use a photo or a PDF.");
}

const base64 = (blob: Blob) =>
  new Promise<string>((done, fail) => {
    const r = new FileReader();
    r.onload = () => done(String(r.result).split(',')[1] ?? '');
    r.onerror = () => fail(new Error("Ledger can't read that file."));
    r.readAsDataURL(blob);
  });

export async function addReceipt(entryId: string, file: File) {
  const blob = await prepare(file);
  if (blob.size > MAX) throw new Error('That file is over 5 MB. Try a photo of it instead.');
  await api(`/entries/${entryId}/receipts`, { name: file.name || 'receipt', data: await base64(blob) });
}

/** Adds the receipt chosen on an expense or bill form. The purchase is already recorded, so a failure here must not look like one there. */
export async function addReceiptAfter(entryId: string, file: File | undefined, saved: string) {
  if (!file?.size) return toast(saved);
  try {
    await addReceipt(entryId, file);
    toast(`${saved} Receipt saved.`);
  } catch (err) {
    toast(`${saved} The receipt wasn't: ${(err as Error).message} Add it from Books → Receipts.`);
  }
}

/** The receipt and supplier's GST number, on the expense and bill forms. The number is asked for only when the CRA wants it. */
export function ReceiptFields({ amount, gst }: { amount: string; gst: string }) {
  const g = toUnits(gst || '0') ?? 0n;
  const total = (toUnits(amount || '0') ?? 0n) + g;
  return (
    <>
      <label className="field">
        Receipt (photo or PDF)
        <input name="receipt" type="file" accept="image/*,application/pdf" />
      </label>
      {g > 0n && total >= toUnits('100')! && (
        <label className="field">
          Supplier's GST number
          <input {...gstInput} aria-describedby="supplier-gst-help" />
          <span id="supplier-gst-help" className="muted">
            It's on the receipt. The CRA wants it on purchases of $100 or more before you claim the GST back. You can add it later.
          </span>
        </label>
      )}
    </>
  );
}

/** Books: how many of this year's purchases still need a receipt. */
export function ReceiptsNote() {
  const [n, setN] = useState<number>();
  useEffect(() => void api<Purchase[]>(`/purchases?year=${today().slice(0, 4)}`).then((ps) => setN(ps.filter((p) => p.needs_receipt).length), () => {}), []);
  if (n === undefined) return null;
  return (
    <p className="lead">
      <a href="#/receipts">Receipts</a>: {n ? `${n} of this year's purchases ${n === 1 ? 'needs' : 'need'} one` : 'none missing this year'}
    </p>
  );
}

const thisYear = Number(today().slice(0, 4));

/** Every purchase in a year, and which still need a receipt or the supplier's GST number. */
export function Receipts() {
  const [year, setYear] = useState(thisYear);
  const [list, setList] = useState<Purchase[]>();
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<Purchase>();
  const [error, setError] = useState('');
  const load = () => api<Purchase[]>(`/purchases?year=${year}`).then((r) => (setList(r), setError('')), (e: Error) => setError(e.message));
  useEffect(() => void load(), [year]);
  const missing = (list ?? []).filter((p) => p.needs_receipt || p.needs_gst_number);
  const shown = all ? list : missing;
  const atRisk = missing.reduce((t, p) => t + toUnits(p.gst)!, 0n);

  return (
    <>
      <PageHeader title="Receipts">
        <select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[0, 1, 2, 3, 4, 5, 6].map((n) => (
            <option key={n}>{thisYear - n}</option>
          ))}
        </select>
        <select aria-label="Show" value={all ? 'all' : 'missing'} onChange={(e) => setAll(e.target.value === 'all')}>
          <option value="missing">Missing something</option>
          <option value="all">All purchases</option>
        </select>
      </PageHeader>
      {error && <p role="alert">{error}</p>}
      <p className="muted">The CRA can ask for receipts, usually for six years. A clear photo or PDF here means you can always find them.</p>
      {list && missing.length > 0 && atRisk > 0n && (
        <p className="lead">
          <strong>{money(fromUnits(atRisk))}</strong> of GST you claim back is on purchases missing something.
        </p>
      )}
      {shown && (
        <section className="card flush">
          {shown.length ? (
            <table className="list-table stack">
              <thead>
                <tr>
                  <th>Purchase</th>
                  <th>Date</th>
                  <th className="num">Total</th>
                  <th>Needs</th>
                  <th className="c-del" />
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => (
                  <tr key={p.id}>
                    <td className="main">{p.memo ?? 'Purchase'}</td>
                    <td data-label="Date">{fmtDate(p.date)}</td>
                    <td className="num" data-label="Total">
                      {money(p.total)}
                    </td>
                    <td data-label="Needs">{[p.needs_receipt && 'Receipt', p.needs_gst_number && 'GST number'].filter(Boolean).join(', ') || <span className="pill posted">Complete</span>}</td>
                    <td className="act">
                      <button className="button" onClick={() => setOpen(p)} aria-label={`${p.needs_receipt || p.needs_gst_number ? 'Add to' : 'Open'} ${p.memo ?? 'purchase'}`}>
                        {p.needs_receipt || p.needs_gst_number ? 'Add' : 'Open'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty title={list?.length ? 'Nothing missing' : `No purchases in ${year}`}>
              <p>{list?.length ? 'Every purchase has its receipt.' : 'Expenses and bills show up here once you record them.'}</p>
            </Empty>
          )}
        </section>
      )}
      {open && <PurchaseReceipts purchase={open} onClose={() => (setOpen(undefined), load())} />}
    </>
  );
}

function PurchaseReceipts({ purchase, onClose }: { purchase: Purchase; onClose: () => void }) {
  const panel = useRef<HTMLDialogElement>(null);
  const [files, setFiles] = useState<Receipt[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = () => api<Receipt[]>(`/entries/${purchase.id}/receipts`).then(setFiles, (e: Error) => setError(e.message));
  useEffect(() => (panel.current?.showModal(), void load()), []);
  const asksGst = toUnits(purchase.gst)! > 0n;

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError('');
    try {
      await fn();
      toast(done);
      await load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function saveGst(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const supplier_gst = String(new FormData(e.currentTarget).get('supplier_gst')).trim();
    if (await act(() => api(`/entries/${purchase.id}/supplier-gst`, { supplier_gst }, 'PUT'), 'GST number saved.')) panel.current?.close();
  }

  return (
    <dialog ref={panel} className="side-panel" aria-labelledby="receipt-title" onClose={onClose}>
      <div className="receipt-panel">
        <h2 id="receipt-title">{purchase.memo ?? 'Purchase'}</h2>
        <p className="muted">
          {fmtDate(purchase.date)} · {money(purchase.total)}
          {asksGst && `, with ${money(purchase.gst)} GST`}
        </p>
        {error && <p role="alert">{error}</p>}
        {files?.map((f) => (
          <figure key={f.id} className="receipt">
            <a href={`/api/receipts/${f.id}/file`} target="_blank" rel="noreferrer">
              {f.type === 'application/pdf' ? `Open ${f.name}` : <img src={`/api/receipts/${f.id}/file`} alt={`Receipt: ${f.name}`} />}
            </a>
            <button type="button" className="link" disabled={busy} onClick={() => confirm('Remove this receipt? This deletes the file.') && act(() => api(`/receipts/${f.id}`, undefined, 'DELETE'), 'Receipt removed.')}>
              Remove
            </button>
          </figure>
        ))}
        <label className="field">
          {files?.length ? 'Add another page' : 'Add a photo or PDF'}
          <input
            type="file"
            accept="image/*,application/pdf"
            disabled={busy}
            onChange={async (e) => {
              const input = e.currentTarget;
              const file = input.files?.[0];
              if (file) await act(() => addReceipt(purchase.id, file), 'Receipt saved.');
              input.value = ''; // the same file can be chosen again after a failure
            }}
          />
        </label>
        {asksGst && (
          <form onSubmit={saveGst}>
            <label className="field">
              Supplier's GST number
              <input {...gstInput} defaultValue={purchase.supplier_gst ?? ''} />
            </label>
            <button className="button" disabled={busy}>
              Save number
            </button>
          </form>
        )}
        <div className="panel-footer">
          <button type="button" className="button primary" onClick={() => panel.current?.close()}>
            Done
          </button>
        </div>
      </div>
    </dialog>
  );
}
