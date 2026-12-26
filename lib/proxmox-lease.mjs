// The coordinator holds one local socket per reserved SSH worker. It never
// receives a Proxmox credential. A missing broker means local execution.
import { createConnection } from 'node:net';

export function leaseWorker(host, signal, path = '/run/peyton-elastic/worker.sock') {
  return new Promise(resolve => {
    signal.throwIfAborted();
    const socket = createConnection(path, () => socket.write(host + '\n'));
    const abort = () => socket.destroy();
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', abort);
    socket.setTimeout(60000, abort);
    socket.once('close', () => {
      signal.removeEventListener('abort', abort);
      resolve(null);
    });
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', data => {
      text += data;
      if (text === 'ready\n' || text === 'cold\n') {
        signal.removeEventListener('abort', abort);
        socket.setTimeout(0);
        resolve({ cold: text === 'cold\n', release: clean => (clean ? socket.end('release\n') : socket.destroy()) });
      } else if (text.length >= 6 || text.includes('\n')) socket.destroy();
    });
  });
}
