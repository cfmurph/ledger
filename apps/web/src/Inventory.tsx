import { useRef, useState, type FormEvent } from 'react';
import { api, newKey, type Product } from './api';
import { Products } from './Catalog';
import { money, fromUnits, toUnits } from './money';
import { toast } from './ui';

type Mode = { product: Product; kind: 'receive' | 'count'; reload: () => void; key?: string };

/** Products with stock: receive deliveries (moves average cost) and record counts (books shrinkage). */
export function Inventory() {
  const [mode, setMode] = useState<Mode | null>(null);
  const [error, setError] = useState('');
  const panel = useRef<HTMLDialogElement>(null);
  const open = (m: Mode) => (setMode({ ...m, key: newKey() }), setError(''), panel.current?.showModal());

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    const { product, kind, reload, key } = mode!;
    try {
      if (kind === 'receive') {
        await api(`/products/${product.id}/receive`, { qty: Number(f.qty), unit_cost: f.unit_cost, gst: f.gst || '0', paid_from: f.paid_from, key });
        toast(`Received ${f.qty} × ${product.name}.`);
      } else {
        const r = await api<{ diff: number }>(`/products/${product.id}/count`, { counted: Number(f.counted) });
        toast(r.diff ? `${product.name}: ${r.diff > 0 ? '+' : ''}${r.diff} booked.` : `${product.name}: count matches.`);
      }
      panel.current?.close();
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <Products
        columns={[
          {
            label: 'On hand',
            num: true,
            cell: (p) => (
              <>
                {p.on_hand <= p.reorder_at && p.active && <span className="pill draft">Reorder</span>} {p.on_hand}
              </>
            ),
          },
          { label: 'Avg cost', num: true, cell: (p) => money(p.avg_cost) },
          { label: 'Stock value', num: true, cell: (p) => money(fromUnits((toUnits(p.avg_cost) ?? 0n) * BigInt(Math.max(p.on_hand, 0)))) },
        ]}
        actions={(p, reload) => (
          <>
            <button className="link" onClick={() => open({ product: p, kind: 'receive', reload })}>
              Receive stock
            </button>
            <button className="link" onClick={() => open({ product: p, kind: 'count', reload })}>
              Count stock
            </button>
          </>
        )}
      />
      <dialog ref={panel} className="side-panel" aria-labelledby="stock-title" onClose={() => setMode(null)}>
        <form key={`${mode?.product.id}${mode?.kind}`} onSubmit={save}>
          <h2 id="stock-title">
            {mode?.kind === 'receive' ? 'Receive' : 'Count'} {mode?.product.name}
          </h2>
          {mode?.kind === 'receive' ? (
            <>
              <label className="field">
                Quantity received
                <input name="qty" required inputMode="numeric" pattern="[1-9]\d*" />
              </label>
              <label className="field">
                Cost per item
                <input name="unit_cost" required inputMode="decimal" pattern="\d+(\.\d{1,4})?" />
              </label>
              <label className="field">
                GST paid on the invoice
                <input name="gst" inputMode="decimal" pattern="\d+(\.\d{1,2})?" placeholder="0.00" />
              </label>
              <label className="field">
                Paid from
                <select name="paid_from">
                  <option value="checking">Checking</option>
                  <option value="cash">Cash drawer</option>
                </select>
              </label>
            </>
          ) : (
            <>
              <p className="muted">The books say {mode?.product.on_hand}. Any difference is booked as shrinkage at average cost.</p>
              <label className="field">
                Counted on the shelf
                <input name="counted" required inputMode="numeric" pattern="\d+" />
              </label>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="panel-footer">
            <button type="button" className="button" onClick={() => panel.current?.close()}>
              Cancel
            </button>
            <button className="button primary">Save</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
