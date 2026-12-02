import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Object form, NOT the string shorthand. Vite expands a string target to
    // `{ target, changeOrigin: true }`, and changeOrigin rewrites the Host
    // header to the target's — so the server saw Origin `localhost:5173`
    // against Host `localhost:3000`, and auth.js's cross-origin check refused
    // every state-changing request. Measured: GET /api/auth/me 200, POST
    // /api/projects 403, on the recipe docs/development.md tells you to run.
    // The app loaded and read fine, so the failure looked like a bug in
    // whatever you were saving. Object form leaves Host alone and the two
    // match. `/sync` was already written this way, which is why the editor
    // socket kept working and hid the problem.
    proxy: {
      '/api': { target: 'http://localhost:3000' },
      '/mcp': { target: 'http://localhost:3000' },
      '/sync': { target: 'ws://localhost:3000', ws: true },
    },
  },
});
