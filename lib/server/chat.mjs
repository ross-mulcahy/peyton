import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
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
  const { store, billing, settings, refreshRate, checkCodex, providers, dataDir, allowedProviders } = app;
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

  // The paid reviewer within the project's daily Ask Peyton allowance, otherwise read-only Codex (no API cost).
  async function chooseProvider(project, prompt) {
    const config = reviewSettings(store),
      allowed = allowedProviders(project.workspace);
    const paid = config.provider === 'openrouter' ? 'openrouter' : 'deepseek';
    let reason = '';
    if (config.provider !== 'codex' && allowed.includes(paid)) {
      const privateConfig = (await settings).privateConfig(paid);
      if (privateConfig.enabled && privateConfig.apiKey && privateConfig.model) {
        try {
          await refreshRate(paid, privateConfig.model);
          const reservation = billing.chatReservation({
            model: privateConfig.model,
            prompt,
            projectId: project.id,
            allowanceUsd: config.chatMaxUsdPerProjectDay
          });
          if (reservation)
            return { provider: paid, model: privateConfig.model, credentials: privateConfig, reservation };
          reason = `Today’s Ask Peyton allowance for this project is used up.`;
        } catch (error) {
          reason = error.message;
        }
      } else reason = `${capabilities(paid).label} is not connected.`;
    }
    if (allowed.includes('codex') && (await checkCodex()).available)
      return { provider: 'codex', model: '', credentials: null, reservation: null };
    throw fail(
      `Ask Peyton has no provider available. ${reason} Connect DeepSeek or OpenRouter with confirmed prices, or allow Codex for this workspace.`.trim(),
      409
    );
  }

  function chatState(projectId) {
    store.get('projects', projectId);
    const config = reviewSettings(store);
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
    const { provider, model, credentials, reservation } = await chooseProvider(project, prompt);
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
