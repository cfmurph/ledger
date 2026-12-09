import { slugFrom, type Customer, type Visit } from '@ledger/customer-api';
import * as Linking from 'expo-linking';
import * as Notifications from 'expo-notifications';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Account } from './src/Account';
import { api, clearToken } from './src/api';
import { Book } from './src/Book';
import { registerPush } from './src/push';
import { SignIn } from './src/SignIn';
import { Prices } from './src/Prices';
import { colors, Loading } from './src/ui';
import { Visits } from './src/Visits';

type Tab = 'visits' | 'book' | 'prices' | 'account';

export default function App() {
  const [me, setMe] = useState<Customer | null>(); // undefined while checking the saved sign-in
  const [tab, setTab] = useState<Tab>('visits');
  const [shop, setShop] = useState<string>(); // a shop opened from its booking link
  const [moving, setMoving] = useState<Visit>();
  const [refresh, setRefresh] = useState(0);
  const url = Linking.useLinkingURL();

  const load = () => api.me().then(setMe, (e: Error & { status?: number }) => (e.status === 401 ? clearToken().then(() => setMe(null)) : setMe(null)));
  useEffect(() => void load(), []);
  useEffect(() => {
    if (me) registerPush().catch(() => {}); // notifications are optional
  }, [me?.id]);

  // A shop's booking link (https://…/book.html#slug) opens the app on that shop.
  useEffect(() => {
    const slug = url && slugFrom(url);
    if (!slug || !me) return;
    api.addShop(slug).then(
      () => (setShop(slug), setMoving(undefined), setTab('book')),
      () => {},
    );
  }, [url, me?.id]);

  // Tapping a reminder or a bill opens My visits.
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener(() => (setTab('visits'), setRefresh((n) => n + 1)));
    return () => sub.remove();
  }, []);

  const go = (t: Tab) => (setTab(t), setShop(undefined), setMoving(undefined), setRefresh((n) => n + 1));

  return (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
        <StatusBar style="dark" />
        <View style={{ flex: 1, padding: 16 }}>
          {me === undefined ? (
            <Loading />
          ) : me === null ? (
            <SignIn onDone={load} />
          ) : tab === 'visits' ? (
            <Visits refreshKey={refresh} onMove={(v) => (setMoving(v), setTab('book'))} />
          ) : tab === 'book' ? (
            <Book key={`${shop}-${moving?.id}-${refresh}`} me={me} shop={shop} moving={moving} onDone={() => go('visits')} />
          ) : tab === 'prices' ? (
            <Prices refreshKey={refresh} />
          ) : (
            <Account me={me} onChanged={setMe} onSignedOut={() => (setMe(null), setTab('visits'))} />
          )}
        </View>
        {me && (
          <View accessibilityRole="tablist" style={{ flexDirection: 'row', borderTopWidth: 1, borderColor: colors.border, backgroundColor: 'white' }}>
            {(['visits', 'book', 'prices', 'account'] as const).map((t) => (
              <Pressable key={t} accessibilityRole="tab" accessibilityState={{ selected: tab === t }} onPress={() => go(t)} style={{ flex: 1, padding: 14, alignItems: 'center' }}>
                <Text style={{ fontWeight: '600', color: tab === t ? colors.brand : colors.muted }}>{{ visits: 'My visits', book: 'Book', prices: 'Prices', account: 'Account' }[t]}</Text>
              </Pressable>
            ))}
          </View>
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
