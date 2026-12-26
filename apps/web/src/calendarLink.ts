import { api } from './api';

/** Makes a private calendar address for this person and shows it to copy. Any address made before stops working. */
export async function calendarLink(staffId: string) {
  if (!confirm('Make a private link that shows bookings in Google, Apple or Outlook calendar? If you made one before, it will stop working.')) return;
  const { url } = await api<{ url: string }>(`/staff/${staffId}/calendar`, {});
  prompt('Copy this link. In your calendar app, choose "Add calendar from URL" (Google) or "Add subscription calendar" (Apple), and paste it. Keep it private: anyone with it can see these bookings.', url);
}
