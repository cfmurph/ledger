import { tipFor, type Receipt, type SaleRow, type Visit } from '@ledger/customer-api';
import { initPaymentSheet, initStripe, presentPaymentSheet } from '@stripe/stripe-react-native';
import { useCallback, useEffect, useState } from 'react';
import { Alert, RefreshControl, ScrollView, Text, View } from 'react-native';
import { api } from './api';
import { Button, Card, colors, ErrorText, Field, fmtDay, Loading, money, Muted, s, Title } from './ui';

/** Upcoming visits (move or cancel), bills to pay, receipts and past visits, at every shop. */
export function Visits({ onMove, refreshKey }: { onMove: (v: Visit) => void; refreshKey: number }) {
  const [visits, setVisits] = useState<Visit[]>();
  const [sales, setSales] = useState<SaleRow[]>([]);
  const [open, setOpen] = useState<Receipt>();
  const [paying, setPaying] = useState<SaleRow>();
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    await Promise.all([api.visits().then(setVisits), api.sales().then(setSales)]).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => void load(), [load, refreshKey]);

  const cancel = (v: Visit) =>
    Alert.alert('Cancel this visit?', `${v.service} with ${v.barber}, ${fmtDay(v.date)} at ${v.time}`, [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Cancel visit', style: 'destructive', onPress: () => api.cancel(v.id).then(load, (e: Error) => setError(e.message)) },
    ]);

  if (!visits) return error ? <ErrorText message={error} /> : <Loading />;
  const upcoming = visits.filter((v) => v.upcoming && v.status === 'booked').reverse();
  const past = visits.filter((v) => v.status !== 'cancelled' && !upcoming.includes(v));
  const bills = sales.filter((x) => x.status === 'open');
  const receipts = sales.filter((x) => x.status !== 'open');

  return (
    <ScrollView contentContainerStyle={{ gap: 12 }} refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
      <ErrorText message={error} />
      {bills.map((b) => (
        <Card key={b.id}>
          <Title>Your bill at {b.shop}</Title>
          <Muted>
            {fmtDay(b.date)} · {b.barber} · {money(b.subtotal)} + GST {money(b.tax)}
          </Muted>
          {paying?.id === b.id ? (
            <PayBill sale={b} onPaid={() => (setPaying(undefined), load())} />
          ) : (
            <Button kind="primary" title="Add a tip and pay" onPress={() => setPaying(b)} />
          )}
        </Card>
      ))}
      <Title>Upcoming</Title>
      {upcoming.length ? (
        upcoming.map((v) => (
          <Card key={v.id}>
            <Text style={{ fontSize: 16, fontWeight: '600' }}>
              {fmtDay(v.date)} at {v.time}
            </Text>
            <Muted>
              {v.service} with {v.barber} · {v.shop}
            </Muted>
            {v.billed ? (
              <Muted>Checked out: your bill is above.</Muted>
            ) : (
              <View style={s.row}>
                <Button title="Move" onPress={() => onMove(v)} />
                <Button title="Cancel" onPress={() => cancel(v)} />
              </View>
            )}
          </Card>
        ))
      ) : (
        <Muted>No upcoming visits.</Muted>
      )}
      {receipts.length > 0 && <Title>Receipts</Title>}
      {receipts.map((x) => (
        <Card key={x.id}>
          <Button
            kind="link"
            title={`${fmtDay(x.date)} · ${x.shop} · ${money(x.total)}${x.status === 'refunded' ? ' · refunded' : ''}`}
            onPress={() => (open?.id === x.id ? setOpen(undefined) : api.receipt(x.id).then(setOpen))}
          />
          {open?.id === x.id && <ReceiptLines r={open} />}
        </Card>
      ))}
      {past.length > 0 && <Title>Past visits</Title>}
      {past.map((v) => (
        <Muted key={v.id}>
          {fmtDay(v.date)} · {v.service} with {v.barber} · {v.shop}
          {v.status === 'no_show' ? ' · missed' : ''}
        </Muted>
      ))}
    </ScrollView>
  );
}

function ReceiptLines({ r }: { r: Receipt }) {
  const line = (label: string, amount: string, bold = false, key = label) => (
    <View key={key} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
      <Text style={bold && { fontWeight: '700' }}>{label}</Text>
      <Text style={bold && { fontWeight: '700' }}>{money(amount)}</Text>
    </View>
  );
  return (
    <View style={{ gap: 4 }}>
      {r.lines.map((l, i) => line(`${l.name}${l.qty > 1 ? ` × ${l.qty}` : ''}`, l.amount, false, `line${i}`))}
      {line(`GST${r.gst_number ? ` (${r.gst_number})` : ''}`, r.tax)}
      {line('Tip', r.tip)}
      {line('Total', r.total, true)}
    </View>
  );
}

/** Tip, then Stripe's payment sheet (saved cards, Apple Pay, Google Pay). Stripe tells the API, which marks the bill paid. */
function PayBill({ sale, onPaid }: { sale: SaleRow; onPaid: () => void }) {
  const [tip, setTip] = useState(tipFor(sale.subtotal, 20));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const total = (Number(sale.subtotal) + Number(sale.tax) + (Number(tip) || 0)).toFixed(2);

  async function pay() {
    setBusy(true);
    setError('');
    try {
      const p = await api.pay(sale.id, tip);
      if (!p.publishable_key) throw new Error("this shop can't take payments online yet; pay at the shop");
      await initStripe({ publishableKey: p.publishable_key, merchantIdentifier: 'merchant.com.ledger.customer', urlScheme: 'ledger' });
      const init = await initPaymentSheet({
        merchantDisplayName: sale.shop,
        customerId: p.customer,
        customerSessionClientSecret: p.customer_session,
        paymentIntentClientSecret: p.client_secret,
        applePay: { merchantCountryCode: 'CA' },
        googlePay: { merchantCountryCode: 'CA', testEnv: __DEV__ },
        returnURL: 'ledger://stripe-redirect',
      });
      if (init.error) throw new Error(init.error.message);
      const result = await presentPaymentSheet();
      if (result.error) return result.error.code === 'Canceled' ? undefined : setError(result.error.message);
      // Paid at Stripe; the bill shows paid once Stripe's webhook reaches the API.
      for (let i = 0; i < 15; i++) {
        if ((await api.receipt(sale.id)).status === 'paid') return onPaid();
        await new Promise((r) => setTimeout(r, 2000));
      }
      onPaid();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 10 }}>
      <View style={s.row} accessibilityLabel="Tip">
        {[0, 15, 18, 20, 25].map((pct) => {
          const on = tip === tipFor(sale.subtotal, pct);
          return <Button key={pct} title={pct ? `${pct}%` : 'None'} kind={on ? 'primary' : 'plain'} onPress={() => setTip(tipFor(sale.subtotal, pct))} />;
        })}
      </View>
      <Field label="Tip" value={tip} onChangeText={setTip} keyboardType="decimal-pad" />
      <ErrorText message={error} />
      <Button kind="primary" title={busy ? 'Paying…' : `Pay ${money(total)}`} onPress={pay} disabled={busy || !/^\d{1,6}(\.\d{1,2})?$/.test(tip)} />
      <Text style={{ color: colors.muted, fontSize: 12 }}>Your card is saved with Stripe for next time.</Text>
    </View>
  );
}
