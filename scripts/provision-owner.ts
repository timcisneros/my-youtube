// One-time server console operation. The private recovery code is generated
// on the operator's device. Only its SHA-256 digest enters this process.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import db from '../lib/database-provider.js';

try {
  const digest = readFileSync(0, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Expected the recovery code digest on stdin');
  const created = await db.createAccount({
    user_id: 'local', username: 'owner', password_hash: 'pending', recovery_hash: digest,
  });
  if (!created) throw new Error('This library or username is already assigned');
  console.log('Owner setup is ready. Set a password with the recovery code.');
} finally {
  await db.close();
}
