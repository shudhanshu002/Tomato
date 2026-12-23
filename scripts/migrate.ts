import { createApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { loadConfig } from '../src/config.ts';

const service = await createApp(loadConfig());
try {
  await bootstrap(service);
} finally {
  await service.app.close();
}
