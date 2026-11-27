import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The preview host is supplied per-VM, so it is read from the environment at
// startup instead of being written into the repository.
const allowedHosts = (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts,
  },
  build: {
    target: 'es2022',
  },
});
