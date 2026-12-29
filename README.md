# ledger

A QBO-style double-entry accounting app: a TypeScript API over Postgres (the ledger rules live in the database) and a React web app.

```sh
pnpm install
pnpm dev          # starts Postgres (PGlite, data in .pglite/dev), migrates, API on :3000, web on http://localhost:5173
pnpm test         # same, on a fresh in-memory database; fails if any app's tests reach under 90% of its lines
pnpm db:types     # regenerate apps/api/src/db-types.ts from the migrations
```

GitHub Actions (`.github/workflows/checks.yml`) runs the typecheck, every test and the web build on each push and pull request, and daily at 4 a.m. Alberta time.

No Docker needed: dev and tests run [PGlite](https://pglite.dev), Postgres compiled to WebAssembly, behind a local Postgres socket (`scripts/pglite.mjs`). `psql postgres://postgres:postgres@localhost:5435/postgres` works while `pnpm dev` runs.
PGlite is a single session shared by every client, so the app uses one connection, and a `SET` (or a restore script's header) run from psql changes the app's session too; restart `pnpm dev` afterwards. COPY isn't supported, so load dumps made with `pg_dump --inserts`.
Production needs a real Postgres 17+: set `DATABASE_URL` (and leave `DB_POOL_MAX` unset), then `pnpm db:migrate`.

### Local deployment (for testing)

`docker compose up --build -d` runs the production image with a real Postgres 17 at http://localhost:8090: started the way AWS starts it: migrations first, then the app. Any Stripe or Resend keys come from `apps/api/.env`. Without `RESEND_API_KEY`, emails (sign-in codes too) go to `docker compose logs app`.

`node scripts/smoke.mts` then checks it end to end: a new shop sets up, a customer signs in with the emailed code, books, moves and cancels, the barber checks out a visit and the receipt reaches the customer, and another customer can't see any of it. `docker compose down` stops it; add `-v` to wipe its database.

### Going live on AWS

Two separate copies, QA and prod, each with its own network, database and keys. Dev is `pnpm dev` on your computer.

- **QA** updates by itself when `main` changes and its checks pass.
- **Prod** updates only when you run the "Release to prod" workflow. It takes the exact image QA is running.
- New migrations run as each version starts. If a version doesn't start, the old one keeps running. The old one is still serving while they run, so a migration mustn't remove something it uses.

Setting it up, in the AWS console (region Canada Central, `ca-central-1`, unless you set the variable `AWS_REGION`):

1. Turn on two-step sign-in for the AWS account's root user, and make yourself an admin user for everything else.
2. Route 53: register a domain, or add a hosted zone for one you have and point its name servers there.
3. CloudFormation → Create stack → upload `infra/aws/shared.yaml`, named `ledger-shared`.
4. GitHub → Settings → Environments: make `qa` and `prod`, and let only the `main` branch use each. Then Secrets and variables → Actions → Variables: add `AWS_ACCOUNT_ID`.
5. GitHub → Actions → Release to QA → Run workflow. This first run only uploads the image.
6. CloudFormation → upload `infra/aws/app.yaml`, named `ledger-qa`, with `Env` = `qa`. The database takes a while.
7. Secrets Manager → `ledger-qa-settings`: add the keys you want, named as in the rest of this README (`STRIPE_SECRET_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`…), then run Release to QA again. Leave `SECRET_KEY` alone. Without `RESEND_API_KEY`, emails, sign-in codes too, go to the `ledger-qa` log in CloudWatch.
8. For prod: run Release to prod, create the stack `ledger-prod` with `Env` = `prod`, add its keys to `ledger-prod-settings`, and release again.

QA refuses live Stripe keys and QuickBooks production. Never copy real customers into it.

Do these once for each environment:

- Stripe Dashboard → Webhooks: add `https://<your domain>/api/webhooks/stripe` listening to events on **connected accounts** (`payment_intent.succeeded`, `charge.refunded`, `payout.paid`, `account.updated`, `account.application.deauthorized`) and put its signing secret in `STRIPE_WEBHOOK_SECRET`. The app also needs `STRIPE_PUBLISHABLE_KEY`. Start with Stripe's **test** keys. To charge shops for Ledger, see [Charging shops](#charging-shops).
- Resend: verify your domain so sign-in codes and reminders reach inboxes.

GitHub's Actions variables `VITE_SUPPORT_EMAIL`, `APPLE_TEAM_ID`, `ANDROID_CERT_SHA256`, `VITE_APP_STORE_URL` and `VITE_PLAY_STORE_URL` go into the web build: the privacy page's contact, and the phone app's links once it's published.

Backups: prod can be restored to any minute of the last 35 days (RDS → Restore to point in time, which makes a new database). Try it once before the first real shop. To go back to an older version of the app, run Release to prod with that commit's ID; that doesn't undo migrations.

Check it: `https://<your domain>/api/` answers `{"status":"ok"}`, `/` is the staff sign-in, `/privacy.html` shows your email.

### Text reminders

Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` (a phone number, or an `MG…` messaging service). A shop then turns texts on in Settings, and only customers who tick the box get one. You pay Twilio for every shop's texts.

### QuickBooks Online

1. Make an app at developer.intuit.com with the Accounting scope, and add the redirect address `https://<your domain>/api/quickbooks/callback`.
2. Set `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`. It talks to Intuit's sandbox until `QBO_ENV=production`, which needs Intuit's production keys.

Owners connect under Reports, check where each account goes, and Ledger then sends one journal entry for each finished day. Every posted entry goes exactly once; one posted late into a sent day goes in a second entry for that day. Changing `SECRET_KEY` disconnects everyone, since it seals the tokens.

### Charging shops

Shops pay for Ledger through Stripe Billing, on the platform's own Stripe account. It stays off, and everything is free, until both prices below are set.

1. In Stripe, make a product with two monthly prices (Solo, one person; Shop, up to five) and set `STRIPE_PRICE_SOLO` and `STRIPE_PRICE_SHOP` to their `price_…` ids. The app shows whatever the prices say. To change a price, make a new one and update the id; shops already on the old price stay on it, so move them in Stripe and keep the id in step.
2. Webhooks: add a second endpoint, `https://<your domain>/api/webhooks/stripe-billing`, for events on **your account**: `customer.subscription.created`, `.updated` and `.deleted`. Put its secret in `STRIPE_BILLING_WEBHOOK_SECRET`.
3. Billing → Customer portal: let customers update their card, see invoices, cancel, and switch between the two prices.

A new shop has 30 free days, no card needed. After that, or when a payment fails or the plan is cancelled, it has 14 days of warnings and then becomes read-only: reports, refunds, sign-ins and paying still work, new sales and online bookings don't. For a shop you invoice by hand: `update tenants set billing_exempt = true where slug = '…'`.

## Rules the database enforces
- Entries start as drafts. Posting requires ≥ 2 lines that sum to exactly 0 and a date after the tenant's period lock (Settings → Lock the books; only days before today).
- Posted entries and their lines never change. Corrections use `POST /entries/:id/reverse`.
- Money is `numeric(19,4)` and travels as strings (`"249.99"`), never floats. Positive = debit, negative = credit.
- Every request runs as `ledger_app` with `app.tenant_id` set, so row-level security hides other tenants.
- `audit_log` records every change and is append-only.

## API
Sign up (`POST /signup` creates the shop, its owner login and a barber-shop chart of accounts) or sign in (`POST /login`); both set an HttpOnly `sid` session cookie that every other route needs. Barbers (logins the owner gives from Team) may read the team, services and products; everything else is owner-only. The API accepts JSON bodies only.

`POST /signup` · `POST /login` · `POST /logout` · `GET /me` · `GET /company` · `PUT /settings` · `GET|POST /staff` · `PUT /staff/:id` · `POST /staff/:id/login` · `GET|POST /services` · `PUT /services/:id` · `GET|POST /products` · `PUT /products/:id` · `POST /products/:id/receive` · `POST /products/:id/count` · `GET|POST /sales` · `POST /sales/:id/refund` (its deposit too) · `POST /sales/:id/void` · `GET /appointments?date=` · `POST /appointments/:id/status` · `GET /sales/:id` · `POST /sales/:id/charge` · `GET /stripe/status` · `POST /staff/:id/calendar` · `GET /public/calendar/:token.ics` · `GET|POST /accounts/suggested` · `GET /export/quickbooks?from=&to=` · `GET /billing` · `POST /billing/checkout|portal` (owner only) · `POST /webhooks/stripe-billing` · `POST /stripe/connect` (owner only) · `POST /stripe/reader` · `POST /stripe/simulate-tap` · `POST /webhooks/stripe` · `GET /barbers/statement?from=&to=` · `GET /barbers/pay-period?offset=` · `POST /barbers/:id/pay` (optional `through`) · `POST /barbers/:id/rent/charge` · `POST /barbers/:id/rent/receive` · `GET|POST /close` · `GET /reports/gst?from=&to=` · `POST /reports/gst/pay` · `POST /expenses` (needs a `key` UUID) · `GET /purchases?year=` · `GET|POST /entries/:id/receipts` · `PUT /entries/:id/supplier-gst` · `GET /receipts/:id/file` · `DELETE /receipts/:id` · `GET /books` · `GET|POST /bills` (needs a `key` UUID) · `POST /bills/:id/pay` · `POST /bills/:id/void` · `POST /barbers/:id/payroll` (needs a `key` UUID) · `GET|POST /payroll/remittance` · `GET /renter-ei?month=` · `POST /barbers/:id/ei` · `POST /renter-ei/:id/undo` · `GET /reports/tax-pack?year=` · `PUT /accounts/:id/tax-line` · `GET|PUT /partners` · `GET|POST /users` · `PUT|DELETE /users/:id` · `DELETE /users/:id/2fa` · `POST /password/forgot` · `POST /password/reset` · `POST /password/change` · `GET /2fa` · `POST /2fa/setup|enable|disable|backup-codes` · `POST /customer/code` · `POST /customer/verify` · `POST /customer/logout` · `GET|PUT|DELETE /customer/me` · `GET|POST /customer/shops` · `GET /customer/appointments` · `POST /customer/appointments/:id/cancel|move|deposit` · `GET /customer/sales` · `GET /customer/sales/:id` · `POST /customer/push-token` · `POST /customer/sales/:id/pay` · `POST /sales/:id/send-to-phone` · `GET|POST /accounts` · `GET|POST /entries` · `POST /entries/:id/post` · `POST /entries/:id/reverse` · `PUT /period-lock` · `GET /reports/trial-balance` · `GET /reports/pnl?from=&to=` · `GET /reports/monthly?year=` · `GET /reports/balance-sheet?asOf=` · `POST /import/accounts` · `POST /import/entries`

## Barber shop
- **Checkout** rings up services and products for one barber, adds a tip and takes cash. The API prices every sale from the catalog. Tax is rounded half-up once per sale, and tips are never taxed. Each paid sale posts one entry (`external_id sale:<id>`):
  - Dr Cash drawer (or Stripe clearing); Cr Service income, Product sales, Sales tax payable, Tips payable.
  - Dr Cost of goods sold / Cr Inventory at average cost.
  - A commission barber's cut: Dr Commission expense / Cr Due to barbers.
  - A booth renter's services go to Due to barbers instead of income.
- **Refunds** reverse the sale's entry and put its products back in stock.
- **Booking:** customers book in the phone app (below); staff book phone-ins and walk-ins from Calendar → Book a customer (`POST /appointments`; barbers book only themselves).
  - Free times come from each barber's weekly hours minus their bookings, on a 15-minute grid, in the shop's time zone.
  - Booking locks the barber's row, so two customers can't take the same time.
  - Public routes (no sign-in): `GET /public/:slug` and `GET /public/:slug/slots?service=&staff=&date=`. Booking, `POST /public/:slug/appointments`, needs a signed-in customer.
  - **Booking link and QR code** (Settings): `book.html?shop=<slug>`. It opens the app on that shop when the app is installed; otherwise customers book on that page. They sign in once with an emailed code (an HttpOnly `cid` cookie), and can move, cancel or rebook visits, pay bills, see receipts, and change their details or delete their account. `&visits=1` opens My visits. Store links show once `VITE_APP_STORE_URL` and `VITE_PLAY_STORE_URL` are set.
- **Deposits and no-shows:** set a deposit on a service (Services) and how much notice gives it back (Settings; 24 hours to begin with). It's asked for when customers book online, once the shop has connected Stripe. Phone-ins aren't asked.
  - Booking holds the time for 30 minutes. If the deposit isn't paid by then, a check every minute (`releaseOverdue`) calls the payment off at Stripe and lets the time go. If Stripe won't, because it's going through, the time stays held.
  - A paid deposit is the customer's money: Dr Stripe clearing / Cr Customer deposits (2350), with no income or GST. Books takes it off "what's yours to spend".
  - At checkout it comes off the bill, and the sale's income, GST and commission are booked in full. Refunding that sale refunds the deposit too.
  - A customer who cancels with enough notice is refunded. Later than that they're told the shop keeps it, and have to confirm. Moving a visit keeps its deposit and terms, and needs the same notice.
  - A no-show or late cancellation keeps the deposit: Dr Customer deposits / Cr No-show and late cancellation fees (4300) and GST, which counts as already inside it (5/105; Excise Tax Act, s. 182). A chair renter's goes to them instead. Undoing the no-show reverses it, and an owner can still refund it.
  - Cancelling from the calendar always refunds it.
- **Customers** use only the phone app. They sign in with their email and a 6-digit code (no password), and the app sends the session as `Authorization: Bearer`.
  - My visits lists their visits at every shop. Upcoming ones can be moved or cancelled until the shop checks them out.
  - Bookings made earlier with the same email (staff can add it) are linked to the account.
  - Customers can delete their account. Shops keep the bookings, unlinked.
  - Checking out a booking links the sale to the customer, so it shows under Receipts with its lines, GST and tip.
  - **Pay on phone:** at Checkout, a booking on a customer's account gets a "Pay on phone" button. The customer gets a push and an email, picks a tip, and pays with Stripe (card, Apple Pay, Google Pay) in the app; the card is saved for next time at that shop. The usual `payment_intent.succeeded` webhook marks it paid. Needs `STRIPE_PUBLISHABLE_KEY` as well as `STRIPE_SECRET_KEY`.
  - **Reminders:** every 10 minutes the API emails (and pushes to the phone app) visits starting in 23 to 25 hours, once each. Push goes through Expo; set `EXPO_ACCESS_TOKEN` if the Expo project requires it.
- **E-transfer** at Checkout is paid on the spot, like cash, and goes to Checking. Record it once the transfer has arrived.
- **Card payments** use Stripe Terminal. Each shop has its own Stripe account (Connect, direct charges): the owner connects it in Settings, and its sales, refunds, fees and payouts all happen there. The platform's Stripe account must have Connect turned on.
  - Put `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in `apps/api/.env` (git ignores it). Charges are in Canadian dollars (set `STRIPE_CURRENCY` to change it). Connect a reader in Settings. In test mode, the code `simulated-wpe` adds a simulated reader, and Checkout offers buttons that simulate a credit card or Interac debit. Interac refunds need the customer's card on the reader, so the sale shows as refunded once `charge.refunded` arrives.
  - Locally, forward webhooks with `stripe listen --forward-connect-to localhost:3000/webhooks/stripe`, and use the `whsec_…` secret it prints.
  - A card sale stays open until `payment_intent.succeeded` arrives; then it posts like a cash sale, debiting Stripe clearing.
  - `charge.refunded` (full refunds only) reverses the sale.
  - `payout.paid` posts Dr Checking (net) / Dr Card fees / Cr Stripe clearing (gross) to each shop in the payout.
  - Every webhook is safe to repeat.
- **Calendar** shows a day of bookings per barber (barbers see their own). Check out opens Checkout with the booking filled in.
- **Barber pay:** tip, commission and booth-renter lines carry the barber's id, so each barber's statement comes straight from the ledger.
  - The statement shows what each barber took in by payment type (cash, e-transfer, debit/credit), tips, commission or sales, what was paid or settled, what's owed, and rent due.
  - **Pay every 2 weeks:** set the first day of a pay period in Settings. Barber pay then steps through 2-week periods (payday is the day after each ends). Paying for a period pays what was earned by its last day, less every payout so far, once per period (`barberpay|payroll:<barber>:period:<last day>`); later earnings wait for the next payday. Without a schedule, paying clears what's owed as of today.
  - **Monthly cap on the shop's cut** (Team, commission barbers): the shop keeps its share (100% − their commission %) until it reaches the cap in a calendar month; then the barber keeps 100% until the 1st. Every payment type counts. Each paid sale stores its commission, so the month's total is a sum. A refund doesn't recalculate commission already paid on later sales that month.
  - Booth rent is charged once a month (`rent:<barber>:<yyyy-mm>`). It's received in cash, by transfer, or kept back from earnings.
  - Commission and hourly barbers are employees, so they're paid through **Run payroll**. Gross pay is what they're owed (commission and tips) plus hours × rate. The owner copies CPP, CPP2, EI and income tax from CRA's Payroll Deductions Online Calculator, and the app adds the employer's share (CPP matched, EI × 1.4). Each pay run is kept for T4 totals.
  - **EI for chair renters:** the CRA treats a barbershop or salon as the employer, for EI only, of self-employed barbers and hairdressers who rent a chair, and it pays both shares. Barber pay → EI for chair renters works it out a month at a time.
    - A month covers the Sunday-to-Saturday weeks that end in it, and can be recorded once the last one is over.
    - Without the renter's expenses, a week's insurable earnings are days worked × 1/390 of the yearly maximum, at most 1/78. With them, it's earnings less expenses. The yearly maximum applies either way. Days and total earnings are filled in from Ledger's sales and finished visits, for the owner to check.
    - It posts Dr Employer CPP and EI / Cr EI payable (`renterei:<barber>:<yyyy-mm>:<uuid>`), so it joins **Owing to the CRA**. Undo reverses it.
    - Rates (outside Quebec) are in `apps/api/src/shop/renter-ei.ts`; add each new year's there.
    - Turn it off in Team for a renter who doesn't do hair.
  - The **Owing to the CRA** card totals payroll deductions until they're recorded as remitted. The app doesn't calculate deductions or annual maximums itself.
- **GST (Alberta, 5%):**
  - New shops start at a 5% GST rate, charged only once the GST number is set, and services are GST-taxable by default.
  - Add the GST number and filing period in Settings. Once it's set, sales and booth rent are charged with GST.
  - GST paid on stock deliveries and expenses (New → Expense) is tracked as input tax credits (account 1410).
  - **Receipts:** a photo or PDF can go on any expense or bill, when recording it or later in Books → Receipts, which lists what's missing.
    - The supplier's GST number is asked for once a purchase with GST reaches $100, when the CRA wants it before the GST is claimed back.
    - Photos are shrunk in the browser, which also drops their location. Files are checked by their contents, up to 5 MB each and 10 per purchase.
    - They're stored in the database, so its backups cover them. A receipt can't be removed once its period is locked.
  - Reports → GST Return shows lines 101, 105, 108 and 109 for any period. "Record as filed" clears the period's GST and posts the payment or refund to checking, once per period.
- **Who can sign in** (Settings):
  - The **owner** made the shop.
  - **Admins** can do everything the owner can; add one with an email and a temporary password.
  - **Barbers** get a sign-in from Team, and see only their own calendar, sales, pay and pay rate.
  - The owner's sign-in can't be changed or removed. Removing a sign-in, or setting a barber inactive, signs them out at once.
- **Security:**
  - Sign-in and sign-up allow 10 tries a minute per address, public bookings 10 a minute, everything else 300.
  - The session cookie is https-only except in local dev (`NODE_ENV=development`).
  - Errors never echo database text.
- **Forgot password:** the sign-in screen emails a one-time link that works for an hour and signs the user out everywhere. Two-step sign-in stays on.
  - Email goes through [Resend](https://resend.com): set `RESEND_API_KEY`, `EMAIL_FROM` and `APP_URL` (the web address the link points to).
  - Without a key, the email is only written to the API log, which is fine for local dev.
- **Password and two-step** (menu, for everyone): change your password, which signs out your other devices.
- **Two-step sign-in:** scan a QR code into an authenticator app; after that, signing in asks for a 6-digit code after the password. Codes can't be reused.
  - Turning it on shows 10 one-time backup codes for a lost phone, and you can make a new set at any time.
  - The secrets are encrypted with `SECRET_KEY`, a long random string. Set it in `apps/api/.env`; the server won't start without it outside local dev. Losing or changing it turns off everyone's two-step sign-in.
  - An owner or admin can turn it off for someone who lost their phone (Settings → Who can sign in).
  - Only the owner can turn off their own.
- **Year-end tax pack** (Reports → Year-end Tax Pack), for one calendar year:
  - **T2125:** income, cost of goods sold (opening inventory, purchases, closing inventory) and expenses by line. Each account's line is set at the bottom of the page; unset accounts count as other income or other expenses. Net income matches the P&L.
  - **Owner shares:** a sole owner by default. When a partner joins, set everyone's shares from the start date, and each day's profit is split by the shares in force that day.
  - **T4 totals** per employee from the pay runs, plus the employer's CPP and EI. SINs aren't stored. Chair renters get their own list (code 83, boxes 18 and 24, code 13), and the loose ends name any month missing their EI.
  - GST returns recorded, booth-renter totals, and a list of loose ends (payroll still owing, unfiled GST, no December stock count, unmapped accounts).
  - Every section downloads as CSV, and the page prints. Nothing is e-filed.
- **Close the day** shows what the cash drawer should hold (opening + cash in − cash out). The counted difference posts to Cash over/short.
- **Inventory** is a ledger of stock moves (on hand = their sum). Receiving stock moves the moving-average cost and posts Dr Inventory / Cr Checking or Cash. A count books the difference to Inventory shrinkage.

## Customer app (`apps/mobile`)

One Expo (React Native) app for iPhone and Android, for every shop's customers. Customers sign in with an emailed code, add shops by scanning a QR code or pasting a booking link, book, move and cancel visits, see receipts, and add a tip and pay bills their barber sends to their phone. Customers without the app do the same on the booking page (`book.html?shop=<slug>`), except paying ahead for a visit. It talks to the `/customer/*` and `/public/*` API through the typed client in `packages/customer-api`.

```sh
pnpm dev                                   # the API, on :3000
cd apps/mobile && npx expo start --ios     # opens it in Expo Go in the iOS Simulator
```

- The Simulator reaches the API at `localhost:3000`. On a real phone set `EXPO_PUBLIC_API_URL=http://<this Mac's LAN address>:3000`.
- Expo Go can't receive push notifications or show Apple Pay or Google Pay. Use a development build (`eas build --profile development`) to test those.
- Paying needs `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` on the API. Stripe's test card is 4242 4242 4242 4242.

**Releasing to the App Store and Google Play** (builds and store uploads go through [EAS](https://expo.dev/eas), Expo's build service):

1. Accounts: an [Apple Developer](https://developer.apple.com/programs/) membership ($99 US a year), a [Google Play Console](https://play.google.com/console/signup) account ($25 US once) and a free [Expo](https://expo.dev/signup) account.
2. In `apps/mobile`, run `npx eas-cli login`, then `npx eas-cli init` (adds the project id to `app.json`; push notifications need it).
3. Set the API's address for the builds: `npx eas-cli env:create --name EXPO_PUBLIC_API_URL --value https://<your domain>/api --environment production --environment preview`.
4. Build the web app with these set, so its site can open the app and the stores have a privacy policy:
   - `VITE_SUPPORT_EMAIL`: the support address shown on `/privacy.html`. Both stores ask for the privacy policy link and a support contact.
   - `APPLE_TEAM_ID`: from developer.apple.com → Membership. The build writes `/.well-known/apple-app-site-association`.
   - `ANDROID_CERT_SHA256`: from `npx eas-cli credentials -p android` or Play Console → App signing (comma-separate several). The build writes `/.well-known/assetlinks.json`.
   - Build the app itself with `APP_DOMAIN=<that site's domain>` (an EAS env variable) so booking links open it.
5. Stripe: add the Apple Pay merchant id `merchant.com.ledger.customer` in the Apple Developer portal and connect it in the Stripe Dashboard (Settings → Payment methods → Apple Pay).
6. Add an `EXPO_TOKEN` repository secret (expo.dev → Access tokens). Then run **Actions → Customer app build** with `production`: it builds both apps and sends them to TestFlight and Google Play internal testing. The first Android upload has to be done by hand in Play Console.
7. In App Store Connect and Play Console, fill in the listing: screenshots, the privacy answers (email, name, phone, purchase history; no tracking) and the review notes. Give the reviewers a test email whose code you can read, since sign-in is by emailed code.

The bundle id is `com.ledger.customer` on both stores. Change it in `app.json` and `apps/web/vite.config.ts` before the first upload if you want your own.

## Importing data
**Import data** in the web app takes several files at once and parses them in the browser; only normalized rows reach the API.

| File | What it brings in |
|---|---|
| CSV, TSV, semicolon/pipe text, Excel (.xlsx/.xls/.ods) | Chart of accounts, opening balances, bank/card transactions, or journal/GL lines; columns auto-map and are remembered per layout |
| OFX / QFX / QBO (Web Connect) | Bank and card transactions, categorized per payee |
| QuickBooks Desktop IIF | Accounts (`!ACCNT`) and transactions (`!TRNS`/`!SPL`) |
| Sage 50 (US) exports | Chart of accounts (numeric type codes) and General Journal (signed amounts) |

Re-importing a file is safe: every entry carries an `external_id`, and ones already in the ledger are skipped. Sample files are in `apps/web/src/import/fixtures/`. The Sage 50 type codes come from Sage's documentation and still need checking against a real export.
