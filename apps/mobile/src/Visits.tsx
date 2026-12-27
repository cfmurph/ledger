import { cancelNote, losesDeposit, tipFor, type PayStart, type Receipt, type SaleRow, type Visit } from '@ledger/customer-api';
import { useCallback, useEffect, useState } from 'react';
import { Alert, RefreshControl, ScrollView, Text, View } from 'react-native';
import { api } from './api';
import { payWithSheet } from './pay';
import { Button, Card, colors, ErrorText, Field, fmtDay, Loading, money, Muted, s, Title } from './ui';

/** Upcoming visits (prepay, move or cancel), bills to pay, tips after prepaid visits, and past visits, at every shop. Receipts are on the Prices tab. */
export function Visits({ onMove, refreshKey }: { onMove: (v: Visit) => void; refreshKey: number }) {
  const [visits, setVisits] = useState<Visit[]>();
  const [sales, setSales] = useState<SaleRow[]>([]);
  const [paying, setPaying] = useState<string>(); // the bill or visit whose payment is open
  const [noTip, setNoTip] = useState<string[]>([]); // shortcut: "No thanks" lasts until the app restarts; the offer ends a week after the visit anyway
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    await Promise.all([api.visits().then(setVisits), api.sales().then(setSales)]).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => void load(), [load, refreshKey]);

  const cancel = (v: Visit) =>
    Alert.alert(
      'Cancel this visit?',
      `${v.service} with ${v.barber}, ${fmtDay(v.date)} at ${v.time}\n\n${cancelNote(v, money)}`.trim(),
      [
        { text: 'Keep it', style: 'cancel' },
        { text: 'Cancel visit', style: 'destructive', onPress: () => api.cancel(v.id, losesDeposit(v)).then(load, (e: Error) => load().then(() => setError(e.message))) },
      ],
    );
  async function pay(v: Visit) {
    try {
      if (await payWithSheet(await (v.deposit_status === 'due' ? api.deposit(v.id) : api.prepay(v.id)), v.shop)) load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (!visits) return error ? <ErrorText message={error} /> : <Loading />;
  const upcoming = visits.filter((v) => v.upcoming && v.status === 'booked').reverse();
  const past = visits.filter((v) => v.status !== 'cancelled' && !upcoming.includes(v));
  const bills = sales.filter((x) => x.status === 'open' && x.kind === 'sale'); // open prepays and tips are payments the customer didn't finish
  const tips = visits.filter((v) => v.tip_due && !noTip.includes(v.id));

  return (
    <ScrollView contentContainerStyle={{ gap: 12 }} refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
      <ErrorText message={error} />
      {bills.map((b) => (
        <Card key={b.id}>
          <Title>Your bill at {b.shop}</Title>
          <Muted>
            {fmtDay(b.date)} · {b.barber} · {money(b.subtotal)} + GST {money(b.tax)}
            {Number(b.deposit) > 0 && `, less your ${money(b.deposit)} deposit`}
          </Muted>
          {paying === b.id ? (
            <TipAndPay
              base={b.subtotal}
              owed={(Number(b.subtotal) + Number(b.tax) - Number(b.deposit)).toFixed(2)}
              shop={b.shop}
              start={(tip) => api.pay(b.id, tip)}
              onPaid={() => (setPaying(undefined), load())}
            />
          ) : (
            <Button kind="primary" title="Add a tip and pay" onPress={() => setPaying(b.id)} />
          )}
        </Card>
      ))}
      {tips.map((v) => (
        <Card key={v.id}>
          <Title>How was your visit?</Title>
          <Muted>
            {v.service} with {v.barber}, {fmtDay(v.date)} · prepaid {money(v.prepay_total!)}
          </Muted>
          {paying === v.id ? (
            <TipAndPay base={v.prepay_total!} owed="0" shop={v.shop} start={(tip) => api.tip(v.id, tip)} onPaid={() => (setPaying(undefined), load())} />
          ) : (
            <View style={s.row}>
              <Button kind="primary" title={`Add a tip for ${v.barber}`} onPress={() => setPaying(v.id)} />
              <Button title="No thanks" onPress={() => setNoTip((ids) => [...ids, v.id])} />
            </View>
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
            {v.prepaid && <Muted>Prepaid {money(v.prepay_total!)} · add a tip after your visit</Muted>}
            {v.deposit_status === 'due' && <Muted>Not booked until you pay the {money(v.deposit)} deposit.</Muted>}
            {v.deposit_status === 'paid' && <Muted>{money(v.deposit)} deposit paid · it comes off your bill</Muted>}
            {v.billed ? (
              <Muted>Checked out: your bill is above.</Muted>
            ) : (
              <View style={s.row}>
                {v.deposit_status === 'due' ? <Button kind="primary" title="Pay deposit" onPress={() => pay(v)} /> : !v.prepaid && !v.deposit_status && <Button kind="primary" title="Pay now" onPress={() => pay(v)} />}
                {v.deposit_status !== 'due' && <Button title="Move" onPress={() => onMove(v)} />}
                <Button title="Cancel" onPress={() => cancel(v)} />
              </View>
            )}
          </Card>
        ))
      ) : (
        <Muted>No upcoming visits.</Muted>
      )}
      {past.length > 0 && <Title>Past visits</Title>}
      {past.map((v) => (
        <Muted key={v.id}>
          {fmtDay(v.date)} · {v.service} with {v.barber} · {v.shop}
          {v.status === 'no_show' ? ' · missed' : ''}
          {v.deposit_status === 'kept' ? ' · deposit kept' : ''}
        </Muted>
      ))}
    </ScrollView>
  );
}

export function ReceiptLines({ r }: { r: Receipt }) {
  const line = (label: string, amount: string, bold = false, key = label) => (
    <View key={key} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
      <Text style={bold && { fontWeight: '700' }}>{label}</Text>
      <Text style={bold && { fontWeight: '700' }}>{money(amount)}</Text>
    </View>
  );
  return (
    <View style={{ gap: 4 }}>
      {r.lines.map((l, i) => line(`${l.name}${l.qty > 1 ? ` × ${l.qty}` : ''}`, l.amount, false, `line${i}`))}
      {r.kind === 'deposit' && line('Deposit', r.subtotal)}
      {line(`GST${r.gst_number ? ` (${r.gst_number})` : ''}`, r.tax)}
      {line('Tip', r.tip)}
      {line('Total', r.total, true)}
      {Number(r.deposit) > 0 && line('Deposit paid when booking', `-${r.deposit}`)}
    </View>
  );
}

/** Pick a tip (a percent of `base`, or typed), then pay `owed` plus the tip with Stripe's payment sheet. `owed` is 0 for a tip on its own. */
function TipAndPay({ base, owed, shop, start, onPaid }: { base: string; owed: string; shop: string; start: (tip: string) => Promise<PayStart>; onPaid: () => void }) {
  const tipOnly = Number(owed) === 0;
  const [tip, setTip] = useState(tipFor(base, tipOnly ? 15 : 20));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const total = (Number(owed) + (Number(tip) || 0)).toFixed(2);

  async function pay() {
    setBusy(true);
    setError('');
    try {
      if (await payWithSheet(await start(tip), shop)) onPaid();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 10 }}>
      <View style={s.row} accessibilityLabel="Tip">
        {(tipOnly ? [10, 15, 20, 25] : [0, 15, 18, 20, 25]).map((pct) => {
          const on = tip === tipFor(base, pct);
          return <Button key={pct} title={pct ? `${pct}%` : 'None'} kind={on ? 'primary' : 'plain'} onPress={() => setTip(tipFor(base, pct))} />;
        })}
      </View>
      <Field label="Tip" value={tip} onChangeText={setTip} keyboardType="decimal-pad" />
      <ErrorText message={error} />
      <Button kind="primary" title={busy ? 'Paying…' : `Pay ${money(total)}`} onPress={pay} disabled={busy || !/^\d{1,6}(\.\d{1,2})?$/.test(tip) || Number(total) <= 0} />
      <Text style={{ color: colors.muted, fontSize: 12 }}>Your card is saved with Stripe for next time at {shop}.</Text>
    </View>
  );
}
