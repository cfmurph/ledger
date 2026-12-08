import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import { Book } from './Book';

// The page reads its shop and action from the hash once; a new hash (cancel link, book again) starts it fresh.
addEventListener('hashchange', () => location.reload());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Book />
  </StrictMode>,
);
