import { useEffect, useState } from 'react';
import { api, type Billing as Status, type Me } from './api';
import { fmtDate } from './dates';
import { fmt } from './money';

const day = (iso: string) => fmtDate(new Date(iso).toLocaleDateString('en-CA'));
const daysLeft = (iso: string) => Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86400000));

function useBilling() {
  const [b, setB] = useState<Status>();
  const [error, setError] = useState('');
  useEffect(() => void api<Status>('/billing').then(setB, (e: Error) => setError(e.message)), []);
  const open = (path: string, body: object = {}) => api<{ url: string }>(path, body).then((r) => void (location.href = r.url), (e: Error) => setError(e.message));
  return { b, error, open };
}

/** Settings: what the shop pays for Ledger. */
export function BillingCard({ me }: { me: Me }) {
  const { b, error, open } = useBilling();
  if (!error && (!b || !b.on)) return null;
  const owner = me.role === 'owner';
  return (
    <section className="card">
      <h2>Your Ledger plan</h2>
      {error && <p role="alert">{error}</p>}
      {b?.on && (
        <>
          <p>
            {b.state === 'exempt'
              ? 'Your shop is billed separately. There is nothing to do here.'
              : b.state === 'paid'
                ? `You're on the ${b.plans.find((p) => p.plan === b.plan)?.label ?? ''} plan.`
                : b.state === 'trial'
                  ? `Your free month runs until ${day(b.trial_ends_at)}. Choose a plan any time; you won't be charged before then.`
                  : b.state === 'grace'
                    ? `${b.subscribed ? "Your last payment didn't go through." : 'Your shop has no plan.'} Everything keeps working until ${day(b.read_only_on!)}, then your shop becomes read-only.`
                    : 'Your shop is read-only. You can still see, print and download everything. Pay to start making changes again.'}
          </p>
          {b.state === 'exempt' ? null : !owner ? (
            <p className="muted">Only the shop owner can change the plan.</p>
          ) : b.subscribed ? (
            <>
              <button className="button primary" onClick={() => open('/billing/portal')}>
                {b.state === 'paid' ? 'Manage plan' : 'Update your card'}
              </button>
              <p className="muted">Change plan, update your card, see invoices or cancel, on Stripe.</p>
            </>
          ) : (
            <div className="tiles">
              {b.plans.map((p) => (
                <button key={p.plan} className="tile" onClick={() => open('/billing/checkout', { plan: p.plan })}>
                  <span>
                    {p.label}: {fmt(p.amount)} {p.currency.toUpperCase()} a month
                  </span>
                  <span className="muted">{p.staff === 1 ? 'Just you' : `Up to ${p.staff} people`}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Above every screen, only when the plan needs attention soon. */
export function BillingBanner() {
  const { b } = useBilling();
  if (!b?.on) return null;
  const left = daysLeft(b.trial_ends_at);
  const text =
    b.state === 'read_only'
      ? 'Your shop is read-only until your Ledger plan is paid.'
      : b.state === 'grace'
        ? `${b.subscribed ? "Your Ledger payment didn't go through." : 'Your free month is over.'} Your shop becomes read-only on ${day(b.read_only_on!)}.`
        : b.state === 'trial' && left <= 7
          ? `Your free month ends in ${left} ${left === 1 ? 'day' : 'days'}.`
          : '';
  if (!text) return null;
  return (
    <p className="plan-banner no-print" role="status">
      {text} <a href="#/settings">{b.subscribed ? 'Update your card' : 'Choose a plan'}</a>
    </p>
  );
}
