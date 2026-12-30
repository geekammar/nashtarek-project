import { defineConfig } from 'drizzle-kit';

// Offline generation only; no database URL or live service is configured.
export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  strict: true,
  verbose: true,
});
