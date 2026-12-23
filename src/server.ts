import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const { app } = await createApp(config);

await app.listen({ host: config.HOST, port: config.PORT });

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
