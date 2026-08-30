import type { DatabaseAPI } from '../types.js';
import { runtimeConfig } from './runtime-config.js';

// Backend selection is an application composition concern, not an adapter
// side effect. Feature repositories import this provider; SQLite worker code
// imports the SQLite adapter directly to avoid recursively spawning itself.
const database: DatabaseAPI = runtimeConfig.database.url
  ? (await import('../db-pg.js')).default
  : (await import('../db.js')).default;

export default database;
