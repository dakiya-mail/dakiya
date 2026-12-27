import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  // Workspace packages export TypeScript source, so they are bundled in.
  noExternal: [/^@dakiya\//],
});
