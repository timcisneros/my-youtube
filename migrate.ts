import 'dotenv/config';

// Establish schema ownership before importing runtime configuration or an
// adapter. Production application processes are forbidden from running DDL.
process.env.DATABASE_PROCESS_ROLE = 'migrator';
await import('./lib/database-migration-runner.js');
