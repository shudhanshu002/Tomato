import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/platform/migrate.ts';

const config = loadConfig();
const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
if (Boolean(email) !== Boolean(password))
  throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD or neither');
if (password && (password.length < 8 || password.length > 200))
  throw new Error('ADMIN_PASSWORD must contain 8 to 200 characters');
const { app, ctx, identity } = await createApp(config);

const applied = await migrate(ctx.db);
console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date');

if (email && password) {
  const { rows } = await ctx.db.query('SELECT role FROM users WHERE lower(email) = lower($1)', [email]);
  if (rows.length && rows[0].role !== 'admin') throw new Error('ADMIN_EMAIL belongs to a non-admin account');
  if (!rows.length) {
    await identity.createAccount({ role: 'admin', name: 'Admin', email, password });
    console.log(`Created admin ${email}`);
  }
}
await app.close();
