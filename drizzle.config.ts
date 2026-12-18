import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';
import { buildDrizzleDbCredentials } from './src/db/config.ts';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  schemaFilter: ['public'],
  dbCredentials: buildDrizzleDbCredentials(),
  verbose: true,
});
