import { createApp } from './app.ts';
import { bootstrap } from './bootstrap.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const service = await createApp(config);
const { app, worker } = service;
if (process.argv.includes('--migrate')) await bootstrap(service);

// A worker-only process still listens, so the host can check its health and read its metrics.
await app.listen({ host: config.HOST, port: config.PORT });
if (config.ROLE !== 'api') worker.start();

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    // Hosts kill us after about 30 s anyway. Leave a little earlier, with a log line.
    setTimeout(() => {
      app.log.error('shutdown took too long');
      process.exit(1);
    }, 20_000).unref();
    await app.close();
    process.exit(0);
  });
}
