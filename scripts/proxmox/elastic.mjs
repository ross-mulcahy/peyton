import { readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { powerConfig, powerController, powerServer, proxmoxApi } from '../../lib/proxmox-workers.mjs';

const credential = key => readFileSync(join(process.env.CREDENTIALS_DIRECTORY, key), 'utf8').trim();
const config = powerConfig(JSON.parse(credential('workers')));
const api = proxmoxApi(config.origin, credential('ca'), credential('token'));
const controller = powerController(config, api, '/var/lib/peyton-elastic/leases.sqlite');
const path = '/run/peyton-elastic/worker.sock';
const server = powerServer(controller);
server.listen(path, () => {
  chmodSync(path, 0o660);
  console.log('Serving ' + config.workers.length + ' configured worker aliases.');
});
setInterval(
  () => controller.sweep().catch(() => console.warn('Idle power check failed. Verify guest identity and task status.')),
  30000
);
