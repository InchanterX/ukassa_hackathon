import { runMigrations } from './migrations.js';

// Standalone same-image entrypoint: node dist/platform/persistence/migrate.js
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is required');
  process.exitCode = 1;
} else {
  runMigrations({ connectionString }).catch(() => {
    console.error('Migration failed');
    process.exitCode = 1;
  });
}
