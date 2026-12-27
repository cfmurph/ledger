import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, type CardStatus, type Product, type Service } from './api';
import { money as dollars } from './money';
import { Empty, Menu, PageHeader, toast } from './ui';

type Field = { name: string; label: string; hint?: string; kind: 'text' | 'int' | 'money' | 'check'; required?: boolean; checked?: boolean };
/** '40.0000' → '40', '22.5000' → '22.5', for editing. */
const plain = (v: unknown) => (String(v).includes('.') ? String(v).replace(/\.?0+$/, '') : String(v ?? ''));
type Row = { id: string; name: string; active: boolean } & Record<string, unknown>;
type Column<T> = { label: string; num?: boolean; cell: (r: T) => ReactNode };

/** List + create/edit side panel for a simple catalog table (services, products). */
function CatalogPage<T extends Row>(p: {
  title: string;
  noun: string;
  path: string;
  fields: Field[];
  columns: Column<T>[];
  actions?: (r: T, reload: () => void) => ReactNode;
  extra?: (reload: () => void) => ReactNode;
  readOnly?: boolean;
}) {
  const [rows, setRows] = useState<T[]>();
  const [editing, setEditing] = useState<T | null>(null);
  const [error, setError] = useState('');
  const panel = useRef<HTMLDialogElement>(null);
  const load = () => void api<T[]>(p.path).then(setRows, (e: Error) => setError(e.message));
  useEffect(load, []);

  const open = (r: T | null) => (setEditing(r), setError(''), panel.current?.showModal());

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = Object.fromEntries(
      p.fields.map(({ name, kind }) => [name, kind === 'check' ? f.has(name) : kind === 'int' ? Number(f.get(name)) : String(f.get(name) ?? '').trim()]),
    );
    try {
      await api(editing ? `${p.path}/${editing.id}` : p.path, body, editing ? 'PUT' : 'POST');
      panel.current?.close();
      toast(`${body.name} saved.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title={p.title}>
        {!p.readOnly && (
          <button className="button primary" onClick={() => open(null)}>
            New {p.noun}
          </button>
        )}
      </PageHeader>
      {p.extra?.(load)}
      {error && !editing && <p role="alert">{error}</p>}
      <section className="card flush">
        {rows && !rows.length ? (
          <Empty title={`No ${p.noun}s yet`} />
        ) : (
          <table className="list-table stack tight">
            <thead>
              <tr>
                {p.columns.map((c) => (
                  <th key={c.label} className={c.num ? 'num' : undefined}>
                    {c.label}
                  </th>
                ))}
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {rows?.map((r) => (
                <tr key={r.id} className={r.active ? undefined : 'muted'}>
                  {p.columns.map((c, i) => (
                    <td key={c.label} className={i ? (c.num ? 'num' : undefined) : 'main'} data-label={i ? c.label : undefined}>
                      {c.cell(r)}
                    </td>
                  ))}
                  <td className="act">
                    {!p.readOnly && (
                      <Menu label={`Actions for ${r.name}`}>
                        <button className="link" onClick={() => open(r)}>
                          Edit
                        </button>
                        {p.actions?.(r, load)}
                      </Menu>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <dialog ref={panel} className="side-panel" aria-labelledby="catalog-title" onClose={() => setEditing(null)}>
        <form key={editing?.id ?? 'new'} onSubmit={save}>
          <h2 id="catalog-title">{editing ? `Edit ${editing.name}` : `New ${p.noun}`}</h2>
          {p.fields.map((f) =>
            f.kind === 'check' ? (
              <label key={f.name} className="check">
                <input type="checkbox" name={f.name} defaultChecked={editing ? Boolean(editing[f.name]) : f.checked} />
                {f.label}
              </label>
            ) : (
              <label key={f.name} className="field">
                {f.label}
                <input
                  name={f.name}
                  required={f.required}
                  inputMode={f.kind === 'text' ? undefined : 'decimal'}
                  pattern={f.kind === 'money' ? '\\d+(\\.\\d{1,4})?' : f.kind === 'int' ? '\\d+' : undefined}
                  defaultValue={editing && editing[f.name] !== null ? plain(editing[f.name]) : ''}
                />
                {f.hint && <span className="muted">{f.hint}</span>}
              </label>
            ),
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

const money = (v: unknown) => dollars(String(v));

/** Deposits are paid by card online, so they wait until the shop has connected Stripe. */
function DepositsOff() {
  const [card, setCard] = useState<CardStatus>();
  useEffect(() => void api<CardStatus>('/stripe/status').then(setCard, () => {}), []);
  if (!card || card.account === 'ready') return null;
  return (
    <p className="muted">
      To ask for deposits when customers book online, {card.configured ? <a href="#/settings">connect Stripe in Settings</a> : 'card payments need to be available on this Ledger'}. Until then, they book without one.
    </p>
  );
}

export function Services({ readOnly }: { readOnly?: boolean }) {
  return (
    <CatalogPage<Service & Row>
      title="Services"
      noun="service"
      path="/services"
      readOnly={readOnly}
      extra={() => !readOnly && <DepositsOff />}
      fields={[
        { name: 'name', label: 'Name', kind: 'text', required: true },
        { name: 'minutes', label: 'Length (minutes)', kind: 'int', required: true },
        { name: 'price', label: 'Price', kind: 'money', required: true },
        { name: 'deposit', label: 'Deposit to book online', kind: 'money', hint: "Comes off the bill. You keep it if they don't show up. Leave it at 0 for none." },
        { name: 'taxable', label: 'Charge GST', kind: 'check', checked: true },
        { name: 'active', label: 'Offered (customers can book it in the app)', kind: 'check', checked: true },
      ]}
      columns={[
        { label: 'Name', cell: (r) => r.name },
        { label: 'Length', cell: (r) => `${r.minutes} min` },
        { label: 'Taxable', cell: (r) => (r.taxable ? 'Yes' : 'No') },
        { label: 'Deposit', num: true, cell: (r) => (Number(r.deposit) ? money(r.deposit) : 'None') },
        { label: 'Price', num: true, cell: (r) => money(r.price) },
      ]}
    />
  );
}

export function Products({ readOnly, actions, extra, columns = [] }: {
  readOnly?: boolean;
  actions?: (r: Product & Row, reload: () => void) => ReactNode;
  extra?: (reload: () => void) => ReactNode;
  columns?: Column<Product & Row>[];
}) {
  return (
    <CatalogPage<Product & Row>
      title="Products"
      noun="product"
      path="/products"
      readOnly={readOnly}
      actions={actions}
      extra={extra}
      fields={[
        { name: 'name', label: 'Name', kind: 'text', required: true },
        { name: 'sku', label: 'SKU (optional)', kind: 'text' },
        { name: 'price', label: 'Retail price', kind: 'money', required: true },
        { name: 'reorder_at', label: 'Reorder when stock is at or below', kind: 'int' },
        { name: 'taxable', label: 'Charge GST', kind: 'check', checked: true },
        { name: 'active', label: 'For sale', kind: 'check', checked: true },
      ]}
      columns={[
        { label: 'Name', cell: (r) => r.name },
        { label: 'SKU', cell: (r) => <span className="muted">{r.sku}</span> },
        { label: 'Price', num: true, cell: (r) => money(r.price) },
        ...columns,
      ]}
    />
  );
}
