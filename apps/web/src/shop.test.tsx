// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { totp } from '../../api/src/totp';
import { browser, button, call, dayFrom, everyDay, field, fill, gone, lastMail, newEmail, newShop, page, press, refuse, see, signIn, signOut, stub, tick, visit } from './testing';

it('signs up, signs out, resets a forgotten password and signs in', async () => {
  signOut();
  const email = newEmail('new');
  await visit('/');
  await press('New here? Set up a shop');
  await fill('Shop name', 'Fade Co');
  await fill('Kind of shop', 'Hair salon');
  await fill('Email', email);
  await fill('Password', 'first-password');
  await press('Create shop');
  await see('Get your shop ready');
  await press('Sign out');
  await fill('Email', email);
  await fill('Password', 'wrong-password');
  await press('Sign in');
  await see(/wrong|incorrect|match/i);
  await press('Forgot your password?');
  await fill('Email', email);
  await press('Email me a link');
  await see("we've sent it a link");
  await visit(/#(\/reset\/[\w-]+)/.exec(await lastMail(email))![1]);
  await fill('New password', 'second-password');
  await press('Save password');
  await see('Password changed. Sign in with your new password.');
  await visit('/');
  await fill('Email', email);
  await fill('Password', 'second-password');
  await press('Sign in');
  await see('Get your shop ready');
});

it('changes the password, and turns two-step sign-in on and off', async () => {
  const { email } = await newShop();
  await visit('/security');
  await fill('Current password', 'not this');
  await fill('New password', 'another horse');
  await press('Change password');
  await see(/password/);
  await fill('Current password', 'correct horse');
  await press('Change password');
  await see('Password changed. Other devices are signed out.');
  await press('Set up two-step sign-in');
  await see("Can't scan?");
  const secret = document.querySelector('code.secret')!.textContent!.replaceAll(' ', '');
  const code = (ahead: number) => totp(secret, Math.floor(Date.now() / 30000) + ahead);
  await fill('Code from the app', '000000');
  await press('Turn on');
  await see(/code/);
  await fill('Code from the app', code(-1));
  await press('Turn on');
  await see('Save these backup codes');
  await press('Copy codes');
  const [first, second, third] = browser.copied.split('\n');
  await press("I've saved them");
  await fill('For new backup codes', code(0));
  await press('Make new backup codes');
  await see('Save these backup codes');
  await press('Copy codes');
  expect(browser.copied).not.toContain(first);
  const fresh = browser.copied.split('\n');
  expect([second, third]).not.toContain(fresh[0]);
  await press('Sign out');
  await fill('Email', email);
  await fill('Password', 'another horse');
  await press('Sign in');
  await fill('Code from your authenticator app', fresh[0]);
  await press('Sign in');
  await see('On.');
  await fill('To turn it off', code(1));
  await press('Turn off');
  await see('Two-step sign-in is off.');
});

it('sets up the team: pay, hours, a sign-in and a calendar link', async () => {
  await newShop();
  await visit('/team');
  await see('50% commission');
  await press('Add barber');
  await fill('Name', 'Cy');
  await fill('Commission', '45');
  await fill("Shop's monthly cap", '1500');
  await press('Save');
  await see('45% commission, shop capped at $1,500.00/month');
  await press('Add barber');
  await fill('Name', 'Di');
  await fill('Paid by', 'Booth rent');
  await fill('Booth rent per month', '650');
  await press('Save');
  await see('$650.00/month booth rent');
  await press('Add barber');
  await fill('Name', 'Ed');
  await fill('Paid by', 'Hourly / salary');
  await fill('Hourly rate', '21');
  await tick('Tue');
  await press('Save');
  await see('$21.00/hour');
  await see('Wed–Sat');
  await press('Edit');
  await see('Edit Ana');
  await fill('Name', 'Ana B');
  await press('Save');
  await see('Ana B saved.');
  await see('Ana B50% commission'); // the list has caught up
  await press('Give sign-in');
  const email = newEmail('ana');
  await fill('Email', email);
  await fill('Temporary password', 'temp-password');
  await press('Create sign-in');
  await see(`Ana B can now sign in as ${email}`);
  await press('Give sign-in');
  await fill('Email', email);
  await fill('Temporary password', 'temp-password');
  await press('Create sign-in');
  await see(/already/);
  await press('Cancel');
  await press('Calendar app link');
  await see('Ana B');
  expect((await call('GET', '/staff')).map((x: { name: string }) => x.name).sort()).toEqual(['Ana B', 'Bo', 'Cy', 'Di', 'Ed']);
});

it('keeps services and products, receives a delivery once and counts stock', async () => {
  const s = await newShop();
  await visit('/services');
  await press('New service');
  await fill('Name', 'Beard trim');
  await fill('Length', '15');
  await fill('Price', '20');
  await press('Save');
  await see('Beard trim saved.');
  await press('Actions for Beard trim');
  await press('Edit');
  await fill('Price', '22.5');
  await press('Cancel');
  await visit('/products');
  await press('New product');
  await fill('Name', 'Comb');
  await fill('Retail price', '8');
  await press('Save');
  await see('Comb saved.');
  await see('Reorder');

  const row = () => call('GET', '/products').then((all) => all.find((p: { id: string }) => p.id === s.pomade));
  await press('Receive stock'); // the first row
  await see('Receive ');
  const name = /Receive (Comb|Pomade)Quantity/.exec(page())![1];
  await fill('Quantity received', '10');
  await fill('Cost per item', '9');
  await fill('GST paid on the invoice', '4.50');
  stub(/receive$/, async (body: object) => {
    const id = name === 'Pomade' ? s.pomade : (await call('GET', '/products')).find((p: { name: string }) => p.name === 'Comb').id;
    return call('POST', `/products/${id}/receive`, body).then(() => refuse('network lost', 500)(), (e: Error) => refuse(e.message, 409)());
  });
  await press('Save');
  await see('network lost');
  await press('Save');
  await see('this delivery is already recorded');
  await press('Cancel');
  await visit('/products');
  await press('Count stock');
  await see('The books say');
  await fill('Counted on the shelf', '7');
  await press('Save');
  await see(/: [+-]?\d+ booked/);
  if (name === 'Pomade') expect((await row()).on_hand).toBe(7);
});

it('closes the day, over or short', async () => {
  const s = await newShop();
  await call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash' });
  await visit('/close');
  await see('Should be in the drawer$42.00');
  await fill('Cash counted', '40');
  await press('Book the count');
  await see('Drawer short by $2.00');
  await see("This day's count is booked.");
  stub(/\/close\?date/, refuse('no such day'));
  await fill('Day', dayFrom(-1));
  await see('no such day');
});

it('adds what the shop pays for', async () => {
  await newShop();
  await visit('/costs');
  await see('Everyday costs');
  const n = Number(/Add (\d+)/.exec((await button(/^Add \d+/)).textContent!)![1]);
  document.querySelector<HTMLInputElement>('.choice input:checked:not(:disabled)')!.click();
  await press(`Add ${n - 1}`);
  await see(`${n - 1} accounts added.`);
  expect(location.hash).toBe('#/');
});

it('saves settings, locks the books and prints the booking code', async () => {
  const s = await newShop();
  await visit('/settings');
  await fill('Shop name', 'Bow Cuts');
  await fill('GST filing period', 'Monthly');
  await fill('Pay barbers every 2 weeks', dayFrom(-20));
  await tick('Text a reminder');
  (await field('GST rate')).removeAttribute('step'); // the simulated browser gets 5 ÷ 0.001 wrong
  await fill('GST registration number', '12');
  await press('Save'); // the browser stops this one
  await fill('GST registration number', '987654321RT0001');
  await press('Save');
  await see('Settings saved.');
  expect(await call('GET', '/company')).toMatchObject({ name: 'Bow Cuts', gst_period: 'monthly', gst_number: '987654321RT0001', text_reminders: true });
  await fill('Locked through', dayFrom(5));
  await press('Lock');
  await see(/today|future|before/i);
  await fill('Locked through', dayFrom(-400));
  await press('Lock');
  await see('Books locked.');
  await press('Copy link');
  expect(browser.copied).toContain(`/book.html?shop=${s.slug}`);
  await press('Print QR code');
  expect(browser.printed).toBe(1);
});

it('connects Stripe and a card reader', async () => {
  await newShop();
  await visit('/settings');
  await press('Connect Stripe');
  await visit('/settings');
  await see('Enter the code shown on your Stripe card reader');
  await fill('Street address', '1 Main St');
  await fill('City', 'Calgary');
  await fill('Postal code', 'T2P 1J9');
  await press('Connect reader');
  await see('Card reader connected.');
  await see('Checkout can take cards.');
});

it('gives and takes away sign-ins', async () => {
  const s = await newShop();
  await call('POST', `/staff/${s.ana}/login`, { email: newEmail('ana'), password: 'ana-password' });
  await visit('/settings');
  const admin = newEmail('admin');
  await fill('Admin email', admin);
  await fill('Temporary password', 'admin-password');
  await press('Add admin');
  await see(`${admin} can now sign in as an admin.`);
  const users = await call('GET', '/users');
  const ana = users.find((u: { role: string }) => u.role === 'barber').email;
  await fill(`Role for ${ana}`, 'admin');
  await see(`${ana} is now an admin.`);
  await fill(`Role for ${ana}`, 'barber');
  await see(`${ana} is now a barber.`);
  await press('Remove');
  await see('can no longer sign in.');
  stub(/GET \/api\/users$/, users.map((u: object) => ({ ...u, two_step: true })));
  stub(/DELETE .*2fa$/, {});
  await visit('/settings');
  await press('Turn off 2-step');
  await see('Two-step sign-in is off for');
  await signIn(s.email, 'correct horse');
});

it('says what the Ledger plan needs, and opens it', async () => {
  await newShop();
  const plans = [
    { plan: 'solo', label: 'Solo', staff: 1, amount: '39.00', currency: 'cad' },
    { plan: 'shop', label: 'Shop', staff: 5, amount: '79.00', currency: 'cad' },
  ];
  const soon = new Date(Date.now() + 2.5 * 86400000).toISOString();
  const state = (over: object) => stub(/GET \/api\/billing$/, { on: true, plan: null, subscribed: false, trial_ends_at: soon, read_only_on: null, plans, ...over });
  state({ state: 'trial' });
  stub(/billing\/(checkout|portal)/, { url: '#/reports' });
  await visit('/settings');
  await see('Your free month ends in 3 days.');
  await press(/^Solo: 39.00 CAD a month/);
  await see('Business overview');
  for (const [over, text] of [
    [{ state: 'exempt' }, 'Your shop is billed separately'],
    [{ state: 'grace', read_only_on: soon }, 'Your free month is over.'],
    [{ state: 'read_only' }, 'Your shop is read-only until'],
    [{ state: 'grace', subscribed: true, read_only_on: soon }, "Your last payment didn't go through."],
    [{ state: 'paid', plan: 'shop', subscribed: true }, "You're on the Shop plan."],
  ] as const) {
    state(over);
    await visit('/settings');
    await see(text);
  }
  await press('Manage plan');
  await see('Business overview');
});

it('shows an empty shop what to do, a full one its numbers, and unknown pages as such', async () => {
  const s = await newShop();
  await call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash' });
  await call('PUT', `/staff/${s.bo}`, { name: 'Bo', pay_type: 'booth_rent', rent_amount: '500', hours: everyDay });
  await visit('/');
  await see('Recent activity');
  await see(/Money in, \d{4}\$40\.00/);
  await fill('Search transactions', 'fade');
  await press('More');
  (await field('Search transactions')).form!.requestSubmit();
  await see('Matching “fade”');
  await visit('/nowhere');
  await see('Page not found');
  stub(/GET \/api\/accounts$/, []);
  await visit('/');
  await see('Set up your books');
  stub(/GET \/api\/me$/, refuse('please sign in', 401));
  await visit('/');
  await see('Forgot your password?');
  await gone('Set up your books');
});
