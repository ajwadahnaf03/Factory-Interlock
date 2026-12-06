import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev, the console runs on :5173 and proxies /api (including the SSE stream) to the backend.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: process.env.API_URL ?? 'http://localhost:4000', changeOrigin: true },
    },
  },
});
