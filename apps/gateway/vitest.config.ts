import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tests read TEST_DATABASE_URL and the secret key from the repository's .env.
    env: loadEnv('test', '../../', ''),
    // Integration tests share one database, so files run one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    // A failure names the items it found, not "Array(1)": most lists here are what is wrong.
    chaiConfig: { truncateThreshold: 0 },
    // `npm run coverage`: what the tests reach, in coverage/ (kept out of git).
    coverage: { provider: 'v8', include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts', 'src/types/**', 'src/testing/**'], reporter: ['text-summary', 'html', 'json-summary'] },
  },
});
