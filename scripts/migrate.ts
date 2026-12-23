import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/platform/migrate.ts';

const config = loadConfig();
const { app, ctx, identity } = await createApp(config);

const applied = await migrate(ctx.db);
console.log(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date');

const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
if (email && password) {
  const { rowCount } = await ctx.db.query('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email]);
  if (!rowCount) {
    await identity.createAccount({ role: 'admin', name: 'Admin', email, password });
    console.log(`Created admin ${email}`);
  }
}
await app.close();
