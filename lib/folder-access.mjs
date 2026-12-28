import { capabilities } from './providers.mjs';
import { choice, fail, now } from './store.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
export const accessModes = ['inherit', 'read-only', 'read-write'];
export function folderGrant(project, path, requested) {
  if (requested === undefined && project?.path === path) return project.folderAccess;
  const mode =
    requested === undefined ? 'read-only' : choice(requested, ['read-only', 'read-write'], 'project folder access');
  return { mode: path ? mode : 'read-only', path, grantedAt: now() };
}
export function effectiveFileAccess({ type, provider, project, input, directory = project.path }) {
  if (input.accessMode !== undefined) choice(input.accessMode, accessModes, 'run folder access');
  if (input.allowEdits !== undefined && typeof input.allowEdits !== 'boolean')
    throw fail('File edit permission must be a boolean.');
  if (type !== 'execute') return { allowEdits: false, source: 'read-only-assessment' };
  // Existing Claude clients may omit access entirely. Preserve their text-only default.
  const defaultMode = capabilities(provider).toolLoop ? 'read-only' : 'inherit';
  const mode =
    input.accessMode ?? (input.allowEdits === undefined ? defaultMode : input.allowEdits ? 'read-write' : 'read-only');
  if (!capabilities(provider).localFiles) {
    if (mode === 'read-write') throw fail('Choose a file-capable worker to allow local file edits.');
    return { allowEdits: false, source: 'text-only-adapter' };
  }
  if (mode === 'read-only') return { allowEdits: false, source: 'run-override' };
  const inherited = mode === 'inherit';
  const granted = project.folderAccess?.mode === 'read-write' && project.folderAccess.path === project.path;
  if (inherited && !granted) return { allowEdits: false, source: 'project-default' };
  if (!project.path) throw fail('Set a project folder before allowing edits.');
  if (inherited && directory !== project.folderAccess.path)
    throw fail(
      'The project folder now resolves to a different location. Review its folder access setting before running.',
      409
    );
  return {
    allowEdits: true,
    source: inherited ? 'project-default' : 'run-override',
    path: directory,
    grantedAt: inherited ? project.folderAccess.grantedAt : now()
  };
}

// Folders Codex may never be pointed at, because a read/write grant there would
// cover the whole Mac, the owner's home, system locations or Peyton itself.
const SYSTEM_ROOTS = [
  '/',
  '/Users',
  '/System',
  '/Library',
  '/Applications',
  '/Volumes',
  '/private',
  '/var',
  '/tmp',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/opt',
  '/cores',
  '/home',
  '/root'
];
// Never inside these home folders.
export const HOME_PRIVATE = ['Library', '.ssh', '.aws', '.gnupg', '.codex', '.config'];
// Subfolders are fine, but not the whole shared folder.
const HOME_SHARED = ['Desktop', 'Documents', 'Downloads', 'Projects', 'Developer', 'iCloud Drive (Archive)'];
export const within = (child, parent) =>
  child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');

// `path`, `home` and each protected folder must already be canonical (realpath).
export function unsafeProjectFolder(path, { home = '', protectedFolders = [] } = {}) {
  if (SYSTEM_ROOTS.includes(path)) return 'Choose a dedicated project folder, not a system or top-level folder.';
  if (home && path === home)
    return 'Choose a dedicated project folder inside your home folder, not the home folder itself.';
  if (home && HOME_PRIVATE.some(name => within(path, `${home}/${name}`)))
    return 'Project folders cannot be inside private home folders such as Library or .ssh.';
  if (home && HOME_SHARED.some(name => path === `${home}/${name}`))
    return 'Choose a dedicated project folder inside this folder, not the whole folder.';
  if (isSensitivePath(path)) return 'Project folders cannot be inside credential, key or Git metadata folders.';
  for (const folder of protectedFolders.filter(Boolean)) {
    if (within(path, folder) || within(folder, path))
      return 'Project folders cannot contain or be inside Peyton’s own source or workspace data.';
  }
  return '';
}
