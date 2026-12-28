// The site reports rolling seven-date counters. Compare independent windows
// within a single deployment, even after its predecessor's counters expire.
// Keep one reference and the most recent assessment per metric locally.
const day = 86400000;
const metrics = ['saveSuccess', 'workflowCompletion', 'lookupRecovery'];
const date = ms => Math.floor(ms / day);
const age = (now, at) => date(now) - date(Date.parse(at));

function sample(metric, saves, journey) {
  const bucket = metric === 'saveSuccess' ? saves?.current : journey?.current;
  if (!bucket || bucket.days < 2) return;
  if (metric === 'lookupRecovery') {
    const f = bucket.funnel;
    if (f?.lookups >= 20) return { attempts: f.lookups, successes: f.lookups - f.empty + f.recovered };
  } else if (bucket.attempts >= 20) return { attempts: bucket.attempts, successes: bucket.succeeded };
}

function delta({ attempts, successes }, { baselineAttempts, baselineSuccess }) {
  return (100 * (successes * baselineAttempts - baselineSuccess * attempts)) / (attempts * baselineAttempts);
}

function matches(watch, site) {
  return (
    !!watch &&
    site?.status === 'healthy' &&
    watch.delivery === site.hash &&
    watch.projectId === site.id &&
    watch.runId === site.runId
  );
}

// Only call with productSignal and journeySignal from the bound live site.
// A missed window breaks the streak. A long-running release starts a new
// reference after 90 dates so an obsolete baseline cannot drive work forever.
export function observeUsage(previous, site, saves, journey, at) {
  const now = Date.parse(at);
  if (!Number.isFinite(now) || !site?.hash || site.status !== 'healthy') return previous;
  const prior = matches(previous, site) ? previous.samples : [];
  const samples = [];
  for (const metric of metrics) {
    const old = prior.find(s => s.metric === metric);
    const gap = old && age(now, old.at);
    const active = old && age(now, old.baselineAt) < 90;
    const current = sample(metric, saves, journey);
    if (!current || (active && gap < 7)) {
      if (active) samples.push(old);
      continue;
    }
    const { attempts, successes } = current;
    if (!active) {
      samples.push({
        metric,
        status: 'baseline',
        at,
        attempts,
        changePp: null,
        baselineAt: at,
        baselineAttempts: attempts,
        baselineSuccess: successes
      });
      continue;
    }
    const change = delta(current, old);
    const consecutive = gap === 7 && (old.status === 'watching' || old.status === 'declined');
    const status = change <= -10 ? (consecutive ? 'declined' : 'watching') : consecutive ? 'recovered' : 'stable';
    samples.push({
      ...old,
      at,
      attempts,
      status,
      changePp: Math.round(change),
      reserved: status === 'declined' && old.reserved === true
    });
  }
  return { delivery: site.hash, projectId: site.id, runId: site.runId, samples };
}

function fresh(watch, now) {
  return watch.samples.filter(s => Date.parse(s.at) <= now && age(now, s.at) < 7 && age(now, s.baselineAt) < 90);
}

export function usageView(watch, delivery, now) {
  if (!watch || watch.delivery !== delivery) return [];
  return fresh(watch, now).map(({ metric, status, at, baselineAt, attempts, baselineAttempts, changePp }) => ({
    metric,
    status,
    at,
    baselineAt,
    attempts,
    baselineAttempts,
    changePp
  }));
}

// Recheck the live decline before it can override a competing workflow.
// The normal target, allowance and cooldown gates must still pass.
export function sustainedDeclines(watch, site, saves, journey, now) {
  if (!matches(watch, site)) return [];
  return fresh(watch, now)
    .filter(s => {
      if (s.status !== 'declined') return false;
      const current = sample(s.metric, saves, journey);
      return current && delta(current, s) <= -10;
    })
    .sort((a, b) => a.changePp - b.changePp);
}
