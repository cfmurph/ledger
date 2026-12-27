import type { FastifyBaseLogger } from 'fastify';
import { sql } from 'kysely';
import { db } from './db.js';
import { sendEmail } from './email.js';
import { sendText, textsOn } from './text.js';

/** Sends a push notification to every phone the customer is signed in on, through Expo's push service. */
export async function pushTo(log: FastifyBaseLogger, customerId: string, title: string, body: string) {
  const tokens = (await db.selectFrom('push_tokens').select('token').where('customer_id', '=', customerId).execute()).map((t) => t.token);
  if (!tokens.length) return;
  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.EXPO_ACCESS_TOKEN && { authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` }) },
    body: JSON.stringify(tokens.map((to) => ({ to, title, body, sound: 'default' }))),
  });
  if (!res.ok) return log.error({ status: res.status, body: await res.text() }, 'push failed');
  // Expo answers one ticket per message, in order; uninstalled apps come back as DeviceNotRegistered.
  const { data } = (await res.json()) as { data: { status: string; details?: { error?: string } }[] };
  const gone = tokens.filter((_, i) => data[i]?.details?.error === 'DeviceNotRegistered');
  if (gone.length) await db.deleteFrom('push_tokens').where('token', 'in', gone).execute();
}

/** Tells a customer their bill is ready to pay on their phone or the booking page. */
export async function notifyBill(log: FastifyBaseLogger, customerId: string, saleId: string) {
  const { rows } = await sql<{ email: string; shop: string; slug: string; total: string }>`
    select c.email, t.name as shop, t.slug, s.total - s.deposit as total from sales s join tenants t on t.id = s.tenant_id join customers c on c.id = s.customer_id
    where s.id = ${saleId} and c.id = ${customerId}`.execute(db);
  const r = rows[0];
  const amount = `$${Number(r.total).toFixed(2)}`;
  await pushTo(log, customerId, `Your bill at ${r.shop}`, `${amount}: tap to add a tip and pay.`);
  const link = `${process.env.APP_URL ?? 'http://localhost:5173'}/book.html?shop=${r.slug}&visits=1`;
  sendEmail(log, r.email, `Your bill at ${r.shop}: ${amount}`, `Add a tip and pay it here, under My visits:\n\n${link}`).catch((err) => log.error(err));
}

/** After a prepaid visit is done: asks for an optional tip in the app. */
export async function notifyTip(log: FastifyBaseLogger, customerId: string, apptId: string) {
  const { rows } = await sql<{ barber: string }>`select s.name as barber from appointments a join staff s on s.id = a.staff_id where a.id = ${apptId}`.execute(db);
  await pushTo(log, customerId, 'How was your visit?', `Add a tip for ${rows[0].barber} under My visits, if you like.`);
}

/**
 * Reminds customers of visits starting in 23 to 25 hours, by email, push, and text where the shop and the customer said yes. Each visit is claimed by setting
 * reminded_at in the same statement, so overlapping runs (or several API processes) remind it once.
 * shortcut: a fixed 24-hour reminder, and visits booked less than 23 hours ahead get none; add shop settings if asked.
 */
export async function sendReminders(log: FastifyBaseLogger) {
  const { rows } = await sql<{ customer_id: string | null; email: string | null; phone: string; text: boolean; shop: string; slug: string; service: string; barber: string; at: string }>`
    update appointments a set reminded_at = now()
    from tenants t, staff s, services sv
    where t.id = a.tenant_id and s.id = a.staff_id and sv.id = a.service_id
      and a.status = 'booked' and a.reminded_at is null and a.hold_until is null
      and a.starts_at between now() + interval '23 hours' and now() + interval '25 hours'
    returning a.customer_id, a.email, a.phone, a.text_ok and t.text_reminders as text, t.name as shop, t.slug, sv.name as service, s.name as barber,
              to_char(a.starts_at at time zone t.timezone, 'FMDay, FMMonth FMDD "at" HH24:MI') as at`.execute(db);
  for (const r of rows) {
    const text = `${r.service} with ${r.barber} at ${r.shop}, ${r.at}.`;
    const link = `${process.env.APP_URL ?? 'http://localhost:5173'}/book.html?shop=${r.slug}&visits=1`;
    // Each on its own: a failed email shouldn't cost them the text.
    const send = (p: Promise<unknown>) => p.catch((err) => log.error(err, 'reminder failed'));
    if (r.email) await send(sendEmail(log, r.email, `Reminder: ${r.service} tomorrow at ${r.shop}`, `See you tomorrow: ${text}\n\nCan't make it? Move or cancel it here:\n${link}`));
    if (r.customer_id) await send(pushTo(log, r.customer_id, 'See you tomorrow', text));
    if (r.text && textsOn()) await send(sendText(log, r.phone, `${r.shop}: ${r.service} with ${r.barber}, ${r.at}. Move or cancel: ${link} Reply STOP to opt out.`));
  }
  return rows.length;
}
