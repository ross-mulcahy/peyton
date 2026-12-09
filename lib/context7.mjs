import { createHash } from 'node:crypto';
import { fail, text } from './store.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const spaces = ['work', 'personal'];
const integer = (value, label, maximum) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum)
    throw fail(`${label} must be a whole number between 0 and ${maximum}.`);
  return value;
};
export function documentationPlan(value = []) {
  if (!Array.isArray(value) || value.length > 2) throw fail('Use up to two Context7 library questions per project.');
  return value.map(item => ({
    library: text(item?.library, 'Library', 100, true),
    version: text(item?.version ?? '', 'Version', 40),
    query: text(item?.query, 'Documentation question', 500, true)
  }));
}
const safeURL = value => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && (u.origin + u.pathname).length <= 1000
      ? u.origin + u.pathname
      : '';
  } catch {
    return '';
  }
};
// Only evidence fields are accepted; service rules and management data are never passed to workers.
function evidence(data) {
  if (!data || typeof data !== 'object' || (!Array.isArray(data.codeSnippets) && !Array.isArray(data.infoSnippets)))
    throw new Error('Invalid documentation response');
  const snippets = [
    ...(data.codeSnippets ?? []).slice(0, 4).map(s => ({
      title: String(s.codeTitle ?? '').slice(0, 160),
      source: safeURL(s.sourceFile),
      content: [s.codeDescription, ...(s.codeList ?? []).slice(0, 2).map(c => c.code)]
        .filter(v => typeof v === 'string')
        .join('\n')
    })),
    ...(data.infoSnippets ?? []).slice(0, 4).map(s => ({
      title: String(s.breadcrumb ?? '').slice(0, 160),
      source: safeURL(s.pageId),
      content: typeof s.content === 'string' ? s.content : ''
    }))
  ];
  let remaining = 3200;
  const selected = [];
  for (const snippet of snippets) {
    if (!snippet.content || remaining <= 0) continue;
    snippet.content = snippet.content.slice(0, Math.min(1400, remaining));
    remaining -= snippet.content.length;
    selected.push(snippet);
  }
  if (!selected.length) throw new Error('Empty documentation response');
  const result = {
    libraryId: String(data.libraryId ?? '').slice(0, 200),
    version: {
      requested: String(data.version?.requested ?? '').slice(0, 40),
      served: String(data.version?.served ?? '').slice(0, 40),
      status: String(data.version?.status ?? 'unspecified').slice(0, 40)
    },
    snippets: selected
  };
  while (Buffer.byteLength(JSON.stringify(result)) > 4000) {
    if (result.snippets.length > 1) result.snippets.pop();
    else
      result.snippets[0].content = result.snippets[0].content.slice(
        0,
        Math.floor(result.snippets[0].content.length / 2)
      );
  }
  return result;
}
export function createContext7(
  store,
  {
    config,
    fetchImpl = fetch,
    clock = Date.now
  } = /** @type {{ config?: () => any, fetchImpl?: typeof fetch, clock?: () => number }} */ ({})
) {
  const id = 'context7';
  const load = () =>
    store.all('local_settings').find(x => x.id === id) ?? {
      id,
      policies: Object.fromEntries(spaces.map(s => [s, { enabled: false, daily: 5, monthly: 25 }])),
      ttlDays: 7,
      usage: {},
      cache: []
    };
  let busy = false;
  const keyId = () => hash(config().apiKey);
  const permitted = space => {
    if (!spaces.includes(space)) throw fail('Choose Work or Personal.');
    const policy = load().policies[space];
    if (!config().enabled || !config().apiKey || !policy.enabled)
      throw fail(
        `Context7 is disabled or not configured for ${space === 'work' ? 'Work' : 'Personal'}. Enable it in Connections first.`,
        409
      );
    return policy;
  };
  const stamp = () => new Date(clock()).toISOString();
  const cached = (space, plan) => {
    try {
      permitted(space);
    } catch {
      return [];
    }
    const state = load();
    return documentationPlan(plan).flatMap(request => {
      const entry = state.cache.find(
        e =>
          e.key === hash([space, keyId(), request]) &&
          Date.parse(e.expiresAt) > clock() &&
          Date.parse(e.fetchedAt) + state.ttlDays * 86400000 > clock()
      );
      return entry
        ? [
            {
              ...entry.evidence,
              request,
              fetchedAt: entry.fetchedAt,
              expiresAt: entry.expiresAt,
              sha256: entry.sha256,
              cache: 'hit'
            }
          ]
        : [];
    });
  };
  function status() {
    const state = load(),
      at = stamp(),
      day = at.slice(0, 10),
      month = at.slice(0, 7);
    return {
      ...config().publicStatus,
      ttlDays: state.ttlDays,
      busy,
      spaces: Object.fromEntries(
        spaces.map(space => [
          space,
          {
            ...state.policies[space],
            today: state.usage[`${space}:${day}`] ?? 0,
            thisMonth: state.usage[`${space}:${month}`] ?? 0,
            cached: state.cache.filter(
              e =>
                e.space === space &&
                e.keyId === keyId() &&
                Date.parse(e.expiresAt) > clock() &&
                Date.parse(e.fetchedAt) + state.ttlDays * 86400000 > clock()
            ).length
          }
        ])
      )
    };
  }
  function savePolicies(input) {
    if (busy) throw fail('Wait for the current documentation lookup before changing Context7 settings.', 409);
    const policies = Object.fromEntries(
      spaces.map(space => [
        space,
        {
          enabled: input[space]?.enabled === true,
          daily: integer(input[space]?.daily, `${space} daily limit`, 100),
          monthly: integer(input[space]?.monthly, `${space} monthly limit`, 1000)
        }
      ])
    );
    const ttlDays = integer(input.ttlDays, 'Cache days', 30);
    if (!ttlDays) throw fail('Cache days must be at least one.');
    store.put('local_settings', { ...load(), policies, ttlDays });
    return status();
  }
  async function lookup(space, rawPlan) {
    permitted(space);
    const plan = documentationPlan(rawPlan);
    if (!plan.length) throw fail('Save at least one library question in project context first.');
    if (busy) throw fail('A Context7 lookup is already running. Try again when it finishes.', 409);
    busy = true;
    const results = [];
    try {
      for (const request of plan) {
        const policy = permitted(space),
          hit = cached(space, [request])[0];
        if (hit) {
          results.push(hit);
          continue;
        }
        const state = load(),
          at = stamp(),
          dayKey = `${space}:${at.slice(0, 10)}`,
          monthKey = `${space}:${at.slice(0, 7)}`;
        if ((state.usage[dayKey] ?? 0) >= policy.daily || (state.usage[monthKey] ?? 0) >= policy.monthly)
          throw fail(
            'Context7 request limit reached. Cached documentation remains available. Review limits in Connections.',
            409
          );
        // Reserve durably BEFORE outbound I/O. Failed/unknown requests count; never retry automatically.
        const usage = Object.fromEntries(
          Object.entries(state.usage).filter(
            ([k]) => k.slice(k.indexOf(':') + 1, k.indexOf(':') + 8) === at.slice(0, 7)
          )
        );
        usage[dayKey] = (usage[dayKey] ?? 0) + 1;
        usage[monthKey] = (usage[monthKey] ?? 0) + 1;
        store.put('local_settings', { ...state, usage });
        const credential = config().apiKey,
          credentialId = keyId();
        const url = new URL('https://context7.com/api/v3/search');
        for (const [k, v] of Object.entries({
          query: request.query,
          library: request.library,
          version: request.version,
          type: 'json'
        }))
          if (v) url.searchParams.set(k, v);
        let response, result;
        try {
          response = await fetchImpl(url, {
            headers: { Authorization: `Bearer ${credential}` },
            redirect: 'error',
            signal: AbortSignal.timeout(10000)
          });
          if (!response.ok) throw new Error('Provider response');
          // Bound the streamed body rather than buffering an arbitrary provider response.
          const reader = response.body.getReader(),
            chunks = [];
          let size = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > 256000) throw new Error('Oversized response');
              chunks.push(Buffer.from(value));
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
          result = evidence(
            JSON.parse(Buffer.concat(chunks).toString('utf8').replaceAll(credential, '[credential removed]'))
          );
        } catch {
          throw fail(
            response && !response.ok
              ? `Context7 returned HTTP ${response.status}. Check the key, quota or service status. This request counted toward your limit; no retry was made.`
              : 'Context7 could not return usable documentation. This request counted toward your limit; no retry was made.',
            502
          );
        }
        permitted(space);
        if (credentialId !== keyId())
          throw fail('Context7 key changed during lookup. No documentation was cached.', 409);
        const current = load(),
          entry = {
            key: hash([space, credentialId, request]),
            keyId: credentialId,
            space,
            evidence: result,
            sha256: hash(result),
            fetchedAt: at,
            expiresAt: new Date(clock() + current.ttlDays * 86400000).toISOString()
          };
        store.put('local_settings', {
          ...current,
          cache: [...current.cache.filter(e => e.key !== entry.key && Date.parse(e.expiresAt) > clock()), entry].slice(
            -64
          )
        });
        results.push({
          ...result,
          request,
          fetchedAt: at,
          expiresAt: entry.expiresAt,
          sha256: entry.sha256,
          cache: 'miss'
        });
      }
      return results;
    } finally {
      busy = false;
    }
  }
  function clear() {
    if (busy) throw fail('Wait for the documentation lookup to finish.', 409);
    store.put('local_settings', { ...load(), cache: [] });
    return status();
  }
  return {
    status,
    savePolicies,
    lookup,
    cached,
    clear,
    get busy() {
      return busy;
    }
  };
}
