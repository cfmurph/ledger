// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { call, connectCards, dayFrom, fill, gone, lastMail, newCustomer, newEmail, newShop, newVisit, press, refuse, see, signOut, stripeSays, stub, tick, visit } from '../testing';

/** Opens a shop's booking page, as its link does. The page reads its address once, as it loads. */
async function open(query: string) {
  cleanup();
  vi.resetModules();
  history.replaceState(null, '', `/book.html${query}`);
  const { Book } = await import('./Book');
  render(<Book />);
}
const codeFor = async (email: string) => /(\d{6})/.exec(await lastMail(email))![1];

it('books a new customer with an emailed code, then moves and cancels the visit', async () => {
  const s = await newShop({ textReminders: true });
  signOut();
  const email = newEmail('jo');
  await open(`?shop=${s.slug}`);
  await press(/^Skin fade/);
  await press('← Back');
  await press(/^Skin fade/);
  await press('Ana');
  await see('Skin fade with Ana');
  await fill('Or pick a later day', dayFrom(3));
  await press(/^10:00/);
  await press('← Back');
  await press(/^10:00/);
  await fill('Name', 'Jo Kim');
  await fill('Phone', '403-555-0177');
  await tick('Text me a reminder');
  await press('Continue');
  await see("Confirm it's you");
  await fill('Email', email);
  await press('Email me a code');
  await see(`We sent a 6-digit code to ${email}`);
  const code = await codeFor(email);
  await fill('Code', code === '000000' ? '111111' : '000000');
  await press('Confirm');
  await see("that code isn't right");
  await fill('Code', code);
  await press('Confirm');
  await see("You're booked");
  await see("We'll email you a reminder");
  await press('See my visits');
  await press('Move');
  await see('Move: Skin fade');
  await press('← Keep my current time');
  await press('Move');
  stub(/move$/, refuse('that time was just taken', 409));
  await press(/^11:00/);
  await see('that time was just taken');
  stub(/move$/, () => call('GET', '/customer/appointments').then(([v]) => call('POST', `/customer/appointments/${v.id}/move`, { date: dayFrom(3), time: '11:00', staff_id: s.ana })).then((r) => Response.json(r)));
  await press(/^11:00/);
  await see("You're booked");
  await press('My visits');
  await press('Cancel');
  await see('No upcoming visits.');
  await press('Book');
  await see('Choose a service');
  await press(/^Skin fade/);
  await press(/^Anyone/);
  await press(/^12:00/);
  await see(`Booking as ${email}`);
  await press('Book it');
  await see("You're booked");
  await press('Account');
  await see(`Signed in as ${email}`);
  await fill('Phone', '403-555-0188');
  await press('Save');
  await see('Saved.');
  await press('Sign out');
  await gone('Account');
  await see('Sign in');
});

it('books a past visit again, and deletes the account', async () => {
  const s = await newShop();
  const pat = await newCustomer();
  const v = await newVisit(s, { email: pat.email });
  await call('POST', `/appointments/${v.id}/status`, { status: 'no_show' });
  await call('POST', '/customer/code', { email: pat.email });
  await vi.waitFor(async () => call('POST', '/customer/verify', { email: pat.email, code: await codeFor(pat.email), web: true }));
  await open(`?shop=${s.slug}&visits=1`);
  await press(/^Book again/);
  await see('Skin fade with Ana');
  await press('Account');
  await press('Delete my account');
  await see('See, move or cancel your visits');
  await expect(pat.as('GET', '/customer/me')).rejects.toThrow();
});

it('shows a shop that is not there, and one with nothing to book', async () => {
  signOut();
  await open('?shop=no-such-shop');
  await see("We couldn't find that shop");
  await press('Sign in');
  await fill('Email', newEmail('x'));
  await press('Email me a code');
  await press(/^Use a different email/);
  await see('See, move or cancel your visits');
});

it('pays a bill with a tip and shows the receipt', async () => {
  const s = await newShop();
  await connectCards();
  const pat = await newCustomer();
  const v = await newVisit(s, { email: pat.email });
  await newVisit(s, { email: pat.email }, '14:00');
  await call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card', appointment_id: v.id });
  signOut();
  await open(`?shop=${s.slug}&visits=1`);
  await fill('Email', pat.email);
  await press('Email me a code');
  await see('We sent a 6-digit code');
  await fill('Code', await codeFor(pat.email));
  await press('Confirm');
  await see('Your bill at Bow River Barbers');
  await press('Add a tip and pay');
  await press('No tip');
  await see('Continue to payment · $42.00');
  await fill('Tip', '5');
  // Stripe's own script and card form
  let answer: { error?: { message: string } } = { error: { message: 'Your card was declined.' } };
  const mount = vi.fn();
  const Stripe = vi.fn(() => ({ elements: () => ({ create: () => ({ mount }) }), confirmPayment: async () => answer }));
  await press(/^Continue to payment/);
  const tag = () => document.querySelector('script[src^="https://js.stripe.com"]');
  await vi.waitFor(() => expect(tag()).not.toBeNull());
  tag()!.dispatchEvent(new Event('error'));
  await see("couldn't load the payment form");
  Object.assign(window, { Stripe });
  await press(/^Continue to payment/);
  await see('Pay $47.00');
  expect(mount).toHaveBeenCalled();
  await press('Pay $47.00');
  await see('Your card was declined.');
  answer = {};
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await press('Pay $47.00');
  await see('Receipts');
  await press(/^Receipt for \$47\.00/);
  await see('GST (123456789RT0001)$2.00Tip$5.00Total$47.00');
  await press(/^Receipt for \$47\.00/);
  await gone('GST (123456789RT0001)');
  await see('Past visits');
});

it('offers a move on the other shop’s own page, and says when a service is gone', async () => {
  const s = await newShop();
  const pat = await newCustomer();
  await newVisit(s, { email: pat.email });
  await call('PUT', `/services/${s.cut}`, { name: 'Skin fade', minutes: 30, price: '40', taxable: true, active: false });
  signOut();
  await call('POST', '/customer/code', { email: pat.email });
  await vi.waitFor(async () => call('POST', '/customer/verify', { email: pat.email, code: await codeFor(pat.email), web: true }));
  await open(`?shop=${s.slug}&visits=1`);
  await press('Move');
  await see("Skin fade can't be booked online any more");
  await press('Book');
  await see('No services are open for booking yet');
  await open('');
  await see('Upcoming visits');
  expect([...document.querySelectorAll('a')].find((a) => a.textContent === 'Move')!.getAttribute('href')).toBe(`book.html?shop=${s.slug}&visits=1`);
  stub(/customer\/appointments$/, refuse('try again soon', 503));
  await open('');
  await see('try again soon');
  await visit('/');
});

it('holds a time for a deposit, pays it, and says what cancelling costs', async () => {
  const s = await newShop({ cancelHours: 48 });
  await connectCards();
  await call('PUT', `/services/${s.cut}`, { name: 'Skin fade', minutes: 30, price: '40', deposit: '20' });
  const pat = await newCustomer();
  signOut();
  await call('POST', '/customer/code', { email: pat.email });
  await vi.waitFor(async () => call('POST', '/customer/verify', { email: pat.email, code: await codeFor(pat.email), web: true }));
  Object.assign(window, { Stripe: () => ({ elements: () => ({ create: () => ({ mount() {} }) }), confirmPayment: async () => (await stripeSays(s.slug, 'payment_intent.succeeded'), {}) }) });

  await open(`?shop=${s.slug}`);
  await see('$20.00 deposit');
  await press(/^Skin fade/);
  await press('Ana');
  await fill('Or pick a later day', dayFrom(5));
  await press(/^10:00/);
  await see('Cancel at least 2 days before and you get it back');
  await fill('Name', 'Pat Lee');
  await fill('Phone', '403-555-0142');
  await press('Continue to deposit');
  await see('Pay your deposit to book');
  await see("We're holding this time for 30 minutes.");
  await press('My visits'); // they wander off, and come back to it
  await see('not booked until the deposit is paid');
  await press('Pay deposit');
  await press('Pay $20.00');
  await see('$20.00 deposit paid');
  let asked = '';
  vi.stubGlobal('confirm', (text: string) => ((asked = text), true));
  await press('Cancel');
  await see('No upcoming visits.');
  expect(asked).toContain("You'll get your $20.00 deposit back.");

  // Tomorrow is inside the 48 hours.
  await press('Book');
  await press(/^Skin fade/);
  await press('Ana');
  await fill('Or pick a later day', dayFrom(1));
  await press(/^11:00/);
  await press('Continue to deposit');
  await see('so the shop keeps the deposit if you cancel or miss it');
  await press('Pay $20.00');
  await see("You're booked");
  await press('See my visits');
  await press('Cancel');
  await see('No upcoming visits.');
  expect(asked).toContain('so the shop keeps your $20.00 deposit');
  await see('deposit, kept by the shop');
  await press(/^Receipt for \$20\.00/);
  await see('Deposit$19.05GST (123456789RT0001)$0.95');
  vi.stubGlobal('confirm', () => true);
});
