import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { prepareReviewer } from './reviewer.mjs';
import { reviewSettings } from '../code-review.mjs';
import { capabilities } from '../providers.mjs';
import { fail, id, now, text } from '../store.mjs';
import {
  CHAT_HISTORY_LIMIT,
  QUESTION_LIMIT,
  chatPrompt,
  chatSummary,
  chatVersion,
  validateChatAnswer
} from '../ask-peyton.mjs';

// Ask Peyton: one small read-only AI call per question, answered from a summary of Peyton's own state.
// It runs beside other work (no project files, no tools) and never changes anything.
export function createChat(app) {
  const { store, billing, providers, dataDir } = app;
  const key = projectId => `chat:${projectId}`;
  const history = projectId => {
    try {
      return store.get('local_settings', key(projectId)).turns ?? [];
    } catch {
      return [];
    }
  };
  const save = (projectId, turns) =>
    store.put('local_settings', { id: key(projectId), projectId, turns: turns.slice(-CHAT_HISTORY_LIMIT) });

  function chatState(projectId) {
    const project = store.get('projects', projectId);
    const config = reviewSettings(store, project.workspace);
    return { turns: history(projectId), allowanceUsd: config.chatMaxUsdPerProjectDay };
  }

  async function ask(projectId, body = {}) {
    const project = store.get('projects', projectId);
    const question = text(body.question, 'Question', QUESTION_LIMIT, true);
    let ticketId = null;
    if (body.ticketId) {
      const ticket = store.get('tickets', String(body.ticketId));
      if (ticket.projectId !== project.id) throw fail('That ticket belongs to another project.');
      ticketId = ticket.id;
    }
    const summary = chatSummary({ project, data: app.snapshot(), ticketId });
    const prompt = chatPrompt({ summary, history: history(project.id), question });
    const confirm = await prepareReviewer(app, { project, prompt, purpose: 'chat' });
    const { provider, model, credentials, reservation } = confirm();
    const run = {
      id: id(),
      type: 'chat',
      provider,
      model,
      effort: capabilities(provider).reasoningEffort && !reservation ? 'low' : 'none',
      projectId: project.id,
      ticketId,
      phaseId: null,
      phaseName: 'Ask Peyton',
      revision: null,
      allowEdits: false,
      fileAccess: { mode: 'read-only' },
      status: 'running',
      startedAt: now(),
      endedAt: null,
      events: [],
      result: null,
      error: '',
      brief: '',
      imported: false,
      queueId: null,
      chatVersion,
      ...(reservation ? { billing: reservation } : {}),
      efficiency: {
        promptBytes: Buffer.byteLength(prompt),
        promptSha256: createHash('sha256').update(prompt).digest('hex')
      }
    };
    store.put('runs', run);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Ask Peyton took longer than 2 minutes.'), 120000);
    timer.unref();
    let reply = null,
      error = '';
    try {
      // Nothing to read but the prompt: an empty scratch folder, never the project.
      const directory = join(dataDir, 'scratch', 'chat');
      await mkdir(directory, { recursive: true });
      const raw = await providers.get(provider).run({
        run,
        prompt,
        directory,
        credentials,
        images: [],
        artifactDir: join(dataDir, 'runs', run.id),
        signal: controller.signal,
        onEvent: event => {
          if (!controller.signal.aborted) store.appendRunEvent(run.id, { ...event, at: now() });
        }
      });
      if (controller.signal.aborted) throw new Error(String(controller.signal.reason));
      reply = validateChatAnswer(raw, summary);
    } catch (caught) {
      error = String(caught.message).slice(0, 2000);
    } finally {
      clearTimeout(timer);
    }
    store.put('runs', {
      ...store.get('runs', run.id),
      status: reply ? 'succeeded' : controller.signal.aborted ? 'cancelled' : 'failed',
      error,
      endedAt: now(),
      ...(reply ? { result: { outcome: 'completed', summary: reply.answer, deliverables: [], questions: [] } } : {})
    });
    const finished = billing.finish(store.get('runs', run.id));
    store.put('runs', finished);
    if (!reply) throw fail(`Ask Peyton couldn’t answer: ${error}`, 502);
    const codes = new Map(
      store
        .where('tickets', 'projectId', project.id)
        .map(ticket => [`PT-${ticket.id.slice(0, 5).toUpperCase()}`, ticket])
    );
    const turns = [
      ...history(project.id),
      { role: 'owner', text: question, ticketId, at: run.startedAt },
      {
        role: 'peyton',
        text: reply.answer,
        links: reply.links.map(link => ({
          ...link,
          ticketId: codes.get(link.code)?.id,
          title: codes.get(link.code)?.title
        })),
        runId: run.id,
        provider,
        costUsd: finished.billing?.accountedUsd ?? 0,
        at: now()
      }
    ];
    save(project.id, turns);
    return chatState(project.id);
  }

  function clear(projectId) {
    store.get('projects', projectId);
    save(projectId, []);
    return chatState(projectId);
  }

  return { askPeyton: ask, chatState, clearChat: clear };
}
