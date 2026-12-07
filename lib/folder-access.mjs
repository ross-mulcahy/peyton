import { choice, fail, now } from './store.mjs';
export const accessModes = ['inherit', 'read-only', 'read-write'];
export function folderGrant(project, path, requested) {
  if (requested === undefined && project?.path === path) return project.folderAccess;
  const mode = requested === undefined ? 'read-only' : choice(requested, ['read-only', 'read-write'], 'project folder access');
  return { mode: path ? mode : 'read-only', path, grantedAt: now() };
}
export function effectiveFileAccess({ type, provider, project, input, directory = project.path }) {
  if (input.accessMode !== undefined) choice(input.accessMode, accessModes, 'run folder access');
  if (input.allowEdits !== undefined && typeof input.allowEdits !== 'boolean') throw fail('File edit permission must be a boolean.');
  if (type !== 'execute') return { allowEdits: false, source: 'read-only-assessment' };
  const mode = input.accessMode ?? (input.allowEdits === undefined ? 'inherit' : input.allowEdits ? 'read-write' : 'read-only');
  if (provider !== 'codex') {
    if (mode === 'read-write') throw fail('Only the Codex adapter supports local file edits.');
    return { allowEdits: false, source: 'text-only-adapter' };
  }
  if (mode === 'read-only') return { allowEdits: false, source: 'run-override' };
  const inherited = mode === 'inherit';
  const granted = project.folderAccess?.mode === 'read-write' && project.folderAccess.path === project.path;
  if (inherited && !granted) return { allowEdits: false, source: 'project-default' };
  if (!project.path) throw fail('Set a project folder before allowing edits.');
  if (inherited && directory !== project.folderAccess.path) throw fail('The project folder now resolves to a different location. Review its folder access setting before running.', 409);
  return { allowEdits: true, source: inherited ? 'project-default' : 'run-override', path: directory, grantedAt: inherited ? project.folderAccess.grantedAt : now() };
}
