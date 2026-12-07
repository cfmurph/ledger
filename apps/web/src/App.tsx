import { useState } from 'react';
import { Accounts } from './Accounts';
import { Journal } from './Journal';
import { Reports } from './Reports';

const screens = { Journal, Accounts, Reports };
type Screen = keyof typeof screens;

export function App() {
  // shortcut: company is picked by raw ID with no login; replace with real auth sessions next.
  const [tenant, setTenant] = useState(localStorage.getItem('tenant') ?? '');
  const [screen, setScreen] = useState<Screen>('Journal');
  const Current = screens[screen];

  return (
    <>
      <header>
        <h1>Ledger</h1>
        <nav>
          {(Object.keys(screens) as Screen[]).map((s) => (
            <button key={s} aria-current={s === screen ? 'page' : undefined} onClick={() => setScreen(s)}>
              {s}
            </button>
          ))}
        </nav>
        <label>
          Company ID{' '}
          <input
            value={tenant}
            inputMode="numeric"
            size={4}
            onChange={(e) => {
              setTenant(e.target.value);
              localStorage.setItem('tenant', e.target.value);
            }}
          />
        </label>
      </header>
      <main>
        {/^\d+$/.test(tenant) ? <Current key={tenant} tenant={tenant} /> : <p>Enter a company ID to start.</p>}
      </main>
    </>
  );
}
