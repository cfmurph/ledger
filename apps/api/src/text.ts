import type { FastifyBaseLogger } from 'fastify';

export const textsOn = () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);

/** '(403) 555-0101' → '+14035550101'. Undefined if it can't be a phone number. shortcut: 10 digits means Canada or the US. */
export function toE164(phone: string) {
  const digits = phone.replace(/\D/g, '');
  if (phone.trim().startsWith('+')) return /^\d{8,15}$/.test(digits) ? `+${digits}` : undefined;
  if (/^[2-9]\d{9}$/.test(digits)) return `+1${digits}`;
  return /^1[2-9]\d{9}$/.test(digits) ? `+${digits}` : undefined;
}

/** Sends a text through Twilio. TWILIO_FROM is a phone number, or a messaging service (MG…). Twilio itself honours STOP replies. */
export async function sendText(log: FastifyBaseLogger, phone: string, body: string) {
  const to = toE164(phone);
  if (!textsOn() || !to) return log.warn('text not sent: Twilio is not set up, or not a phone number');
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM: from } = process.env as Record<string, string>;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` },
    body: new URLSearchParams({ To: to, Body: body, ...(from.startsWith('MG') ? { MessagingServiceSid: from } : { From: from }) }),
  });
  if (!res.ok) throw new Error(`text failed: ${res.status} ${await res.text()}`);
}
