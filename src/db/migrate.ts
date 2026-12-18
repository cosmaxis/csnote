import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { isDatabaseConfigured } from './config.ts';
import { createPool, db } from './index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationsFolder = path.resolve(__dirname, '../../drizzle');

async function runMigrations() {
  if (!isDatabaseConfigured()) {
    throw new Error(
      'Database is not configured. Set DATABASE_URL or SQL_HOST + SQL_DB_NAME before running migrations.'
    );
  }

  const pool = createPool();
  try {
    await migrate(db, { migrationsFolder });
    console.log('Drizzle migrations applied successfully.');
  } finally {
    await pool.end();
  }
}

runMigrations().catch((err) => {
  console.error('Drizzle migration failed:', err);
  process.exit(1);
});
