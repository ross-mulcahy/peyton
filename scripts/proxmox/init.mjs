import { guestRoot, guestWorkspace } from '../../lib/guest.mjs';
if (process.platform !== 'linux' || process.getuid() === 0) throw Error('Initialize with the Debian service account.');
process.umask(0o077);
guestWorkspace(guestRoot, true);
