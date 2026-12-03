import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: '/gateway-admin/',
  plugins: [svelte()],
  server: {
    proxy: {
      '/gateway-admin/api/': process.env.GATEWAY_DEV_TARGET || 'http://127.0.0.1:8080',
    },
  },
});
