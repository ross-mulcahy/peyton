import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
export async function goalWorkerRequest(root) {
  const directory = join(root, '.peyton-tickets', 'Source', 'ticket');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'input.txt'), 'synthetic data');
  const events = [];
  return {
    run: {
      id: 'run',
      provider: 'codex',
      type: 'execute',
      allowEdits: true,
      effort: 'medium',
      model: '',
      tokenAllowance: 50000,
      projectId: 'project',
      ticketId: 'ticket',
      queueId: 'queue',
      missionId: 'mission',
      context: {
        project: {
          id: 'project',
          workspace: 'personal',
          goalProject: true,
          localWorkers: true,
          isolation: 'ticket',
          projectFolder: join(root, 'Source'),
          path: directory
        },
        ticket: {
          id: 'ticket',
          projectId: 'project',
          goalRunId: 'scope',
          workspace: 'personal',
          workCopy: { status: 'active', path: directory }
        }
      }
    },
    directory,
    prompt: 'synthetic guest exercise',
    artifactDir: join(root, 'artifacts'),
    signal: AbortSignal.timeout(30000),
    events,
    onEvent: event => events.push(event)
  };
}
