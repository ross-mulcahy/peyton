import { basename } from 'node:path';
import { executable, program, scanSource } from './source-repository.mjs';
import { fail } from './store.mjs';

export const repositoryName = project =>
  'peyton-' +
  (basename(project.path)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 68) || project.id.slice(0, 8));
const loginPattern = /^[a-z0-9][a-z0-9-]{0,38}$/i;
export function validateDestination(remote, owner, name, previous) {
  if (
    !loginPattern.test(owner) ||
    !/^peyton-[a-z0-9-]+$/.test(name) ||
    !Number.isSafeInteger(remote?.id) ||
    remote.private !== true ||
    remote.visibility !== 'private' ||
    remote.fork ||
    remote.archived ||
    remote.owner?.login !== owner ||
    remote.full_name !== owner + '/' + name ||
    (previous && (previous.id !== remote.id || previous.fullName !== remote.full_name))
  )
    throw fail('Repository identity or privacy changed. No source was sent.', 409);
  return { id: remote.id, fullName: remote.full_name };
}

async function client(root) {
  const gh = await executable(['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']);
  if (!gh) throw fail('Install the GitHub CLI and sign in to enable private sync.', 409);
  const api = async (...args) => JSON.parse(await program(gh, ['api', '--hostname', 'github.com', ...args], root));
  let account;
  try {
    account = await api('user');
  } catch {
    throw fail('GitHub unavailable. Check your connection and GitHub CLI sign-in.', 409);
  }
  if (!loginPattern.test(account.login)) throw fail('Check the signed-in GitHub account.', 409);
  return { account, api, gh };
}

export async function connectPrivate(repo, project, expected) {
  const { account, api } = await client(repo.root);
  const name = repositoryName(project);
  if (account.login !== expected)
    throw fail('Enter the current GitHub CLI username to confirm the repository owner.', 409);
  // A 422 is never permission to use a pre-existing remote with the same name.
  let remote;
  try {
    remote = await api(
      'user/repos',
      '--method',
      'POST',
      '-f',
      'name=' + name,
      '-F',
      'private=true',
      '-F',
      'auto_init=false'
    );
  } catch {
    throw fail(
      'Could not create the private repository. Check permissions and name availability. Existing repositories are never adopted.',
      409
    );
  }
  return validateDestination(remote, account.login, name, null);
}

export async function pushPrivate(repo, binding, heads) {
  if (
    !Object.entries(heads).every(
      ([branch, sha]) =>
        /^(?:main|development|workspace|peyton\/PT-[a-z0-9-]+)$/i.test(branch) && /^[0-9a-f]{40}$/.test(String(sha))
    )
  )
    throw fail('Unexpected local refs. No source was sent.', 409);
  const [owner, name] = binding.fullName.split('/');
  const { account, api, gh } = await client(repo.root);
  if (!loginPattern.test(owner) || owner !== account.login || !/^peyton-[a-z0-9-]+$/.test(name))
    throw fail('GitHub owner changed. Sync stopped.', 409);
  await scanSource(repo.root, repo.root, true);
  const remote = await api('repos/' + owner + '/' + name);
  validateDestination(remote, owner, name, binding);
  const url = 'https://github.com/' + binding.fullName + '.git';
  // Push only the exact scanned refs, atomically. No tag following, pull,
  // force, upstream writes, or stored credentials. A diverged ref stops sync.
  await repo.git(
    '-c',
    'credential.helper=',
    '-c',
    'credential.https://github.com.helper=!' + gh + ' auth git-credential',
    '-c',
    'http.followRedirects=false',
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    'push',
    '--atomic',
    '--no-follow-tags',
    '--no-verify',
    url,
    ...Object.entries(heads).map(([ref, sha]) => sha + ':refs/heads/' + ref)
  );
}
