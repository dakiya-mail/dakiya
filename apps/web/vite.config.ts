import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const gateway = process.env.DAKIYA_GATEWAY_URL ?? 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // A failure names the items it found, not "Array(1)": the translations tests list what is missing.
  test: { chaiConfig: { truncateThreshold: 0 } },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: gateway, changeOrigin: true },
      // Links sent to people outside Dakiya: files to download, and protected messages to read.
      '^/(files|m)/': { target: gateway, changeOrigin: true },
      // The MCP server, for AI agents.
      '^/mcp$': { target: gateway, changeOrigin: true },
    },
  },
});
