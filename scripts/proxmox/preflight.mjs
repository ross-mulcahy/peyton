// Exercise the real test runners under the same service mount namespace
// as the coordinator. A successful interactive shell check is insufficient.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guestSandbox } from '../../lib/guest.mjs';
import { browserSetup, goalTestProfile } from '../../lib/verification.mjs';

const root = mkdtempSync(join(tmpdir(), 'peyton-check-'));
try {
  writeFileSync(
    join(root, 'guest.test.cjs'),
    `require('node:test')('read-only project',()=>{
 const assert=require('node:assert/strict');
 assert.throws(()=>require('node:fs').writeFileSync('change','x'),{code:'EROFS'});
 assert.ok(Object.values(require('node:os').networkInterfaces()).flat().every(address=>address.internal));
});`
  );
  writeFileSync(
    join(root, 'test_guest.py'),
    "import unittest\nclass Check(unittest.TestCase):\n def test_source(self):\n  with self.assertRaises(OSError): open('change','w')\n"
  );
  for (const runtime of ['node', 'python']) {
    const argv = goalTestProfile(runtime).commands[0].argv;
    execFileSync('/usr/bin/bwrap', guestSandbox(root, argv), { timeout: 15000, stdio: 'inherit' });
  }
  const browser = await browserSetup();
  if (!browser.available) throw Error(browser.message);
  console.log('Isolated Python, Node.js and Chromium checks ready.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
