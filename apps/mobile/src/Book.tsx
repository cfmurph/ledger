import { depositTerms, slugFrom, type Booked, type Customer, type Shop, type ShopInfo, type Slot, type Visit } from '@ledger/customer-api';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { api } from './api';
import { payWithSheet } from './pay';
import { Button, Card, colors, ErrorText, Field, fmtDay, Loading, money, Muted, s, Title } from './ui';

const days = Array.from({ length: 14 }, (_, i) => new Date(Date.now() + i * 86400000).toLocaleDateString('en-CA'));

/** Your shops (add one by its link or QR code), then service → barber → time. Also moves a visit to a new time. */
export function Book({ me, shop: start, moving, onDone }: { me: Customer; shop?: string; moving?: Visit; onDone: () => void }) {
  const [shops, setShops] = useState<Shop[]>();
  const [slug, setSlug] = useState(moving?.slug ?? start);
  const [info, setInfo] = useState<ShopInfo>();
  const [service, setService] = useState<ShopInfo['services'][number]>();
  const [barber, setBarber] = useState<string>(); // '' = anyone
  const [day, setDay] = useState(moving?.date ?? days[0]);
  const [slots, setSlots] = useState<Slot[]>();
  const [slot, setSlot] = useState<Slot>();
  const [name, setName] = useState(me.name ?? '');
  const [phone, setPhone] = useState(me.phone ?? '');
  const [booked, setBooked] = useState<Booked>();
  const [held, setHeld] = useState(false); // booked, but the deposit isn't paid yet
  const [prepaid, setPrepaid] = useState<boolean>(); // undefined: paying after the cut
  const [error, setError] = useState('');
  const fail = (e: Error) => setError(e.message);

  useEffect(() => void api.shops().then(setShops, fail), []);
  useEffect(() => {
    if (!slug) return;
    api.shop(slug).then((i) => {
      setInfo(i);
      if (moving) (setService(i.services.find((x) => x.id === moving.service_id)), setBarber(moving.staff_id));
    }, fail);
  }, [slug]);
  useEffect(() => {
    if (!slug || !service || barber === undefined) return;
    setSlots(undefined);
    api.slots(slug, service.id, day, barber || undefined).then(setSlots, fail);
  }, [slug, service, barber, day]);

  // Pay now books first, then pays: if paying fails or they close the sheet, the visit stays booked and can be paid from My visits.
  async function book(chosen: Slot, payNow = false) {
    try {
      if (moving) return setBooked(await api.move(moving.id, { date: day, time: chosen.time, staff_id: chosen.staff_id }));
      const b = await api.book(slug!, { service_id: service!.id, staff_id: chosen.staff_id, date: day, time: chosen.time, name: name.trim(), phone: phone.trim() });
      setBooked(b);
      setError('');
      if (b.deposit) {
        setHeld(true);
        return await payDeposit(b);
      }
      if (payNow) setPrepaid(await payWithSheet(await api.prepay(b.id), info!.shop.name).catch((e: Error) => (setError(e.message), false)));
    } catch (err) {
      fail(err as Error);
      setSlot(undefined);
      api.slots(slug!, service!.id, day, barber || undefined).then(setSlots, fail); // the time may be gone
    }
  }

  /** Until it's paid the time is only held; closing the sheet leaves a button to try again. */
  async function payDeposit(b: Booked) {
    setError('');
    try {
      if (await payWithSheet(await api.deposit(b.id), info!.shop.name)) setHeld(false);
    } catch (err) {
      fail(err as Error);
    }
  }

  const back = (fn: () => void) => <Button kind="link" title="← Back" onPress={() => (fn(), setError(''))} />;
  const choice = (label: string, sub: string | undefined, onPress: () => void, key: string) => (
    <Pressable key={key} accessibilityRole="button" onPress={onPress} style={({ pressed }) => [s.card, { padding: 14, gap: 2 }, pressed && { opacity: 0.6 }]}>
      <Text style={{ fontSize: 16, fontWeight: '600' }}>{label}</Text>
      {sub && <Muted>{sub}</Muted>}
    </Pressable>
  );
  const staffName = (id: string) => info?.staff.find((x) => x.id === id)?.name;

  if (booked)
    return (
      <Card>
        <Title>{moving ? 'Moved' : held ? 'Pay your deposit to book' : "You're booked"}</Title>
        <Text style={{ fontSize: 16 }}>
          {booked.service} with {booked.staff}
          {'\n'}
          {fmtDay(booked.date)} at {booked.time}
        </Text>
        {prepaid === true && <Muted>Paid. Add a tip after your visit, if you like.</Muted>}
        {prepaid === false && <Muted>Not paid yet: you can pay from My visits, or after your visit.</Muted>}
        {booked.deposit && !held && <Muted>Deposit paid. It comes off your bill.</Muted>}
        {booked.deposit && held && (
          <>
            <Muted>{depositTerms(booked.deposit.cancel_hours, !booked.deposit.refundable)}</Muted>
            <Muted>We're holding this time for {booked.deposit.minutes} minutes.</Muted>
          </>
        )}
        <ErrorText message={error} />
        {booked.deposit && held && <Button kind="primary" title={`Pay the ${money(booked.deposit.amount)} deposit`} onPress={() => payDeposit(booked)} />}
        <Button kind={held ? 'plain' : 'primary'} title="See my visits" onPress={onDone} />
      </Card>
    );

  if (!slug) return <Shops shops={shops} loadError={error} onPick={setSlug} onAdded={(x) => (setShops((all) => [...(all ?? []), x]), setSlug(x.slug))} />;
  if (!info) return error ? <ErrorText message={error} /> : <Loading />;

  return (
    <ScrollView contentContainerStyle={{ gap: 12 }}>
      <Title>{moving ? `Move: ${moving.service}` : info.shop.name}</Title>
      <ErrorText message={error} />
      {!service ? (
        <>
          {!start && back(() => setSlug(undefined))}
          {info.services.map((x) => choice(x.name, `${x.minutes} min · ${money(x.price)}${Number(x.deposit) ? ` · ${money(x.deposit)} deposit` : ''}`, () => setService(x), x.id))}
          {!info.services.length && <Muted>No services are open for booking yet.</Muted>}
        </>
      ) : barber === undefined ? (
        <>
          {back(() => setService(undefined))}
          {choice('Anyone', 'First available', () => setBarber(''), 'anyone')}
          {info.staff.map((x) => choice(x.name, undefined, () => setBarber(x.id), x.id))}
        </>
      ) : !slot ? (
        <>
          {moving ? <Button kind="link" title="← Keep my current time" onPress={onDone} /> : back(() => setBarber(undefined))}
          <Muted>
            {service.name}
            {barber ? ` with ${staffName(barber)}` : ''}
          </Muted>
          <ScrollView horizontal contentContainerStyle={{ gap: 8 }} accessibilityLabel="Day">
            {days.map((d) => (
              <Pressable key={d} accessibilityRole="button" accessibilityState={{ selected: d === day }} onPress={() => setDay(d)} style={[s.button, d === day && s.primary]}>
                <Text style={{ color: d === day ? 'white' : colors.text, fontWeight: '600' }}>{fmtDay(d)}</Text>
              </Pressable>
            ))}
          </ScrollView>
          {!slots ? (
            <Loading />
          ) : slots.length ? (
            <View style={s.row}>
              {slots.map((x) => (
                <Button key={x.time} title={x.time} onPress={() => (moving ? book(x) : setSlot(x))} />
              ))}
            </View>
          ) : (
            <Muted>No times left on {fmtDay(day)}. Try another day.</Muted>
          )}
        </>
      ) : (
        <Card>
          {back(() => setSlot(undefined))}
          <Text style={{ fontSize: 16 }}>
            {service.name} with {staffName(slot.staff_id)}, {fmtDay(day)} at {slot.time}
          </Text>
          <Field label="Name" value={name} onChangeText={setName} autoComplete="name" textContentType="name" />
          <Field label="Phone" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" textContentType="telephoneNumber" />
          {Number(service.deposit) ? (
            <>
              <Muted>
                {money(service.deposit)} deposit to book. {depositTerms(info.shop.cancel_hours)}
              </Muted>
              <Button kind="primary" title="Continue to deposit" onPress={() => book(slot)} disabled={!name.trim() || phone.trim().length < 7} />
            </>
          ) : (
            <>
              <Button kind="primary" title={`Book and pay now · ${money(service.price)} + GST`} onPress={() => book(slot, true)} disabled={!name.trim() || phone.trim().length < 7} />
              <Button title="Book, and pay after your visit" onPress={() => book(slot)} disabled={!name.trim() || phone.trim().length < 7} />
            </>
          )}
        </Card>
      )}
    </ScrollView>
  );
}

/** The customer's shops, and adding one from its booking link or by scanning the QR code in the shop. */
function Shops({ shops, loadError, onPick, onAdded }: { shops?: Shop[]; loadError: string; onPick: (slug: string) => void; onAdded: (s: Shop) => void }) {
  const [link, setLink] = useState('');
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [error, setError] = useState('');

  async function add(text: string) {
    const slug = slugFrom(text);
    if (!slug) return setError("That isn't a shop's booking link. It looks like …/book.html?shop=shop-name");
    try {
      onAdded(await api.addShop(slug));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (scanning)
    return (
      <View style={{ gap: 12 }}>
        <CameraView
          style={{ height: 360, borderRadius: 12 }}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => (setScanning(false), add(data))}
          accessibilityLabel="Camera: point it at the shop's QR code"
        />
        <Button title="Cancel" onPress={() => setScanning(false)} />
      </View>
    );

  return (
    <ScrollView contentContainerStyle={{ gap: 12 }}>
      <Title>Book</Title>
      {!shops ? loadError ? <ErrorText message={loadError} /> : <Loading /> : shops.map((x) => <Button key={x.slug} title={x.name} onPress={() => onPick(x.slug)} />)}
      {shops && !shops.length && <Muted>Add your shop to book with them.</Muted>}
      <Card>
        <Text style={{ fontWeight: '600', fontSize: 16 }}>Add a shop</Text>
        <Button
          title="Scan the shop's QR code"
          onPress={async () => (permission?.granted || (await requestPermission()).granted ? setScanning(true) : setError('Allow the camera in Settings to scan.'))}
        />
        <Field label="Or paste its booking link" value={link} onChangeText={setLink} autoCapitalize="none" autoCorrect={false} onSubmitEditing={() => add(link)} />
        <Button title="Add" onPress={() => add(link)} disabled={!link.trim()} />
        <ErrorText message={error} />
      </Card>
    </ScrollView>
  );
}
