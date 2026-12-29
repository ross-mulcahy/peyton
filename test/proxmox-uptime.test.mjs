import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const supervisor = new URL('../scripts/proxmox/coordinator.sh', import.meta.url);

test('the installed guest and its upgrades use one supervised coordinator with bounded startup, shutdown and backoff', () => {
  const script = readFileSync(new URL('../scripts/proxmox/install.sh', import.meta.url), 'utf8');
  for (const setting of [
    'Type=notify',
    'NotifyAccess=main',
    'WatchdogSec=3min',
    'WatchdogSignal=SIGTERM',
    'KillMode=control-group',
    'TimeoutStartSec=3min',
    'TimeoutStopSec=45',
    'TimeoutAbortSec=45s',
    'Restart=always',
    'RestartSteps=4',
    'RestartMaxDelaySec=5min'
  ])
    assert.ok(script.split('\n').includes(setting), setting);
  assert.match(script, /ExecStart=\/bin\/bash scripts\/proxmox\/coordinator.sh/);
  assert.equal(script.split('ExecStart=').length, 2);
  assert.ok(script.indexOf('Type=notify') > script.indexOf('mv -Tf'));
  assert.ok(script.includes('systemctl enable --now peyton'));
  execFileSync('/bin/bash', ['-n'], { input: script });
  execFileSync('/bin/bash', ['-n'], { input: readFileSync(supervisor) });
});

test('the guest reports readiness only for its child, pauses on a stalled or misidentified service and resumes on recovery', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'p-watch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A real subprocess and notification socket. Substitute the fixture runtime
  // and paths, use an ephemeral port, and accelerate the production clock.
  const source = readFileSync(supervisor, 'utf8')
    .replace("'/usr/local/bin/node'", JSON.stringify(process.execPath))
    .replace("'/var/lib/peyton/data'", 'os.getcwd()')
    .replace(
      "    conn = http.client.HTTPConnection('127.0.0.1', 4311, timeout=5)",
      `    if not os.path.exists('port'):
        return False
    conn = http.client.HTTPConnection('127.0.0.1', int(open('port').read()), timeout=1)`
    )
    .replace('min(30, timeout / 4) if ready else 1', '0.05');
  assert.ok(!source.includes('/var/lib/peyton') && !source.includes('4311, timeout'));
  writeFileSync(join(root, 'supervise.sh'), source);
  writeFileSync(
    join(root, 'build-info.json'),
    JSON.stringify({ build: 12, version: '0.3.0', sourceSha256: 'a'.repeat(64) })
  );
  writeFileSync(
    join(root, 'server.mjs'),
    `
    import {createServer} from 'node:http';
    import {writeFileSync,readFileSync,renameSync} from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(process.argv[2], '--guest');
    for (const key of ['NOTIFY_SOCKET','WATCHDOG_PID','WATCHDOG_USEC']) assert.equal(process.env[key],undefined);
    let count=0;
    const lock=pid=>writeFileSync('.server.lock',JSON.stringify({pid}));
    const server=createServer((req,res)=>{
      assert.equal(req.url,'/api/desktop/status');
      ++count;
      const status = {app:'peyton',dataDirectory:process.cwd(),pid:process.pid,
        buildInfo:JSON.parse(readFileSync('build-info.json')),active:true,maintenance:false};
      lock(count===4 ? -1 : process.pid);
      if (count===1) status.pid++;
      if (count===2) status.dataDirectory+='-different';
      if (count===3) status.buildInfo.sourceSha256='b'.repeat(64);
      if (count===7) return;
      if (count===8) res.statusCode=503;
      if (count===10) {console.log('child finished');process.exit(0);}
      res.end(JSON.stringify(status));
    });
    setTimeout(()=>process.exit(1),15_000).unref();
    server.listen(0,'127.0.0.1',()=>{
      writeFileSync('port.tmp',String(server.address().port));
      renameSync('port.tmp','port');
    });
  `
  );
  const result = execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-c',
      String.raw`
import os,socket,subprocess
with socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM) as receiver:
    receiver.bind('notify')
    env=dict(PATH='/usr/bin:/bin',PORT='4311',NOTIFY_SOCKET=os.path.abspath('notify'),WATCHDOG_USEC='180000000')
    child=subprocess.run(['/bin/bash','supervise.sh'],env=env,timeout=20,check=True)
    receiver.setblocking(False)
    while True:
        try:
            print(receiver.recv(1024).decode())
        except BlockingIOError:
            break
`
    ],
    { cwd: root, timeout: 25000, encoding: 'utf8' }
  );
  assert.equal(result.match(/child finished/g)?.length, 1);
  assert.equal(result.match(/READY=1/g)?.length, 1);
  assert.equal(result.match(/WATCHDOG=1/g)?.length, 3);
  assert.match(result, /check missed/);
  assert.match(result, /coordinator recovered/);
});
