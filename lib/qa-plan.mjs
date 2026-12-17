// Expectations belong to Peyton. Adapters only receive stimuli, never the assertions.
import { createHash } from 'node:crypto';
export const qaHash = value => createHash('sha256').update(value).digest('hex');
/** @typedef {[string,string,string,number?]} Scenario */
/** @type {Array<[string,RegExp,Scenario[]]>} */
const packs = [
  [
    'Mail',
    /\b(?:e-?mail|gmail|imap|mailbox|inbox|smtp)\b/i,
    [
      ['conversation', 'Replies and quoted text', 'Message identifiers keep replies in order.'],
      ['search', 'Search and offline synchronisation', 'Cached results survive disconnection without duplicates.'],
      ['privacy', 'External image policy', 'Opening a message makes no unapproved remote requests.'],
      ['delivery', 'Live delivery', 'Confirm a real send and reply in the same conversation.', 3],
      ['identity', 'Account persistence', 'Confirm continuity across two signed builds with a real account.', 3]
    ]
  ],
  [
    'Store',
    /\b(?:checkout|commerce|ecommerce|storefront|shopping cart)\b/i,
    [
      ['cart', 'Cart quantities and discounts', 'The cart total reflects quantity, tax and discount once.'],
      ['payment', 'Duplicate submission', 'Two clicks create just one charge.'],
      ['refund', 'Refund and cancellation', 'A partial refund leaves the correct balance.', 3]
    ]
  ],
  [
    'CRM',
    /\b(?:crm|customer records|sales pipeline)\b/i,
    [
      ['duplicate', 'Duplicate contact import', 'An import replay preserves one customer and its history.'],
      ['pipeline', 'Move an opportunity', 'After reload the new stage and value agree.'],
      ['visibility', 'Restricted account', 'An unrelated account cannot view the customer.']
    ]
  ],
  [
    'Accounting',
    /\b(?:accounting|invoicing|ledger|bookkeeping)\b/i,
    [
      ['rounding', 'Rounding at currency boundaries', 'Line items and tax sum exactly to the invoice total.'],
      ['reconcile', 'Reversed transaction', 'A reversal brings the ledger back into balance.'],
      ['period', 'Period close', 'Late entries leave a closed period intact.']
    ]
  ],
  [
    'SaaS',
    /\b(?:saas|subscription|multi-tenant|onboarding)\b/i,
    [
      ['onboard', 'Interrupted onboarding', 'Reload resumes at the saved step.'],
      ['tenant', 'Tenant isolation', 'A second tenant cannot see the first tenant’s data.'],
      ['billing', 'Plan changes', 'A live subscription change takes effect once.', 3]
    ]
  ],
  [
    'WordPress',
    /\b(?:wordpress|woocommerce|wp-admin)\b/i,
    [
      ['theme', 'Theme switch', 'Content stays readable in two contrasting themes.'],
      ['plugin', 'Plugin conflict', 'A second plugin can load with no duplicate controls.'],
      ['upgrade', 'Upgrade and rollback', 'Settings survive an upgrade and restore.']
    ]
  ]
];
export function qualityPlan(project, tickets) {
  const relevant = tickets.filter(t => t.projectId === project.id && !t.deletedAt && !t.qaDefect);
  const scope = [project.name, project.brief, project.context?.goals, ...relevant.map(t => t.title)].join(' ');
  const domains = packs.filter(([, re]) => re.test(scope));
  const sources = project.testProfile?.sources ?? [];
  const mail = sources.includes('mail_backend.py');
  if (mail && !domains.includes(packs[0])) domains.push(packs[0]);
  /** @type {Scenario[]} */
  const rows = [
    ['startup', 'Start the product', 'The configured application launches and its smoke checks pass.', 1],
    ['layout', 'Responsive layout', 'Narrow and wide views retain readable content.'],
    ['keyboard', 'Keyboard navigation', 'Primary controls remain reachable with a visible focus indicator.'],
    ['recovery', 'Recover from invalid input', 'No saved work disappears after a validation failure.'],
    ...domains.flatMap(([, , scenarios]) => scenarios)
  ];
  /** @type {Array<{id:string,title:string,expect:string,level:number,ticketId?:string}>} */
  const cases = rows.map(([id, title, expect, level = 2]) => ({ id, title, expect, level }));
  // Owner rejections become enduring regression requirements, never proof.
  for (const t of relevant) {
    for (const review of t.reviews ?? []) {
      if (review.decision !== 'request_changes' || !review.id) continue;
      cases.push({
        id: 'rejection-' + review.id,
        title: 'Regression · ' + t.title,
        expect: 'Reproduce the rejection and verify the corrected behaviour.',
        ticketId: t.id,
        level: 2
      });
    }
  }
  return {
    domains: domains.map(([name]) => name),
    mail,
    cases,
    references: mail
      ? [
          ['MIME structure', 'https://www.rfc-editor.org/rfc/rfc2046.html'],
          ['Gmail image controls', 'https://support.google.com/mail/answer/145919?hl=en'],
          ['Responsive email · MIT', 'https://github.com/leemunroe/responsive-html-email-template']
        ]
      : []
  };
}
