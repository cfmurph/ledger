import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../ui';

// A shop's booking link and QR code: book.html?shop=<slug> (older links: book.html#<slug>). With the app installed the
// link opens the app on that shop; this page is what everyone else sees. Customers book, pay and see visits in the app only.
const slug = new URLSearchParams(location.search).get('shop') ?? location.hash.slice(1).split('/')[0];
const stores = [
  { name: 'App Store', url: import.meta.env.VITE_APP_STORE_URL as string | undefined },
  { name: 'Google Play', url: import.meta.env.VITE_PLAY_STORE_URL as string | undefined },
].filter((s) => s.url);

export function Book() {
  const [shop, setShop] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (slug)
      api<{ shop: { name: string } }>(`/public/${slug}`).then(
        (r) => setShop(r.shop.name),
        () => setError("We couldn't find that shop. Check the link."),
      );
  }, []);

  return (
    <main className="book">
      <header className="book-head">
        <Icon.Scissors />
        <h1>{shop ?? 'Book your barber'}</h1>
      </header>
      <section className="card book-card">
        {error ? (
          <p role="alert">{error}</p>
        ) : (
          <>
            <h2>Book in the Ledger app</h2>
            <p className="muted">
              Book{shop ? ` with ${shop}` : ''}, move or cancel visits, see your receipts and pay from your phone. Get the app, then open this link again or scan the shop's QR
              code.
            </p>
            {stores.length ? (
              <div className="store-links">
                {stores.map((s) => (
                  <a key={s.name} className="button primary" href={s.url}>
                    Get it on {s.name}
                  </a>
                ))}
              </div>
            ) : (
              <p>The app is coming soon to the App Store and Google Play. Until then, call the shop to book.</p>
            )}
          </>
        )}
      </section>
    </main>
  );
}
