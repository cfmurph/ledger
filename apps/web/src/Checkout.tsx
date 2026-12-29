import { useEffect, useRef, useState } from 'react';
import { api, newKey, type CardStatus, type Company, type Me, type Product, type Sale, type Service, type Staff } from './api';
import { money, fromUnits, sum, timesRate, toUnits } from './money';
import { Empty, PageHeader, toast } from './ui';
import { useWords } from './words';

type Item = { key: string; service_id?: string; product_id?: string; name: string; price: string; taxable: boolean; qty: number };
const tipPresets = ['0', '15', '20', '25'];

/** Ring up services and products for one barber, add a tip, take payment. */
export function Checkout({ me, company, prefill }: { me: Me; company: Company; prefill?: { staff?: string; service?: string; customer?: string; appointment?: string; deposit?: string } }) {
  const { worker, Worker } = useWords();
  const [staff, setStaff] = useState<Staff[]>([]);
  const [services, setServices] = useState<Service[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [day, setDay] = useState(''); // whose sales are listed; '': the shop's today
  const [barber, setBarber] = useState(prefill?.staff ?? '');
  const [customer, setCustomer] = useState(prefill?.customer ?? '');
  const [cart, setCart] = useState<Item[]>([]);
  const [tipPct, setTipPct] = useState('0'); // nobody is charged a tip they didn't choose
  const [customTip, setCustomTip] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [card, setCard] = useState<CardStatus>();
  const [waiting, setWaiting] = useState<Sale>(); // a card sale on the reader, or on the customer's phone
  const [onPhone, setOnPhone] = useState(false);
  const [refunding, setRefunding] = useState<Sale>(); // a debit refund waiting for the card on the reader
  const owner = me.role !== 'barber'; // the owner or an admin
  const ticket = useRef<HTMLElement>(null);
  const attempt = useRef({ sale: '', key: '' }); // pressing pay again for the same sale reuses its key, so it's recorded once

  const loadSales = () => api<Sale[]>(`/sales${day && `?date=${day}`}`).then(setSales, (e: Error) => setError(e.message));
  useEffect(() => {
    const fail = (e: Error) => setError(e.message);
    if (owner) api<Staff[]>('/staff').then((s) => setStaff(s.filter((x) => x.active)), fail);
    api<Service[]>('/services').then((s) => {
      const active = s.filter((x) => x.active);
      setServices(active);
      const pre = active.find((x) => x.id === prefill?.service);
      if (pre) setCart([{ key: `s${pre.id}`, service_id: pre.id, name: pre.name, price: pre.price, taxable: pre.taxable, qty: 1 }]); // set, not add: effects may run twice
    }, fail);
    api<Product[]>('/products').then((p) => setProducts(p.filter((x) => x.active)), fail);
    api<CardStatus>('/stripe/status').then(setCard, () => setCard(undefined));
  }, []);
  useEffect(() => void loadSales(), [day]);

  // While a card sale is on the reader, check every 2 s whether Stripe has confirmed it.
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(async () => {
      const s = await api<Sale>(`/sales/${waiting.id}`).catch(() => undefined);
      if (s?.status === 'paid') {
        toast(`Sale #${s.id}: ${money(sum([s.total, `-${s.deposit}`]))} paid by card.`);
        setWaiting(undefined);
        setOnPhone(false);
        done();
      }
    }, 2000);
    return () => clearInterval(t);
  }, [waiting]);

  useEffect(() => {
    if (!refunding) return;
    const t = setInterval(async () => {
      if ((await api<Sale>(`/sales/${refunding.id}`).catch(() => undefined))?.status !== 'refunded') return;
      toast(`Sale #${refunding.id} refunded.`);
      setRefunding(undefined);
      loadSales();
    }, 2000);
    return () => clearInterval(t);
  }, [refunding]);

  function done() {
    attempt.current.sale = '';
    setCart([]);
    setCustomer('');
    setError('');
    loadSales();
    api<Product[]>('/products').then((p) => setProducts(p.filter((x) => x.active)));
    if (prefill?.appointment) location.hash = '#/calendar';
  }

  function add(item: Item) {
    setCart((c) => (c.some((x) => x.key === item.key) ? c.map((x) => (x.key === item.key ? { ...x, qty: x.qty + 1 } : x)) : [...c, item]));
  }
  const setQty = (key: string, qty: number) => setCart((c) => (qty < 1 ? c.filter((x) => x.key !== key) : c.map((x) => (x.key === key ? { ...x, qty } : x))));

  // A preview with the API's rounding; the API prices the sale itself from the catalog.
  const amounts = cart.map((i) => ({ ...i, amount: fromUnits((toUnits(i.price) ?? 0n) * BigInt(i.qty)) }));
  const subtotal = sum(amounts.map((a) => a.amount));
  const tax = timesRate(sum(amounts.filter((a) => a.taxable).map((a) => a.amount)), company.gst_number ? company.sales_tax_rate : '0');
  const tip = tipPct === 'custom' ? customTip.trim() || '0' : timesRate(subtotal, String(Number(tipPct) / 100));
  const tipValid = (toUnits(tip) ?? -1n) >= 0n;
  const total = sum([subtotal, tax, tipValid ? tip : '0']);
  const deposit = cart.length && prefill?.deposit ? prefill.deposit : '0'; // paid when they booked
  const due = sum([total, `-${deposit}`]);
  const covered = cart.length > 0 && toUnits(due) === 0n;

  async function pay(method: 'cash' | 'etransfer' | 'card' | 'phone') {
    setBusy(true);
    try {
      const body = {
        staff_id: owner ? barber : undefined,
        customer: customer || undefined,
        items: cart.map((i) => ({ service_id: i.service_id, product_id: i.product_id, qty: i.qty })),
        tip: method === 'phone' ? '0' : fromUnits(toUnits(tip) ?? 0n), // on their phone, the customer picks the tip
        method: method === 'phone' ? 'card' : method,
        appointment_id: prefill?.appointment,
      };
      const same = method + JSON.stringify(body);
      if (attempt.current.sale !== same) attempt.current = { sale: same, key: newKey() };
      const sale = await api<Sale>('/sales', { ...body, key: attempt.current.key });
      if (method === 'phone' && !covered) {
        await api(`/sales/${sale.id}/send-to-phone`, {});
        setOnPhone(true);
        setWaiting(sale);
        return;
      }
      if (method === 'card' && !covered) {
        await api(`/sales/${sale.id}/charge`, {});
        setWaiting(sale);
        return;
      }
      toast(`Sale #${sale.id}: ${covered ? 'paid by their deposit' : `${money(due)} paid ${method === 'cash' ? 'in cash' : 'by e-transfer'}`}.`);
      done();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cancel(s: Sale) {
    try {
      await api(`/sales/${s.id}/void`, {});
      attempt.current.sale = '';
      setWaiting(undefined);
      setOnPhone(false);
      setError('');
      loadSales();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function refund(s: Sale) {
    if (!confirm(s.kind === 'deposit' ? `Refund this ${money(s.total)} deposit?` : `Refund sale #${s.id} (${money(s.total)})? Its products go back in stock.${s.deposit_sale_id ? ` That includes their ${money(s.deposit)} deposit, which goes back to their card.` : ''}`)) return;
    try {
      const r = await api<{ status: string }>(`/sales/${s.id}/refund`, {});
      if (r.status === 'waiting') return setRefunding(s);
      toast(`Sale #${s.id} refunded.`);
      loadSales();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <PageHeader title="Checkout" />
      {error && <p role="alert">{error}</p>}
      <div className="checkout">
        <div className="checkout-pick">
          <section className="card">
            <h2>Services</h2>
            <div className="tiles">
              {services.map((s) => (
                <button key={s.id} className="tile" onClick={() => add({ key: `s${s.id}`, service_id: s.id, name: s.name, price: s.price, taxable: s.taxable, qty: 1 })}>
                  <span>{s.name}</span>
                  <span className="muted">{money(s.price)}</span>
                </button>
              ))}
              {!services.length && <p className="muted">No services yet. {owner && <a href="#/services">Add your services</a>}</p>}
            </div>
          </section>
          <section className="card">
            <h2>Products</h2>
            <div className="tiles">
              {[...products].sort((a, b) => Number(b.on_hand > 0) - Number(a.on_hand > 0)).map((p) => (
                <button key={p.id} className="tile" onClick={() => add({ key: `p${p.id}`, product_id: p.id, name: p.name, price: p.price, taxable: p.taxable, qty: 1 })}>
                  <span>{p.name}</span>
                  <span className="muted">
                    {money(p.price)} · {p.on_hand > 0 ? `${p.on_hand} in stock` : <span className="warn-text">Out of stock</span>}
                  </span>
                </button>
              ))}
              {!products.length && <p className="muted">No products for sale.</p>}
            </div>
          </section>
          {cart.length > 0 && (
            <button className="button primary cart-bar" onClick={() => ticket.current?.scrollIntoView({ behavior: 'smooth' })}>
              {cart.reduce((n, i) => n + i.qty, 0)} in this sale · {money(due)} <span>Take payment</span>
            </button>
          )}
        </div>

        <section ref={ticket} className="card ticket" aria-label="Current sale">
          {owner && (
            <label className="field">
              {Worker}
              <select value={barber} onChange={(e) => setBarber(e.target.value)}>
                <option value="">Choose a {worker}</option>
                {staff.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            Customer (optional)
            <input value={customer} onChange={(e) => setCustomer(e.target.value)} />
          </label>

          {cart.length ? (
            <table className="compact">
              <tbody>
                {amounts.map((i) => (
                  <tr key={i.key}>
                    <td>{i.name}</td>
                    <td className="qty">
                      <button className="icon-button" aria-label={`One less ${i.name}`} onClick={() => setQty(i.key, i.qty - 1)}>
                        −
                      </button>
                      {i.qty}
                      <button className="icon-button" aria-label={`One more ${i.name}`} onClick={() => setQty(i.key, i.qty + 1)}>
                        +
                      </button>
                    </td>
                    <td className="num">{money(i.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">Tap a service or product to add it.</p>
          )}

          <div className="tip" role="group" aria-label="Tip">
            <span className="field">Tip</span>
            <div className="segmented">
              {tipPresets.map((p) => (
                <button key={p} aria-pressed={tipPct === p} onClick={() => setTipPct(p)}>
                  {p === '0' ? 'None' : `${p}%`}
                </button>
              ))}
              <button aria-pressed={tipPct === 'custom'} onClick={() => setTipPct('custom')}>
                Other
              </button>
            </div>
            {tipPct === 'custom' && <input aria-label="Tip amount" inputMode="decimal" value={customTip} onChange={(e) => setCustomTip(e.target.value)} placeholder="0.00" />}
          </div>

          <dl className="totals">
            <dt>Subtotal</dt>
            <dd>{money(subtotal)}</dd>
            <dt>GST</dt>
            <dd>{money(tax)}</dd>
            <dt>Tip</dt>
            <dd>{tipValid ? money(tip) : '—'}</dd>
            {toUnits(deposit) !== 0n && (
              <>
                <dt>Deposit paid</dt>
                <dd>{money(`-${deposit}`)}</dd>
              </>
            )}
            <dt className="total">{toUnits(deposit) !== 0n ? 'Left to pay' : 'Total'}</dt>
            <dd className="total">{money(due)}</dd>
          </dl>
          {waiting ? (
            <div className="waiting" role="status">
              {onPhone ? (
                <>
                  <strong>Sent to the customer's phone…</strong>
                  <span className="muted">They add a tip and pay in the app. This finishes once they've paid.</span>
                </>
              ) : (
                <>
                  <strong>Waiting for the card… {money(sum([waiting.total, `-${waiting.deposit}`]))}</strong>
                  <span className="muted">Ask the customer to tap, insert or swipe on the reader.</span>
                </>
              )}
              {card?.testMode && !onPhone && (
                <div className="row">
                  {[false, true].map((debit) => (
                    <button key={String(debit)} className="button" onClick={() => api('/stripe/simulate-tap', { debit }).catch((e: Error) => setError(e.message))}>
                      Simulate {debit ? 'Interac debit' : 'a credit card'} (test mode)
                    </button>
                  ))}
                </div>
              )}
              <button className="button" onClick={() => cancel(waiting)}>
                Cancel this payment
              </button>
            </div>
          ) : covered ? (
            <button className="button primary" disabled={busy || (owner && !barber)} onClick={() => pay('card')}>
              Finish: paid by their deposit
            </button>
          ) : (
            <div className="row pay-buttons">
              {cart.length > 0 && owner && !barber && <p className="muted">Choose a {worker} above to take payment.</p>}
              {!tipValid && <p className="muted">Enter the tip as an amount, like 5.00.</p>}
              <button className="button grow" disabled={busy || !cart.length || !tipValid || (owner && !barber)} onClick={() => pay('cash')}>
                Cash
              </button>
              <button
                className="button grow"
                disabled={busy || !cart.length || !tipValid || (owner && !barber)}
                onClick={() => pay('etransfer')}
                title="Once the e-transfer has arrived"
              >
                E-transfer
              </button>
              {card?.reader ? (
                <button className="button primary grow" disabled={busy || !cart.length || !tipValid || (owner && !barber)} onClick={() => pay('card')}>
                  Debit/credit
                </button>
              ) : (
                card && (
                  <p className="muted">
                    Debit and credit need a card reader. {!owner ? 'Ask the shop owner to connect one.' : card.configured ? <a href="#/settings">Connect one in Settings</a> : "They aren't available on this Ledger yet."}
                  </p>
                )
              )}
              {prefill?.appointment && card?.account === 'ready' && (
                <button className="button grow" disabled={busy || !cart.length || (owner && !barber)} onClick={() => pay('phone')} title="For customers who booked signed in">
                  Pay on phone
                </button>
              )}
            </div>
          )}
        </section>
      </div>

      {refunding && (
        <section className="card waiting" role="status">
          <strong>
            Refunding sale #{refunding.id}: {money(refunding.total)}
          </strong>
          <span className="muted">This was paid by Interac debit, so the customer needs to use the same card on the reader. The refund finishes on its own once they do.</span>
          <div className="row">
            {card?.testMode && (
              <button className="button" onClick={() => api('/stripe/simulate-tap', { debit: true }).catch((e: Error) => setError(e.message))}>
                Simulate the debit card (test mode)
              </button>
            )}
            <button className="button" onClick={() => setRefunding(undefined)}>
              Close
            </button>
          </div>
        </section>
      )}

      <section className="card flush">
        <div className="card-head">
          <h2>{day ? 'Sales' : "Today's sales"}</h2>
          <input type="date" aria-label="Show sales from" value={day} onChange={(e) => setDay(e.target.value)} />
        </div>
        {sales.length ? (
          <table className="list-table stack">
            <thead>
              <tr>
                <th>Sale</th>
                <th>{Worker}</th>
                <th>Items</th>
                <th>Paid</th>
                <th className="num">Total</th>
                <th className="c-del" />
              </tr>
            </thead>
            <tbody>
              {sales.map((s) => (
                <tr key={s.id}>
                  <td className="main">
                    #{s.id} {s.customer && <span className="muted">· {s.customer}</span>}
                  </td>
                  <td data-label={Worker}>{s.staff_name}</td>
                  <td className="muted" data-label="Items">{s.kind === 'deposit' ? `Deposit${s.kept_entry_id ? ' (kept)' : ''}` : s.lines.map((l) => (l.qty > 1 ? `${l.qty} × ${l.name}` : l.name)).join(', ')}</td>
                  <td data-label="Paid">
                    <span className={`pill ${s.status === 'paid' ? 'posted' : 'draft'}`}>{s.status === 'paid' ? { cash: 'Cash', etransfer: 'E-transfer', card: 'Debit/credit' }[s.method] : s.status}</span>
                  </td>
                  <td className="num" data-label="Total">
                    {money(s.total)}
                  </td>
                  <td className="act">
                    {owner && s.status === 'paid' && (
                      <button className="link" onClick={() => refund(s)}>
                        Refund
                      </button>
                    )}
                    {s.status === 'open' && s.id !== waiting?.id && (
                      <button className="link" onClick={() => cancel(s)}>
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title={day ? 'No sales that day' : 'No sales yet today'} />
        )}
      </section>
    </>
  );
}
