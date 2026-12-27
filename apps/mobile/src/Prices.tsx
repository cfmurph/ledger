import type { Receipt, SaleRow, ShopInfo } from '@ledger/customer-api';
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { api } from './api';
import { Button, Card, colors, ErrorText, fmtDay, Loading, money, Muted, Title } from './ui';
import { ReceiptLines } from './Visits';

/** Each of your shops' prices, then what you've bought (tap one for its receipt). */
export function Prices({ refreshKey }: { refreshKey: number }) {
  const [shops, setShops] = useState<ShopInfo[]>();
  const [sales, setSales] = useState<SaleRow[]>([]);
  const [open, setOpen] = useState<Receipt>();
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    await Promise.all([
      api
        .shops()
        .then((list) => Promise.all(list.map((x) => api.shop(x.slug))))
        .then(setShops),
      api.sales().then((all) => setSales(all.filter((x) => x.status !== 'open'))), // open bills are on My visits
    ]).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => void load(), [load, refreshKey]);

  if (!shops) return error ? <ErrorText message={error} /> : <Loading />;
  return (
    <ScrollView contentContainerStyle={{ gap: 12 }} refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
      <ErrorText message={error} />
      <Title>Prices</Title>
      {!shops.length && <Muted>Add a shop on the Book tab to see its prices.</Muted>}
      {shops.map((info) => (
        <Card key={info.shop.name}>
          <Text style={{ fontSize: 16, fontWeight: '600' }}>{info.shop.name}</Text>
          {info.services.map((x) => (
            <View key={x.id} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text>
                {x.name} <Text style={{ color: colors.muted }}>· {x.minutes} min</Text>
              </Text>
              <Text>{money(x.price)}</Text>
            </View>
          ))}
          {!info.services.length && <Muted>No services listed yet.</Muted>}
        </Card>
      ))}
      <Title>Your purchases</Title>
      {!sales.length && <Muted>Nothing yet. Your receipts show here after each visit.</Muted>}
      {sales.map((x) => (
        <Card key={x.id}>
          <Button
            kind="link"
            title={`${fmtDay(x.date)} · ${x.shop} · ${money(x.total)}${x.kind === 'prepay' ? ' · prepaid' : x.kind === 'tip' ? ' · tip' : x.kind === 'deposit' ? (x.kept ? ' · deposit, kept by the shop' : ' · deposit') : ''}${x.status === 'refunded' ? ' · refunded' : ''}`}
            onPress={() => (open?.id === x.id ? setOpen(undefined) : api.receipt(x.id).then(setOpen, (e: Error) => setError(e.message)))}
          />
          {open?.id === x.id && <ReceiptLines r={open} />}
        </Card>
      ))}
    </ScrollView>
  );
}
