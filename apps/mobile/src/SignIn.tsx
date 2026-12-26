import { useState } from 'react';
import { api, saveToken } from './api';
import { Button, Card, ErrorText, Field, Muted, Title } from './ui';

/** Email, then the 6-digit code we email. No password. */
export function SignIn({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function next() {
    setBusy(true);
    try {
      if (!sent) {
        await api.sendCode(email.trim());
        setSent(true);
      } else {
        await saveToken((await api.verify(email.trim(), code.trim())).token);
        onDone();
      }
      setError('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <Title>Sign in</Title>
      <Muted>
        {sent ? `We sent a 6-digit code to ${email}. It works for 10 minutes.` : 'Book your next visit, see your visits, and pay from your phone. No password: we email you a code.'}
      </Muted>
      {sent ? (
        <Field label="Code" value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} textContentType="oneTimeCode" autoComplete="one-time-code" autoFocus />
      ) : (
        <Field label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="email" textContentType="emailAddress" />
      )}
      <ErrorText message={error} />
      <Button kind="primary" title={sent ? 'Sign in' : 'Email me a code'} onPress={next} disabled={busy || (sent ? code.length !== 6 : !email.includes('@'))} />
      {sent && <Button kind="link" title="Use a different email" onPress={() => (setSent(false), setCode(''), setError(''))} />}
    </Card>
  );
}
