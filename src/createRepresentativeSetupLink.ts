// Operator-only local/DB-shell bootstrap for the separate representative
// login. Usage after migrations:
//   APP_URL=https://quick-scheduling.onrender.com \
//     npx tsx src/createRepresentativeSetupLink.ts adityarander@gmail.com
// The printed one-time link is a secret: give it only to the representative.
import { ensureReady } from './db.js';
import {
  createRepresentativeSetupToken,
  findRepresentativeByEmail,
} from './util/representative.js';

async function main(): Promise<void> {
  await ensureReady();
  const email = process.argv[2] || 'adityarander@gmail.com';
  const representative = await findRepresentativeByEmail(email);
  if (!representative || !representative.is_active) {
    throw new Error(`Active representative account not found for ${email}`);
  }
  const purpose = representative.password_hash ? 'reset' : 'setup';
  const { token, expiresAt } = await createRepresentativeSetupToken(representative.id, purpose);
  const base = (process.env.APP_URL || 'https://quick-scheduling.onrender.com').replace(/\/$/, '');
  console.log(`Representative: ${representative.email}`);
  console.log(`Purpose: ${purpose}`);
  console.log(`Expires: ${expiresAt.toISOString()}`);
  console.log(`One-time setup link: ${base}/representative-setup.html?token=${token}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
