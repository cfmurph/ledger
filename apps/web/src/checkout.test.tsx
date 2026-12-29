// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { button, call, connectCards, dayFrom, field, fill, gone, newCustomer, newEmail, newShop, newVisit, page, press, refuse, see, signIn, stripeSays, stub, tick, visit } from './testing';

const latest = async () => (await call('GET', '/sales'))[0];

it('takes cash with a tip and GST, and refunds it', async () => {
  const s = await newShop();
  await call('POST', `/products/${s.pomade}/receive`, { qty: 5, unit_cost: '9', paid_from: 'checking' });
  await visit('/checkout');
  await press(/^Skin fade/);
  expect((await button('Cash')).disabled).toBe(true); // nobody chosen yet
  await fill('Barber', 'Ana');
  await fill('Customer', 'Jo');
  await press(/^Pomade/);
  await press('One more Pomade');
  await press('One less Pomade');
  await press('20%');
  await see('Subtotal$62.00GST$3.10Tip$12.40Total$77.50');
  await press('One less Pomade');
  await press(/1 in this sale/);
  await press('Other');
  await fill('Tip amount', 'lots');
  await see('Enter the tip as an amount');
  await fill('Tip amount', '8');
  await press('Cash');
  await see('$50.00 paid in cash');
  await see('· Jo');
  await press('Refund');
  await see(/Sale #\d+ refunded/);
  expect(await latest()).toMatchObject({ status: 'refunded', total: '50.0000' });
  await fill('Show sales from', dayFrom(-3));
  await see('No sales that day');
});

it('records one sale when the reply is lost and pay is pressed again', async () => {
  await newShop();
  await visit('/checkout');
  await fill('Barber', 'Ana');
  await press(/^Skin fade/);
  let lost = false;
  stub(/POST \/api\/sales$/, async (body: object) => {
    const sale = await call('POST', '/sales', body);
    if (lost) return Response.json(sale);
    lost = true;
    throw new Error('network lost');
  });
  await press('E-transfer');
  await see('network lost');
  await press('E-transfer');
  await see('paid by e-transfer');
  expect(await call('GET', '/sales')).toHaveLength(1);
});

it('takes a card on the reader, and refunds debit once the card is back on it', async () => {
  const s = await newShop();
  await connectCards();
  await visit('/checkout');
  await fill('Barber', 'Ana');
  await press(/^Skin fade/);
  await press('Debit/credit');
  await see('Waiting for the card… $42.00');
  await press(/Simulate Interac debit/);
  await stripeSays(s.slug, 'payment_intent.succeeded', true);
  await see('$42.00 paid by card');
  await press('Refund');
  await see('Refunding sale');
  await press(/Simulate the debit card/);
  await stripeSays(s.slug, 'charge.refunded');
  await see(/Sale #\d+ refunded\./);
  expect((await latest()).status).toBe('refunded');
});

it('cancels a card payment that is waiting, and one left open', async () => {
  const s = await newShop();
  await connectCards();
  await call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card' });
  await visit('/checkout');
  await fill('Barber', 'Ana');
  await press('Cancel');
  await see('No sales yet today');
  await press(/^Skin fade/);
  await press('Debit/credit');
  await see('Waiting for the card');
  stub(/void$/, refuse("the card payment couldn't be cancelled", 409));
  await press('Cancel this payment');
  await see("couldn't be cancelled");
  stub(/void$/, () => call('POST', `/sales/${/sales\/(\d+)/.exec(id)![1]}/void`, {}).then((r) => Response.json(r)));
  const id = `sales/${(await latest()).id}`;
  await press('Cancel this payment');
  await gone('Waiting for the card');
  expect(await call('GET', '/sales')).toEqual([]);
});

it("sends a booked visit's bill to the customer's phone", async () => {
  const s = await newShop();
  await connectCards();
  const pat = await newCustomer();
  const v = await newVisit(s, { email: pat.email });
  await visit(`/checkout?staff=${s.ana}&service=${s.cut}&customer=Pat&appointment=${v.id}`);
  await press('Pay on phone');
  await see("Sent to the customer's phone");
  const [bill] = await pat.as('GET', '/customer/sales');
  await pat.as('POST', `/customer/sales/${bill.id}/pay`, { tip: '5' });
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await see('$47.00 paid by card');
  expect(location.hash).toBe('#/calendar');
});

it('books, moves through days, marks a no-show and checks the visit out', async () => {
  const s = await newShop({ textReminders: true });
  await visit(`/calendar?date=${dayFrom(1)}`);
  await press('Book a customer');
  await fill('Service', s.cut);
  await fill('Barber', 'Ana');
  await fill('Day', dayFrom(2));
  await press(/^10:00/);
  await press('Change time');
  await press(/^11:00/);
  await fill('Name', 'Pat Lee');
  await fill('Phone', '403-555-0142');
  await tick('They agreed');
  await press('Book');
  await see('Pat Lee is booked with Ana');
  await press(/^Pat Lee/);
  await see('Call 403-555-0142');
  await press('Mark as a no-show');
  await see('Pat Lee marked as a no-show');
  await see('No-show');
  await press(/^Pat Lee/);
  await press('Undo the no-show');
  await see('Pat Lee is booked again');
  await press('Previous day');
  await press('Next day');
  await press(/^Pat Lee/);
  const link = await button('Check out');
  await visit(link.getAttribute('href')!.slice(1));
  expect((await field('Customer')).value).toBe('Pat Lee');
  await press('Cash');
  await see('paid in cash');
  await visit(`/calendar?date=${dayFrom(2)}`);
  await press(/^Pat Lee/);
  await see('Paid.');
  await press('Close');
  await press('Today');
  await gone('Pat Lee');
});

it('marks a prepaid visit done', async () => {
  const s = await newShop();
  await connectCards();
  const pat = await newCustomer();
  const v = await newVisit(s, { email: pat.email });
  await pat.as('POST', `/customer/appointments/${v.id}/prepay`, {});
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await visit(`/calendar?date=${dayFrom(1)}`);
  await see('Prepaid');
  await press(/^Pat Lee/);
  await press(/^Mark done/);
  await see('they can add a tip in the app');
});

it("shows a barber their own calendar, checkout and pay, and not the shop's books", async () => {
  const s = await newShop();
  const email = newEmail('ana');
  await call('POST', `/staff/${s.ana}/login`, { email, password: 'ana-password' });
  await signIn(email, 'ana-password');
  await visit('/');
  await see('Ana');
  expect(page()).not.toContain('Books');
  await press('Phone calendar');
  await see('Ana');
  await visit('/checkout');
  await see('Ask the shop owner to connect one');
  await press(/^Skin fade/);
  await press('Cash');
  await see('paid in cash');
  expect(page()).not.toContain('Refund');
  await visit('/pay');
  await see('Cash $42.00');
  await visit('/products');
  await see('Pomade');
  await visit('/services');
  await see('30 min');
  await visit('/books');
  await see('This page is for the shop owner');
});

it('takes a deposit off the bill, keeps it for a no-show, and gives it back', async () => {
  const s = await newShop();
  await visit('/services');
  await see('connect Stripe in Settings');
  await connectCards();
  await visit('/services');
  await press('Actions for Skin fade');
  await press('Edit');
  await fill('Deposit to book online', '20');
  await press('Save');
  await see('$20.00');
  await visit('/settings');
  await fill('Give deposits back', 'at least 12 hours before');
  (await field('GST rate')).removeAttribute('step'); // the simulated browser gets 5 ÷ 0.001 wrong
  await press('Save');
  await see('Settings saved.');

  const pat = await newCustomer();
  const book = async (time: string) => {
    const b = await pat.as('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: dayFrom(2), time, name: 'Pat Lee', phone: '403-555-0142' });
    expect(b.deposit.cancel_hours).toBe(12);
    await pat.as('POST', `/customer/appointments/${b.id}/deposit`, {});
    return b.id as string;
  };
  const cal = async () => {
    await visit(`/calendar?date=${dayFrom(2)}`);
    await press(/^Pat Lee/);
  };
  await book('10:00');
  await cal();
  await see('Waiting for their $20.00 deposit');
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await cal();
  await see('$20.00 deposit paid. It comes off the bill at checkout.');
  await press('Check out');
  await see('Deposit paid-$20.00');
  await see('Left to pay$22.00');
  await press('Cash');
  await see('$22.00 paid in cash');
  await visit('/checkout');
  await press('Refund');
  await see('refunded');

  await book('11:00');
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await visit('/books');
  await see('Customer deposits you hold');
  await visit(`/calendar?date=${dayFrom(2)}`);
  await press(/^Pat Lee.*11:00/);
  await press('Mark as a no-show, keep $20.00');
  await see('You keep the $20.00 deposit.');
  await press(/^Pat Lee.*11:00/);
  await see('You kept their $20.00 deposit.');
  await press('Refund their deposit');
  await see('$20.00 refunded to Pat Lee.');

  await book('12:00');
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await visit(`/calendar?date=${dayFrom(2)}`);
  await press(/^Pat Lee.*12:00/);
  await press('Cancel this visit, refund $20.00');
  await see("Pat Lee's visit is cancelled.");

  // The deposit covers all of it.
  await call('PUT', `/services/${s.cut}`, { name: 'Skin fade', minutes: 30, price: '20', deposit: '20', taxable: false });
  const id = await book('13:00');
  await stripeSays(s.slug, 'payment_intent.succeeded');
  await visit(`/checkout?staff=${s.ana}&service=${s.cut}&customer=Pat&appointment=${id}&deposit=20.0000`);
  await press('Finish: paid by their deposit');
  await see('paid by their deposit');
});
