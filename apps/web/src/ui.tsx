import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';

// Hand-drawn 24×24 stroke icons. aria-hidden: every use sits next to a text label or an aria-label.
const svg = (paths: ReactNode) => () => (
  <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {paths}
  </svg>
);
export const Icon = {
  Logo: svg(<path d="M4 19V5l8 4 8-4v14l-8-4-8 4z" />),
  Home: svg(<path d="M3 11l9-7 9 7M5 10v10h14V10" />),
  Journal: svg(<path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h4" />),
  Reports: svg(<path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />),
  Accounts: svg(<path d="M3 5h18M3 12h18M3 19h18M7 5v14" />),
  Import: svg(<path d="M12 3v12M7 10l5 5 5-5M4 21h16" />),
  Plus: svg(<path d="M12 5v14M5 12h14" />),
  Search: svg(<path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5" />),
  More: svg(<path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />),
  Chevron: svg(<path d="M6 9l6 6 6-6" />),
  Team: svg(<path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 12 0v1M16 3.5a4 4 0 0 1 0 7M18 14a6 6 0 0 1 4 6v1" />),
  Scissors: svg(<path d="M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.1 7.9L20 20M8.1 16.1L20 4" />),
  Box: svg(<path d="M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10" />),
  Calendar: svg(<path d="M4 5h16v16H4zM4 10h16M8 3v4M16 3v4" />),
  Register: svg(<path d="M3 10h18v11H3zM6 10V4h12v6M7 14h2M11 14h2M15 14h2M7 17h10" />),
  Gear: svg(<path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 4v6M9 14v6" />),
  Lock: svg(<path d="M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4" />),
  Wallet: svg(<path d="M3 7h16a2 2 0 0 1 2 2v10H3zM3 7V5h13v2M16 13h2" />),
};

/** Closes the menu a clicked item belongs to. */
export const closeMenu = (e: MouseEvent) => e.currentTarget.closest('details')?.removeAttribute('open');

/** A ⋯ dropdown on a native <details>; outside clicks are closed by App. */
export function Menu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="menu" onClick={(e) => e.stopPropagation()}>
      <summary className="icon-button" aria-label={label}>
        <Icon.More />
      </summary>
      <div className="menu-panel right" onClick={closeMenu}>
        {children}
      </div>
    </details>
  );
}

export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-header">
      <h1>{title}</h1>
      <div className="actions">{children}</div>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

/** Fire-and-forget success message, shown by <Toasts/>. */
export const toast = (message: string) => dispatchEvent(new CustomEvent('toast', { detail: message }));

export function Toasts() {
  const [items, setItems] = useState<{ id: number; message: string }[]>([]);
  useEffect(() => {
    let next = 0;
    const on = (e: Event) => {
      const id = next++;
      setItems((all) => [...all, { id, message: (e as CustomEvent<string>).detail }]);
      setTimeout(() => setItems((all) => all.filter((t) => t.id !== id)), 4000);
    };
    addEventListener('toast', on);
    return () => removeEventListener('toast', on);
  }, []);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className="toast">
          {t.message}
        </div>
      ))}
    </div>
  );
}
