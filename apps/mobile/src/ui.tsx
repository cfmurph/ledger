import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, type TextInputProps, View } from 'react-native';

export const colors = { brand: '#4f46e5', text: '#111827', muted: '#6b7280', border: '#e5e7eb', bg: '#f9fafb', danger: '#b91c1c' };

export function Button({ title, onPress, kind = 'plain', disabled }: { title: string; onPress: () => void; kind?: 'primary' | 'plain' | 'link'; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.button, kind === 'primary' && s.primary, kind === 'link' && s.link, (pressed || disabled) && { opacity: 0.6 }]}
    >
      <Text style={[s.buttonText, kind === 'primary' && { color: 'white' }, kind === 'link' && { color: colors.brand }]}>{title}</Text>
    </Pressable>
  );
}

export const Field = ({ label, ...props }: TextInputProps & { label: string }) => (
  <View style={{ gap: 4 }}>
    <Text style={s.label}>{label}</Text>
    <TextInput accessibilityLabel={label} style={s.input} placeholderTextColor={colors.muted} {...props} />
  </View>
);

export const Card = ({ children }: { children: ReactNode }) => <View style={s.card}>{children}</View>;
export const Title = ({ children }: { children: ReactNode }) => <Text style={s.title}>{children}</Text>;
export const Muted = ({ children }: { children: ReactNode }) => <Text style={{ color: colors.muted }}>{children}</Text>;
export const ErrorText = ({ message }: { message: string }) =>
  message ? (
    <Text accessibilityRole="alert" style={{ color: colors.danger }}>
      {message}
    </Text>
  ) : null;
export const Loading = () => <ActivityIndicator style={{ margin: 24 }} />;

export const s = StyleSheet.create({
  button: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingVertical: 12, paddingHorizontal: 14, alignItems: 'center', backgroundColor: 'white' },
  primary: { backgroundColor: colors.brand, borderColor: colors.brand },
  link: { borderWidth: 0, backgroundColor: 'transparent', paddingHorizontal: 0, paddingVertical: 6, alignItems: 'flex-start' },
  buttonText: { fontSize: 16, fontWeight: '600', color: colors.text },
  label: { fontSize: 13, color: colors.muted },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 12, fontSize: 16, backgroundColor: 'white', color: colors.text },
  card: { backgroundColor: 'white', borderRadius: 12, borderWidth: 1, borderColor: colors.border, padding: 16, gap: 12 },
  title: { fontSize: 20, fontWeight: '700', color: colors.text },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
});

/** "2026-12-12" → "Sat, Dec 12" in the phone's language. */
export const fmtDay = (d: string) => new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
export const money = (amount: string) => `$${Number(amount).toFixed(2)}`;
