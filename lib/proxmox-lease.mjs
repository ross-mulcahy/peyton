// The coordinator holds one local socket per reserved SSH worker. It never
// receives a Proxmox credential. A missing broker means local execution.
import { createConnection } from 'node:net';

export function leaseWorker(host, signal, path = undefined) {
  return open([host], false, signal, path);
}

export function leaseAvailable(hosts, signal, path = undefined) {
  return open(hosts, true, signal, path);
}

function open(hosts, select, signal, path = '/run/peyton-elastic/worker.sock') {
  return new Promise(resolve => {
    signal.throwIfAborted();
    const request = (select ? '?' : '') + hosts.join(',') + '\n';
    const socket = createConnection(path, () => socket.write(request));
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
      if (text.length > 70) return socket.destroy();
      if (!text.includes('\n')) return;
      const host = select ? text.slice(text.indexOf(' ') + 1, -1) : hosts[0];
      const suffix = (select ? ' ' + host : '') + '\n';
      if (!signal.aborted && hosts.includes(host) && (text === 'ready' + suffix || text === 'cold' + suffix)) {
        signal.removeEventListener('abort', abort);
        socket.setTimeout(0);
        resolve({
          host,
          cold: text.startsWith('cold'),
          connected: () => !socket.destroyed && socket.writable && !socket.readableEnded,
          release: clean => (clean && !socket.destroyed ? socket.end('release\n') : socket.destroy())
        });
      } else socket.destroy();
    });
  });
}
