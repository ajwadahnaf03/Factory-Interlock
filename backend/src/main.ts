import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JunctionService } from './app/junctionService.ts';
import { SimulatedController } from './controller/simulatedController.ts';
import { Store } from './persistence/store.ts';
import { createHttpServer } from './transport/http.ts';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = resolve(process.env.DB_PATH ?? resolve(here, '../data/interlock.db'));
const STATIC_DIR = resolve(process.env.STATIC_DIR ?? resolve(here, '../../frontend/dist'));

mkdirSync(dirname(DB_PATH), { recursive: true });
const store = new Store(DB_PATH);
const controller = new SimulatedController({
  mode: 'AUTO_ACK',
  ackDelayMs: Number(process.env.SIM_ACK_DELAY_MS ?? 250),
});
const service = new JunctionService(store, controller);
controller.onResponse((junctionId, response) => {
  service.controllerResponse(junctionId, response).catch((err) => console.error('[controller response]', err));
});

await service.boot(); // crash recovery for every persisted junction
if (!service.has('junction-a') && process.env.SEED !== 'false') {
  await service.createJunction({ id: 'junction-a', name: 'Junction A' });
}
service.startTicker();

const server = createHttpServer({ service, controller, staticDir: existsSync(STATIC_DIR) ? STATIC_DIR : undefined });
server.listen(PORT, () => {
  console.log(`Interlock API on http://localhost:${PORT}  (db: ${DB_PATH})`);
});

const shutdown = () => {
  console.log('shutting down');
  service.shutdown();
  controller.stop();
  server.close();
  store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
