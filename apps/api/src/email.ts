import type { FastifyBaseLogger } from 'fastify';

/** Sends a plain-text email through Resend (RESEND_API_KEY, EMAIL_FROM). Without a key it's only logged, for local dev. */
export async function sendEmail(log: FastifyBaseLogger, to: string, subject: string, text: string) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return log.warn({ to, subject, text }, 'email not sent: RESEND_API_KEY is not set');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM ?? 'Ledger <no-reply@example.com>', to, subject, text }),
  });
  if (!res.ok) throw new Error(`email to ${to} failed: ${res.status} ${await res.text()}`);
}
