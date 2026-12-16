import { reviewBuild } from '../../integration-readiness.mjs';
import { recordingBytes, registerClip, captureClip } from '../../desktop-recordings.mjs';
import { loadDraft } from '../../conflict-draft.mjs';
import { groupPreview } from '../../integration-group.mjs';
import { readArtifact } from '../../artifacts.mjs';
import { fail, now } from '../../store.mjs';
import { saveScreenshot, readScreenshot } from '../../ticket-images.mjs';
import { NEXT } from './next.mjs';

export const inlineImageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Ticket screenshots, run artifacts and run text output.
// Returns NEXT when no route in this group matches.
export function createFilesRoutes(app) {
  const { store, dataDir } = app;
  return async function filesRoutes(method, path, body) {
    const preview = path.match(
      /^\/api\/projects\/([a-f0-9-]+)\/review-builds\/([a-f0-9-]{36})\/(replay|capture\.mp4|[\w-]{1,80}\.png)$/
    );
    if (preview) {
      const read = () => reviewBuild(app, preview[1], preview[2], preview[3]);
      if (method === 'GET' && preview[3] !== 'replay') return read();
      if (method === 'POST' && preview[3] === 'replay') {
        if (
          body.offline !== true ||
          app.hasActive() ||
          app.queue.preferences().paused ||
          store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running')
        )
          throw fail('Confirm offline replay when dispatch is idle.', 409);
        return app.maintain(read, { resetConnector: false });
      }
      throw fail('Invalid preview request.', 400);
    }
    const recording = path.match(/^\/api\/tickets\/([a-f0-9-]+)\/recordings(?:\/([a-f0-9-]{36}))?$/);
    if (recording) {
      const t = store.get('tickets', recording[1]);
      if (method === 'POST' && !recording[2]) {
        if (app.hasActive() || app.queue.preferences().paused || app.queue.current(t.id)?.status !== 'paused')
          throw fail('Recording requires idle dispatch and a paused ticket.', 409);
        return app.maintain(
          async () => {
            const p = store.get('projects', t.projectId);
            if (body.action === 'attach') return registerClip(app, t.id, body);
            if (body.action !== 'record' || body.offline !== true)
              throw fail('Confirm this build supports offline demo use.');
            const clip = await captureClip(
              dataDir,
              p,
              t,
              body.bundle,
              body.build,
              body.seconds,
              body.automated === true
            );
            return registerClip(app, t.id, clip, clip.steps);
          },
          { resetConnector: false }
        );
      }
      if (method === 'GET' && recording[2]) {
        const { clip } = store.get('local_settings', 'recording:' + recording[2]);
        if (clip.ticketId !== t.id || clip.projectId !== t.projectId) throw fail('Recording unavailable.', 404);
        return recordingBytes(dataDir, clip);
      }
    }
    const draft = path.match(/^\/api\/projects\/([a-f0-9-]+)\/conflict-drafts\/([a-f0-9]{64})$/);
    if (method === 'GET' && draft) {
      store.get('projects', draft[1]);
      const mission = store.get('local_settings', 'autopilot:' + draft[1]);
      if (mission.conflictRepair?.draft !== draft[2]) throw fail('Draft unavailable.', 404);
      const record = await loadDraft(dataDir, draft[2]);
      if (record.projectId !== draft[1] || record.runId !== (mission.conflictRepair.draftRunId ?? mission.runId))
        throw fail('Wrong mission.', 409);
      return record;
    }
    const combined = path.match(/^\/api\/combined\/([a-f0-9-]+)\/([a-f0-9]{64})$/);
    if (method === 'GET' && combined) return groupPreview(app, combined[1], combined[2]);
    const screenshotMatch = path.match(/^\/api\/tickets\/([^/]+)\/screenshots(?:\/([^/]+))?$/);
    if (screenshotMatch) {
      const ticket = store.get('tickets', screenshotMatch[1]),
        meta = ticket.screenshots?.find(s => s.id === screenshotMatch[2]);
      if (method === 'POST' && !screenshotMatch[2]) return saveScreenshot(store, dataDir, ticket.id, body);
      if (method === 'GET' && meta) return (await readScreenshot(dataDir, ticket.id, meta)).bytes;
      if (method === 'DELETE' && meta) {
        if (meta.removedAt) throw fail('This screenshot is already removed.', 409);
        meta.removedAt = now();
        ticket.updatedAt = new Date(
          Math.max(Date.now(), Date.parse(ticket.updatedAt || ticket.createdAt) + 1)
        ).toISOString();
        store.put('tickets', ticket);
        return ticket;
      }
      throw fail('Screenshot not found.', 404);
    }
    const artifactMatch = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)(\/download|\/image)?$/);
    if (method === 'GET' && artifactMatch) {
      const { artifact, bytes } = await readArtifact(dataDir, store.get('runs', artifactMatch[1]), artifactMatch[2]);
      // Inline images (check screenshots on the ticket) are served only for raster image types, never SVG or HTML.
      if (artifactMatch[3] === '/image' && !(artifact.media === 'image' && inlineImageTypes.includes(artifact.mime)))
        throw fail('This saved file is not an image.', 404);
      if (artifactMatch[3]) return bytes;
      return {
        artifact,
        text: artifact.media === 'text' ? bytes.subarray(0, 200000).toString('utf8') : null,
        truncated: artifact.media === 'text' && bytes.length > 200000,
        image: artifact.media === 'image' ? `data:${artifact.mime};base64,${bytes.toString('base64')}` : null
      };
    }
    const outputMatch = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/output$/i);
    if (method === 'GET' && outputMatch) {
      const run = store.get('runs', outputMatch[1]);
      if (!run.result) throw fail('This run has no structured text output.', 404);
      return Buffer.from(
        [
          `${run.phaseName} · ${run.provider}`,
          run.result.summary,
          ...(run.result.deliverables ?? []),
          ...(run.result.questions ?? []).map(question => `Question: ${question}`)
        ].join('\n\n')
      );
    }
    return NEXT;
  };
}
