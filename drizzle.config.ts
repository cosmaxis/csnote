import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';
import { parsePgPort, resolvePgSslConfig } from './src/db/config.ts';

const connectionString = process.env['DATABASE_URL']?.trim();
const sqlHost = process.env['SQL_HOST']?.trim();
const sqlDbName = process.env['SQL_DB_NAME']?.trim();
const user = (process.env['SQL_ADMIN_USER'] || process.env['SQL_USER'])?.trim();
const password = process.env['SQL_ADMIN_PASSWORD'] || process.env['SQL_PASSWORD'];
const port = parsePgPort(process.env['SQL_PORT']);
const ssl = resolvePgSslConfig();

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  schemaFilter: ['public'],
  dbCredentials:
    connectionString && !sqlHost
      ? { url: connectionString }
      : {
          host: sqlHost ?? '',
          ...(port !== undefined ? { port } : {}),
          user: user ?? '',
          password: password ?? '',
          database: sqlDbName ?? '',
          ssl,
        },
  verbose: true,
});
