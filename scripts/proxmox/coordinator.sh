#!/bin/bash
# systemd only. Keep the notification socket in the main process. Python's
# standard library supports the Unix datagram protocol used by sd_notify.
set -euo pipefail
exec /usr/bin/python3 -I - <<'PY'
import http.client
import json
import os
import signal
import socket
import stat
import subprocess
import sys

data = '/var/lib/peyton/data'
address = os.environ.pop('NOTIFY_SOCKET')
timeout = int(os.environ.pop('WATCHDOG_USEC')) / 1_000_000
owner = int(os.environ.pop('WATCHDOG_PID', os.getpid()))
if owner != os.getpid() or timeout < 60 or os.environ.get('PORT') != '4311':
    sys.exit('Unexpected coordinator service configuration.')
if address.startswith('@'):
    address = '\0' + address[1:]
elif not address.startswith('/'):
    sys.exit('Unexpected notification socket.')

with open('build-info.json', 'rb') as file:
    release = json.load(file)

def healthy(pid):
    # This route reads the open store. A stale service on the same port or
    # a different workspace must never satisfy the startup or liveness check.
    conn = http.client.HTTPConnection('127.0.0.1', 4311, timeout=5)
    try:
        conn.request('GET', '/api/desktop/status')
        response = conn.getresponse()
        if response.status != 200:
            return False
        status = json.loads(response.read(4096))
        if not (isinstance(status, dict) and status.get('app') == 'peyton'
                and status.get('pid') == pid and status.get('dataDirectory') == data
                and status.get('buildInfo') == release):
            return False
        fd = os.open(data + '/.server.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as file:
            info = os.fstat(fd)
            if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                    and info.st_nlink == 1 and 0 < info.st_size < 512):
                return False
            lock = json.loads(file.read(512))
            return isinstance(lock, dict) and lock.get('pid') == pid
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()

stopping = False

def stop(*_):
    global stopping
    stopping = True

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
    channel.settimeout(2)
    channel.connect(address)
    # The coordinator keeps the existing single-writer lock. Only systemd
    # starts a replacement, after terminating the old service group.
    child = subprocess.Popen(['/usr/local/bin/node', 'server.mjs', '--guest'], stdin=subprocess.DEVNULL)
    ready = False
    missed = False
    while child.poll() is None and not stopping:
        ok = healthy(child.pid)
        if stopping or child.poll() is not None:
            break
        if ok:
            if not ready or missed:
                print('Peyton coordinator verified.' if not ready else 'Peyton coordinator recovered.', flush=True)
            channel.send(b'WATCHDOG=1' if ready else b'READY=1\nWATCHDOG=1')
            ready, missed = True, False
        elif ready and not missed:
            print('Peyton coordinator check missed. Withholding watchdog updates.', flush=True)
            missed = True
        try:
            child.wait(timeout=min(30, timeout / 4) if ready else 1)
        except subprocess.TimeoutExpired:
            pass
    if stopping and child.poll() is None:
        child.terminate()
    sys.exit(0 if child.wait() == 0 else 1)
PY
