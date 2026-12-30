import { privateSaveHealth } from '../private-roadmap.mjs';
import { projectAllowanceSummary } from '../project-allowance.mjs';
import { goalMissions } from '../goal-roadmap.mjs';
import { goalProvider } from '../goal-delivery.mjs';
import { goalRepairAdvice } from '../goal-healing.mjs';
import { ticketExamples } from './example-contract.mjs';
import { repairOffer } from '../verification-repair.mjs';
import { testingPolicy } from '../testing-permission.mjs';
import { inboxPolicy } from '../inbox-policy.mjs';
import { authenticatedView } from '../authenticated-pair.mjs';
import { comparisonView } from '../build-comparison.mjs';
import { heldVerification } from '../verification-routing.mjs';
import { copyRoute } from '../working-reconciliation.mjs';
import { currentGroup } from '../integration-group.mjs';
import { decisionGroups, currentPreferences } from '../decision-groups.mjs';
import { reviewSettings } from '../code-review.mjs';
import { randomBytes, createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { unsafeProjectFolder } from '../folder-access.mjs';
import { firstPassByRun, learningLedger } from '../learning-ledger.mjs';
import { createLearningProposals } from '../learning-proposals.mjs';
import { createOutcomeTracking } from '../outcome-tracking.mjs';
import { usageReport } from '../ai-usage.mjs';
import { createBackups } from '../backups.mjs';
import { createBilling } from '../billing.mjs';
import { createConnections } from '../connections.mjs';
import { createContext7 } from '../context7.mjs';
import { createICloud } from '../icloud.mjs';
import { createLiveBenchmark } from '../live-benchmark.mjs';
import { blockers, assignment } from '../planning.mjs';
import { buildProjectKnowledge } from '../project-knowledge.mjs';
import { phaseRecommendation, acceptedEvidenceIndex, routingPolicyVersion } from '../recommendations.mjs';
import { id, now, fail, text, phases } from '../store.mjs';
import { selectedScreenshots } from '../ticket-images.mjs';
import { createTrash } from '../trash.mjs';
import { validateResult, buildPrompt } from '../workers.mjs';
import { createProviders, capabilities, meteredProviders } from '../providers.mjs';
import { createPriceSource, priceSources } from '../model-prices.mjs';
import { connectorAccess } from '../app-connector.mjs';

// Shared application services. Fields that change after startup (queue, cloud,
// context7, server and the busy flags) live on `app` so every module sees the
// current value.
export function createServices({
  root,
  dataDir,
  workers,
  checkCodex,
  getModels,
  connectionOptions,
  cloudOptions,
  verificationOptions,
  benchmarkOptions,
  context7Options,
  priceOptions = {},
  buildInfo,
  store,
  diagnostics,
  requestContext
}) {
  const app = {
    root,
    dataDir,
    workers,
    providers: createProviders(workers, { codex: checkCodex }),
    checkCodex,
    getModels,
    verificationOptions,
    buildInfo,
    store,
    diagnostics,
    requestContext,
    context7: undefined,
    queue: undefined,
    cloud: undefined,
    server: undefined,
    maintenance: false,
    startingRun: null,
    writesInFlight: 0,
    reviewPumping: false,
    closing: false
  };
  const csrf = randomBytes(32).toString('hex');
  app.learningProposals = createLearningProposals(store);
  const active = new Map();
  const settings = createConnections(dataDir, connectionOptions);
  // Published model prices. Tests run offline unless they pass their own fetchImpl.
  const priceFetch = /** @type {{ fetchImpl?: typeof fetch | null }} */ (priceOptions).fetchImpl;
  const prices = createPriceSource({
    fetchImpl: priceFetch !== undefined ? priceFetch : process.env.NODE_TEST_CONTEXT ? null : fetch
  });
  settings
    .then(connection => {
      app.context7 = createContext7(store, { ...context7Options, config: connection.context7Config });
    })
    .catch(() => {});
  settings.catch(() => {}); // Requests surface an initialization error without leaking credentials.
  const billing = createBilling(store);
  // Keep a metered model's price current from its provider's published source. A price confirmed or fetched in
  // the last day is reused; a failed fetch leaves the saved price (and its 30-day expiry) as it was.
  const refreshRate = async (provider, model, { force = false } = {}) => {
    if (!meteredProviders.includes(provider) || !model) return { status: 'not_metered' };
    if (!Object.hasOwn(priceSources, provider)) return { status: 'manual' };
    const saved = billing.rates().find(rate => rate.model === model);
    const at = Date.parse(saved?.fetchedAt ?? saved?.confirmedAt);
    if (!force && saved && !saved.pendingIncrease && Number.isFinite(at) && Date.now() - at < 86400000)
      return { status: 'fresh' };
    const found = await prices.lookup(provider, model);
    if (!found.rate) return { status: 'unavailable', reason: found.reason };
    return billing.applyFetchedRate(model, found.rate, { source: found.source, url: found.url });
  };
  // Every metered model Peyton knows about: connection defaults and saved prices.
  const refreshAllRates = async () => {
    const settled = await settings;
    const wanted = new Map();
    for (const provider of meteredProviders) {
      const model = settled.privateConfig(provider).model;
      if (model && Object.hasOwn(priceSources, provider)) wanted.set(model, provider);
    }
    // A manually priced direct model must never be treated as a DeepSeek ID
    // just because it has no slash, even after the connection is changed.
    for (const rate of billing.rates()) {
      if (wanted.has(rate.model)) continue;
      const source = Object.hasOwn(priceSources, rate.source)
        ? rate.source
        : rate.model.includes('/')
          ? 'openrouter'
          : rate.model.toLowerCase().startsWith('deepseek-')
            ? 'deepseek'
            : null;
      if (source) wanted.set(rate.model, source);
    }
    const results = [];
    for (const [model, provider] of wanted)
      results.push({ model, provider, ...(await refreshRate(provider, model, { force: true })) });
    return results;
  };
  const notifyUpdate = input => {
    // Managed build milestones stay on Home. Only the overall outcome needs attention.
    if (input.ticketId && (input.key.startsWith('queue:') || input.key.startsWith('run:'))) {
      const ticket = store.get('tickets', input.ticketId, { includeDeleted: true });
      if (ticket.goalRunId) return;
      if (ticket.objectiveId) {
        const decision =
          ticket.questions.some(q => !q.answer) ||
          ticket.decisionReviews?.at(-1)?.status === 'ready' ||
          ticket.liveConfirmation?.status === 'awaiting_confirmation' ||
          store.where('queue', 'ticketId', ticket.id).some(job => job.status === 'awaiting_approval');
        if (!decision) return;
      }
    }
    if (store.where('notifications', 'key', input.key).length) return;
    store.put('notifications', {
      id: id(),
      ...input,
      title: String(input.title).slice(0, 200),
      message: String(input.message).slice(0, 1000),
      readAt: null,
      createdAt: now()
    });
  };
  const outcomeTracking = createOutcomeTracking({ store, buildInfo, notify: notifyUpdate });
  const backups = createBackups(store, dataDir, {
    onSaved: async meta =>
      app.cloud?.status().backupsEnabled ? app.cloud.copyBackup(meta, await backups.read(meta.id)) : undefined
  });
  const maintain = async (operation, { resetConnector = true } = {}) => {
    if (app.maintenance || active.size || app.startingRun || app.writesInFlight > 1)
      throw fail('Finish or cancel active work before backing up or restoring the workspace.', 409);
    app.maintenance = true;
    try {
      if (resetConnector) app.appChecks?.manager.reset();
      return await operation();
    } finally {
      app.maintenance = false;
      app.queue?.kick();
      app.kickDecisionReviews?.();
    }
  };
  app.cloud = createICloud({
    store,
    dataDir,
    backups,
    ...cloudOptions,
    exclusive: maintain,
    canRun: () => !app.maintenance && !active.size && !app.startingRun && !app.writesInFlight
  });
  let connection = null,
    connectionAt = 0;
  let catalog = null;
  const models = async () => {
    if (!catalog)
      catalog = getModels()
        .then(models => {
          setTimeout(() => {
            catalog = null;
          }, 300000).unref();
          return models;
        })
        .catch(error => {
          catalog = null;
          throw error;
        });
    return catalog;
  };
  const providerPolicies = () =>
    Object.fromEntries(
      ['work', 'personal'].map(workspace => [workspace, store.get('workspace_policies', workspace).providers])
    );
  const allowedProviders = workspace => store.get('workspace_policies', workspace).providers;
  const assertProvider = (workspace, provider) => {
    if (!allowedProviders(workspace).includes(provider))
      throw Object.assign(
        fail(
          `${capabilities(provider).label} is not allowed in ${workspace === 'work' ? 'Work' : 'Personal'}. Update provider permissions in Connections or choose an allowed provider.`,
          403
        ),
        { providerUnavailable: true }
      );
  };
  const benchmarks = createLiveBenchmark({
    store,
    dataDir,
    buildInfo,
    active,
    isBusy: () =>
      active.size > 0 || app.startingRun || app.context7?.busy || app.maintenance || app.reviewPumping || app.closing,
    allowedProviders,
    rates: billing.rates,
    models,
    credentials: async () => (await settings).privateConfig(),
    codexAvailable: async () => (await checkCodex()).available,
    ...benchmarkOptions,
    onFinished: report =>
      notifyUpdate({
        key: report.id,
        workspace: report.workspace,
        kind: 'attention',
        title: 'Live benchmark ' + report.status,
        message: 'Open Spending controls to review benchmark quality, usage and costs.'
      })
  });
  const trash = createTrash({
    store,
    isBusy: () => active.size > 0 || Boolean(app.startingRun) || Boolean(app.context7?.busy) || app.maintenance
  });
  // The board polls this every few seconds. Everything in it comes from the
  // store, so reuse the last result until any row changes, and read each table
  // once per rebuild rather than once per ticket.
  let snapshotCache = null;
  const snapshot = () => {
    const version = store.version();
    if (snapshotCache?.version === version) return snapshotCache.value;
    const allRuns = store.all('runs', { includeDeleted: true }),
      allTickets = store.all('tickets', { includeDeleted: true });
    const tickets = allTickets.filter(ticket => !ticket.deletedAt),
      spending = billing.usageByTicket(allRuns),
      projects = store.all('projects');
    const localSettings = store.all('local_settings');
    const routes = new Map();
    for (const ticket of tickets) {
      const p = projects.find(p => p.id === ticket.projectId);
      if (p?.autonomy !== 'L4' || ticket.status !== 'ready') continue;
      if (ticket.condition === 'review_changes') {
        const route = heldVerification(
          ticket,
          allRuns.filter(r => !r.deletedAt)
        );
        if (route) routes.set(ticket.id, route);
      }
      const copy = localSettings.find(s => s.id === 'working-copy:' + ticket.id);
      if (
        !copy?.plan ||
        !localSettings.some(
          g =>
            g.id === copy.plan.groupId &&
            g.fingerprint === copy.plan.fingerprint &&
            g.passed &&
            currentGroup(g, p, tickets)
        )
      )
        continue;
      const decision = copyRoute(store, p, ticket, copy);
      if (decision) {
        const offer = repairOffer(app, p, ticket, copy, decision);
        routes.set(ticket.id, {
          ...decision.route,
          ...(offer?.resume
            ? {
                title: offer.resume.failedCheck
                  ? 'Local verification failed'
                  : offer.resume.reviewedFix
                    ? 'Independent review requested changes'
                    : 'Implementation budget reached',
                next: offer.resume.stalledRun
                  ? 'Start a local mission to compare the failed test in two locations. Peyton will use the saved Git copy and focus the repair on the cause it finds.'
                  : offer.resume.failedCheck
                    ? 'Start a local mission to correct the saved copy. Peyton will rerun the checks and both connector modes before independent review. Further edits require measurable progress.'
                    : offer.resume.reviewedFix
                      ? 'Start a local mission to correct the reviewed draft, rerun checks and get one independent review. The previous signed build stays available.'
                      : offer.resume.verifyOnly
                        ? 'Peyton can check the saved draft and use a fresh budget for one independent review. No further edits. The signed build stays in place until the new one passes.'
                        : offer.resume.clean
                          ? 'Peyton can try a clean copy using a local diagnosis. The previous changes were discarded. A fresh offline budget is required.'
                          : offer.resume.draft
                            ? 'Peyton can resume once from the saved partial edit with a fresh budget. The signed build is unchanged.'
                            : 'Peyton can resume once with the relevant source excerpts and a fresh budget. The signed build is unchanged.'
              }
            : {}),
          checked: decision.checked,
          repairReady: !!offer,
          signingReady: !!decision.signing,
          build: decision.prepared ? copy.preparation.bundle.build : copy.bundle?.build
        });
      }
    }
    const proposals = Object.fromEntries(
      ['work', 'personal'].map(workspace => [
        workspace,
        app.learningProposals.list(workspace, { tickets: allTickets, runs: allRuns, decisions: localSettings })
      ])
    );
    const queue = app.queue?.list() ?? [];
    const queueSettings = app.queue?.preferences() ?? { paused: false };
    const value = {
      projects,
      decisionPasses: localSettings.filter(
        s => s.id.startsWith('decision-pass:') && projects.some(p => p.id === s.projectId)
      ),
      decisionGroups: projects.flatMap(p =>
        decisionGroups(p, tickets, localSettings).map(g => ({ ...g, projectId: p.id }))
      ),
      questionDefaults: projects.flatMap(p => currentPreferences(p, tickets, localSettings)),
      tickets: tickets.map(ticket => ({
        ...ticket,
        verificationRoute: routes.get(ticket.id),
        testingPermission:
          ticket.appConnector && projects.some(p => p.id === ticket.projectId)
            ? testingPolicy(
                store,
                projects.find(p => p.id === ticket.projectId),
                ticket,
                routes.has(ticket.id) ? localSettings.find(s => s.id === 'working-copy:' + ticket.id) : null
              )
            : undefined,
        authenticatedPair: authenticatedView(
          app,
          projects.find(p => p.id === ticket.projectId),
          ticket,
          localSettings
        ),
        comparison: comparisonView(
          localSettings,
          projects.find(p => p.id === ticket.projectId),
          ticket
        ),
        appCheckAccess: connectorAccess(projects.find(project => project.id === ticket.projectId) ?? {}, ticket)
      })),
      runs: allRuns.filter(run => !run.deletedAt),
      captures: store.all('captures'),
      trash: trash.list(),
      providerPolicies: providerPolicies(),
      linuxHost: process.platform === 'linux',
      goalDeployments: Object.fromEntries(
        projects.filter(p => p.goalWeb && p.goalProject).map(p => [p.id, app.deployments?.status(p.id)])
      ),
      goalAvailable: Object.fromEntries(['work', 'personal'].map(space => [space, !!goalProvider(app, space)])),
      queue,
      queueSettings,
      quality: localSettings.filter(
        s => s.id.startsWith('quality:') && projects.some(p => p.id === s.projectId && p.path === s.folder)
      ),
      qualityChecks: localSettings.filter(
        s => s.id.startsWith('quality-check:') && projects.some(p => p.id === s.projectId)
      ),
      deliveries: localSettings.filter(s => s.id.startsWith('delivery:') && projects.some(p => p.id === s.projectId)),
      controls: localSettings.filter(s => s.id.startsWith('controls:') && projects.some(p => p.id === s.projectId)),
      recordings: localSettings
        .filter(
          s => s.id.startsWith('recording:') && tickets.some(t => t.id === s.ticketId && t.projectId === s.projectId)
        )
        .map(s => s.clip),
      groups: localSettings.filter(
        s =>
          (s.id.startsWith('working-copy:') &&
            !s.id.startsWith('working-copy:trial:') &&
            tickets.some(
              t =>
                t.id === s.plan.ticketId &&
                t.projectId === s.projectId &&
                (t.updatedAt === s.plan.updatedAt ||
                  (s.adopted && t.status === 'review' && t.verified?.evidenceKey === s.adopted.key))
            ) &&
            localSettings.some(
              g =>
                g.id === s.plan.groupId &&
                g.fingerprint === s.plan.fingerprint &&
                g.passed &&
                currentGroup(
                  g,
                  projects.find(p => p.id === s.projectId),
                  tickets
                )
            )) ||
          (s.id.startsWith('combined:') &&
            currentGroup(
              s,
              projects.find(p => p.id === s.projectId),
              tickets
            ))
      ),
      integrations: localSettings.filter(
        item =>
          item.id.startsWith('integration:') &&
          tickets.some(t => t.id === item.ticketId && t.revision === item.revision)
      ),
      routines: localSettings.filter(
        item => item.id.startsWith('routine:') && projects.some(p => p.id === item.projectId)
      ),
      inboxPolicies: projects.map(p => inboxPolicy(p, localSettings)).filter(Boolean),
      autopilot: goalMissions(
        localSettings.filter(item => String(item.id).startsWith('autopilot:')),
        tickets,
        queue,
        queueSettings.paused
      ),
      notifications: store.all('notifications'),
      billingRates: billing.rates(),
      reviewSettings: reviewSettings(store, 'personal'),
      reviewSettingsByWorkspace: Object.fromEntries(['work', 'personal'].map(w => [w, reviewSettings(store, w)])),
      projectSites: localSettings
        .filter(
          s =>
            s.id.startsWith('project-site:') &&
            projects.some(p => p.id === s.projectId && p.workspace === s.workspace && p.path === s.path)
        )
        .map(site => ({ ...site, saveHealth: privateSaveHealth(store, site) })),
      objectives: localSettings.filter(
        s =>
          s.id.startsWith('project-objective:') &&
          s.status !== 'cancelled' &&
          projects.some(p => p.id === s.projectId && p.workspace === s.workspace)
      ),
      projectAllowances: projectAllowanceSummary(localSettings, allRuns, projects),
      benchmarks: Object.fromEntries(['work', 'personal'].map(space => [space, benchmarks.list(space)])),
      aiUsage: Object.fromEntries(
        ['work', 'personal'].map(workspace => [
          workspace,
          usageReport({ runs: allRuns, tickets: allTickets, workspace })
        ])
      ),
      learning: Object.fromEntries(
        ['work', 'personal'].map(workspace => [
          workspace,
          {
            ...learningLedger({ runs: allRuns, tickets: allTickets, workspace }),
            releaseComparison: outcomeTracking.read(workspace),
            proposals: proposals[workspace].filter(p => p.status === 'proposed').slice(0, 3),
            guards: proposals[workspace].filter(p => p.status !== 'proposed').slice(-100)
          }
        ])
      ),
      spending: Object.fromEntries(tickets.map(ticket => [ticket.id, spending(ticket.id)]))
    };
    // Building it may itself write (for example a first-time default); key on the version after.
    snapshotCache = { version: store.version(), value };
    return value;
  };
  const hasActive = () => active.size > 0 || Boolean(app.startingRun) || Boolean(app.context7?.busy);
  const findRun = ticketId => store.where('runs', 'ticketId', ticketId).find(r => r.status === 'running');
  const projectPath = async input => {
    const value = text(input ?? '', 'Project folder', 2000);
    if (!value) return '';
    if (!value.startsWith('/')) throw fail('Use an absolute project folder path.');
    let path;
    try {
      path = await realpath(value);
      if (!(await stat(path)).isDirectory()) throw new Error();
    } catch {
      throw fail('Project folder does not exist or is not a directory.');
    }
    const canonical = async folder => {
      try {
        return await realpath(folder);
      } catch {
        return '';
      }
    };
    const problem = unsafeProjectFolder(path, {
      home: await canonical(homedir()),
      protectedFolders: [await canonical(root), await canonical(dataDir)]
    });
    if (problem) throw fail(problem);
    return path;
  };
  const connections = async () => {
    if (!connection || Date.now() - connectionAt > 15000) {
      connection = await checkCodex();
      connectionAt = Date.now();
    }
    await settings;
    return {
      codex: connection,
      deepseek: (await settings).publicStatus('deepseek'),
      openrouter: (await settings).publicStatus('openrouter'),
      anthropic: (await settings).publicStatus('anthropic'),
      context7: app.context7.status()
    };
  };
  const recommend = async (ticket, project) => {
    const providers = [...allowedProviders(ticket.workspace)];
    const status = await connections();
    let catalog = [],
      catalogError = false;
    if (providers.includes('codex') && status.codex.available) {
      try {
        catalog = await models();
      } catch {
        catalogError = true;
      }
    }
    const allTickets = store.all('tickets').filter(t => t.workspace === ticket.workspace);
    const space = new Set(allTickets.map(t => t.id));
    const history = store.all('runs').filter(r => space.has(r.ticketId));
    const firstPass = firstPassByRun(history);
    const accepted = acceptedEvidenceIndex(allTickets, history, ticket.workspace);
    const runs = history.map(r => ({ ...r, accepted: accepted(r), firstPass: firstPass.get(r.id) }));
    return ticket.phases.map(phase =>
      phaseRecommendation({
        ticket,
        project,
        phase,
        providers: providers.filter(p => allowedProviders(ticket.workspace).includes(p)),
        connections: status,
        models: catalog,
        catalogError,
        runs
      })
    );
  };
  const draftRecommendations = async (run, values) => {
    if (run.type !== 'scope' || run.status !== 'succeeded' || run.imported)
      throw fail('Only unimported, successful project plans can be reviewed.', 409);
    const proposal = validateResult({ summary: run.result.summary, tickets: values }, 'scope');
    const drafts = proposal.tickets.map(t => ({
      title: t.title.trim(),
      requirements: t.requirements.trim(),
      acceptance: t.acceptance.trim(),
      ...(t.riskFirst ? { riskFirst: t.riskFirst.trim() } : {}),
      phases: t.phases.map(name => name.trim())
    }));
    const project = store.get('projects', run.projectId);
    const status = await connections();
    let catalog = [],
      catalogError = false;
    if (allowedProviders(project.workspace).includes('codex') && status.codex.available) {
      try {
        catalog = await models();
      } catch {
        catalogError = true;
      }
    }
    const providers = [...allowedProviders(project.workspace)];
    if (JSON.stringify(project) !== JSON.stringify(store.get('projects', project.id)))
      throw fail('Project changed. Refresh draft recommendations.', 409);
    const environment = {
      providers,
      codex: Boolean(status.codex.available),
      deepseek: { available: Boolean(status.deepseek.available), model: status.deepseek.model },
      openrouter: { available: Boolean(status.openrouter.available), model: status.openrouter.model },
      anthropic: { available: Boolean(status.anthropic.available), model: status.anthropic.model },
      models: catalog.map(m => ({ model: m.model, isDefault: m.isDefault, efforts: m.efforts }))
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ project, drafts, environment, routingPolicyVersion }))
      .digest('hex');
    const tickets = drafts.map((draft, index) => {
      const ticket = {
        ...draft,
        id: `draft-${index}`,
        workspace: project.workspace,
        provider: providers.includes(run.provider) ? run.provider : null,
        questions: [],
        revision: 1
      };
      return {
        index,
        recommendations: draft.phases.map((name, phaseIndex) => ({
          phaseIndex,
          name,
          ...phaseRecommendation({
            ticket,
            project,
            phase: { id: `draft-${index}-${phaseIndex}`, name, status: 'pending' },
            providers,
            connections: status,
            models: catalog,
            catalogError
          })
        }))
      };
    });
    return {
      fingerprint,
      tickets,
      providers: providers.filter(p => status[p]?.available),
      models: environment.models,
      deepseekModel: status.deepseek.model,
      openrouterModel: status.openrouter.model,
      anthropicModel: status.anthropic.model,
      project,
      drafts
    };
  };
  const assertStablePrerequisite = ticket => {
    if (
      store.all('tickets').some(
        other =>
          findRun(other.id) &&
          blockers(
            other,
            store.all('tickets').map(item => (item.id === ticket.id ? { ...item, status: 'ready' } : item))
          ).some(item => item.id === ticket.id)
      )
    )
      throw fail('Finish the dependent run before changing this prerequisite.', 409);
  };
  const normalizePhases = values =>
    phases(values).map(phase => ({ ...phase, assignment: assignment(phase.assignment) }));
  const knowledgeFor = (project, ticket, query = '') =>
    buildProjectKnowledge({ project, ticket, query, tickets: store.all('tickets'), runs: store.all('runs') });
  const promptFor = (run, project, ticket, phase) =>
    goalRepairAdvice(store, run, project, ticket, phase) +
    buildPrompt({
      type: run.type,
      delegatedPlan: Boolean(run.automaticPlan),
      deploymentGoal: Boolean(run.automaticPlan?.journey),
      productPlan: !!run.automaticPlan?.productPlan,
      modulePlan: !!run.automaticPlan?.modulePlan,
      previousProduct: run.automaticPlan?.previousProduct,
      generateJourney:
        run.automaticPlan?.journey === 'generate' &&
        !(run.automaticPlan.prior?.id && store.get('tickets', run.automaticPlan.prior.id).objectiveJourney),
      unit: run.unit,
      project,
      ticket: run.type === 'execute' ? ticketExamples(store, ticket).ticket : ticket,
      phase,
      brief: run.brief,
      allowEdits: run.allowEdits,
      projectGit: run.context?.projectGit,
      peytonChecks: run.context?.peytonChecks,
      screenshots: run.context?.ticketScreenshots ?? selectedScreenshots(ticket),
      imageMode: capabilities(run.provider).images ? 'images' : 'captions-only',
      documentation: run.context?.documentation ?? app.context7?.cached(project.workspace, project.documentation) ?? [],
      projectKnowledge: (run.context?.projectKnowledge ?? knowledgeFor(project, ticket, run.brief)).context,
      history:
        run.unit && !run.unit.repair && ticket.condition !== 'checks_failed'
          ? []
          : ticket
            ? store
                .where('runs', 'ticketId', ticket.id)
                .filter(r => ['execute', 'verification', 'review'].includes(r.type) && (r.result || r.failureKind))
                .slice(-4)
                .map(r => ({
                  id: r.id,
                  status: r.status,
                  phase: r.phaseName,
                  revision: r.revision,
                  result: r.result ?? { outcome: 'blocked', summary: r.error, deliverables: [], questions: [] },
                  ...(r.report
                    ? {
                        verification: {
                          passed: r.report.passed,
                          coverage: r.report.coverage,
                          checks: r.report.checks,
                          limitations: r.report.limitations,
                          source: r.report.source?.sha256,
                          targets: r.report.targets?.sha256
                        }
                      }
                    : {})
                }))
            : [],
      dependencies: ticket
        ? (ticket.dependencies ?? []).map(key => {
            const t = store.get('tickets', key);
            return {
              id: key,
              title: t.title,
              status: t.status,
              acceptance: t.acceptance,
              phases: t.phases.map(p => ({ name: p.name, evidence: p.evidence })),
              notes: t.notes
            };
          })
        : []
    });
  const resetCodexConnection = () => {
    connectionAt = 0;
    connection = null;
  };
  return Object.assign(app, {
    csrf,
    active,
    settings,
    billing,
    refreshRate,
    refreshAllRates,
    notifyUpdate,
    outcomeTracking,
    backups,
    maintain,
    models,
    providerPolicies,
    allowedProviders,
    assertProvider,
    benchmarks,
    trash,
    snapshot,
    hasActive,
    findRun,
    projectPath,
    connections,
    recommend,
    draftRecommendations,
    assertStablePrerequisite,
    normalizePhases,
    knowledgeFor,
    promptFor,
    resetCodexConnection
  });
}
