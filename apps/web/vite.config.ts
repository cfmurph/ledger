import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Two pages: the staff app and the customer booking page (its own small bundle).
  build: { rollupOptions: { input: { main: 'index.html', book: 'book.html' } } },
  server: { proxy: { '/api': { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/api/, '') } } },
});
