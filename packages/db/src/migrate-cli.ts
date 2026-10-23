import { createDb } from './client';
import { migrateDown, migrateUp } from './migrate';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const { db, close } = createDb(url, { max: 1 });
try {
  if (process.argv.includes('--down')) await migrateDown(db);
  else await migrateUp(db);
  console.log('migrations done');
} finally {
  await close();
}
