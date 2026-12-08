import type { Customer } from '@ledger/customer-api';
import { useState } from 'react';
import { Alert, ScrollView } from 'react-native';
import { api, clearToken } from './api';
import { Button, Card, ErrorText, Field, Muted, Title } from './ui';

/** Name and phone for bookings, signing out, and deleting the account. */
export function Account({ me, onChanged, onSignedOut }: { me: Customer; onChanged: (c: Customer) => void; onSignedOut: () => void }) {
  const [name, setName] = useState(me.name ?? '');
  const [phone, setPhone] = useState(me.phone ?? '');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const save = () =>
    api.updateMe({ name: name.trim(), phone: phone.trim() }).then(
      (c) => (onChanged(c), setSaved(true), setError('')),
      (e: Error) => setError(e.message),
    );
  const signOut = async () => {
    await api.logout().catch(() => {}); // signed out here whatever the network says
    await clearToken();
    onSignedOut();
  };
  const remove = () =>
    Alert.alert('Delete your account?', 'Your sign-in, saved details and visit history in the app are deleted. Shops keep their own records of your visits.', [
      { text: 'Keep it', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () =>
          api.deleteMe().then(
            () => clearToken().then(onSignedOut),
            (e: Error) => setError(e.message),
          ),
      },
    ]);

  return (
    <ScrollView contentContainerStyle={{ gap: 12 }}>
      <Title>Account</Title>
      <Muted>Signed in as {me.email}</Muted>
      <Card>
        <Field label="Name" value={name} onChangeText={(t) => (setName(t), setSaved(false))} autoComplete="name" textContentType="name" />
        <Field label="Phone" value={phone} onChangeText={(t) => (setPhone(t), setSaved(false))} keyboardType="phone-pad" autoComplete="tel" />
        <ErrorText message={error} />
        <Button kind="primary" title={saved ? 'Saved' : 'Save'} onPress={save} disabled={!name.trim() || phone.trim().length < 7} />
      </Card>
      <Button title="Sign out" onPress={signOut} />
      <Button kind="link" title="Delete my account" onPress={remove} />
    </ScrollView>
  );
}
