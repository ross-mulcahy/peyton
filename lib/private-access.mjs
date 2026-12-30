import { fail } from './store.mjs';

// Explicit answers govern access. Also protect older clients and flag
// contradictions before any folder or provider reservation is created.
const needsAccess = [
  // People actively using the app, including a named co-owner. A person
  // being recorded (their rent, gifts, attendance, etc.) is not an editor.
  /\b(?:\p{L}+ and i|i and \p{L}+)\s+(?:both |can |will |need to |want to )*(?:see|use|check|share|add|edit|update|keep|track|avoid|stop|coordinate|manage|plan|know)\b/u,
  /\b(?:parents?|mum|mom|dad|brothers?|sisters?|babysitters?|carers?|cleaners?|nurses?|tenants?|customers?|clients?|guests?|patients?|residents?|students?|class|group|members?|neighbou?rs?)\b(?: (?:on|in|at) (?:the |our |my )?[\p{L}']+)? (?:can |should |must |needs? to |may |will )?(?:be able to )?(?:look at|views?|sees?|checks?|ticks?|marks?|adds?|edits?|updates?|fills? in|reports?|votes?|picks?|books?|signs? up|submits?|logs? in|replies|uploads?|reads?|chooses?)\b/u,
  /\b(?:let|allow|have|invite|ask) (?!me\b).{1,45}\b(?:sign up|register|vote|fill in|book|submit|add|view|look at|edit|tick off|log in)\b/,
  /\b(?:check|see|open|pull|look|bring|access|use|update)\b.{0,30}\b(?:while i(?:'m| am) (?:out|at|on)|on the (?:train|bus|road|move)|at the (?:shops?|store|office)|when i(?:'m| am) away)\b/,
  /\b(?:screen|display|monitor|desk|computer|laptop|mac)\b.{0,25}\b(?:as well as|and also|and on|along with)\b.{0,25}\b(?:screen|display|monitor|desk|computer|laptop|mac)\b/,
  /\b(?:i(?:phone|pad)s?|android|smartphones?|phones?|tablets?|mobiles?)\b/,
  /\b(?:second|another|other|multiple|different|any|all|both|two|2) (?:devices?|computers?|laptops?|macs?|browsers?)\b/,
  /\b(?:cross device|remote access|from anywhere|access remotely|public (?:site|link|access)|over the internet)\b/,
  /\b(?:multi ?user|shared|shareable|collaborat(?:e|ion|ive)|concurrent editors?)\b/,
  /\b(?:another|second|other|two|both|multiple|different|several|many|[2-9]|\d{2,}) (?:users?|editors?|teammates?)\b/,
  /\b(?:share\b.{0,60}\b(?:link|it|this|the app|with)|invite|someone else|both of us|everyone (?:at home|in|on)|whole household|the entire family|across (?:my |our )?(?:devices|machines|team)|on the go|away from (?:home|my (?:mac|desk|computer)))\b/,
  /\b(?:for|used by|accessible to) (?:the |our |my |all |whole |entire )*(?:team|family|household|staff|crew|flatmates|roommates|volunteers|colleagues|club|coworkers|co workers|everyone|multiple people|two people)\b/,
  /\b(?:people|we|us|others|each of us|anyone|partners?|wife|husband|team|family|siblings?|members?|kids|children|housemates?|colleagues?|staff|friends?|volunteers?|roommates?|flatmates?)\b.{0,48}\b(?:log in|sign in|work on|see|open|use|check off|read|view|access|tick|add|update|edit|enter|manage|contribute|submit|post|mark|change|upload)\b/,
  /\b(?:wife|partner|friend|husband|colleague) and i\b|\b(?:i|me) and my (?:wife|partner|friend|husband|colleague)\b/,
  /\b(?:sync|synchronise|synchronize|available|reachable|open|use|check|update|access)\b.{0,35}\b(?:elsewhere|from work|everywhere|other locations|remotely|outside|from home|anywhere|any browser|wherever i am)\b/,
  /\b(?:iOS|handset|cellphone|kindle|smartwatch|apple watch|mobile device|touchscreen device|on my (?:cell|pixel|galaxy)|from my (?:laptop|macbook|work computer)|via a link|between devices|multiple logins|separate logins|individual accounts)\b/i,
  /\b(?:edit|use|manage|update|work)\b.{0,60}\btogether\b/,
  /\b(?:give|grant|allow) (?!me |myself ).{1,60}\baccess\b/
];

export function requirePrivateAccess(brief, audience = undefined, device = undefined) {
  const goal = brief
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[\p{Pd}\s]+/gu, ' ')
    .replace(/\bhousehold (?=electricity|gas|water|energy|bills?|expenses|spending|budget|income|costs?|tariffs?)/g, '')
    .replace(
      /\b(?:which |what |list (?:the |my )?|track (?:the |my )?)?(?:phone|tablet|mobile|iphone|ipad)s? (?:i |we |i've |we've )?(?:lent|loaned|sold|issued)\b/g,
      ''
    )
    .replace(
      /\b(?:\d+|one|two|three|four|five|six|take|taking) tablets? (?:a day|daily|twice|per day|of |with |after |before |every )/g,
      ''
    )
    .replace(
      /\b(?:birthdays?|contact details|expenses|costs|payments|bills?|scores|attendance|hours|appointments) for\b/g,
      ''
    )
    // Narrow layouts and contact information don't require another device.
    .replace(
      /\b(?:phone|mobile|tablet|iphone|ipad|android) (?:sized?|friendly layouts?|layouts?|widths?|sizes?|previews?|views?|screens? (?:size|width)|breakpoints?|numbers?|fields?|calls?|bills?|plans?|contacts?|models?|prices?|inventory|repairs?|cases?|contracts?|charges?|usage|expenses?|costs?)\b/g,
      ''
    )
    .replace(
      /\bshared (?:expenses|bills?|costs|rent|meals?|folders?|libraries|memory|code|modules?|helpers?|functions?|validation|components?)\b/g,
      ''
    )
    .replace(
      /\b(?:no|without|do not need|don't need) (?:any )?(?:phone|mobile|shared|remote|multi user) (?:access|support|sharing)\b/g,
      ''
    )
    .replace(/\b(?:no|without) (?:sharing|collaboration|other users|multiple users)\b/g, '');
  if (
    (audience !== undefined && audience !== 'local') ||
    (device !== undefined && device !== 'local') ||
    needsAccess.some(rule => rule.test(goal))
  ) {
    throw fail(
      'Only you can open this private app on this computer. Would that meet your needs? If so, ask for a version just for you here, without the sharing or device requirement.',
      409
    );
  }
}

// Keep the customer's answers in the same signed brief used for planning,
// approval and review, including when a later request adds a safeguard.
export function protectedBrief(brief, body) {
  const statements = [];
  if (body.protectEdits === true)
    statements.push('Keep both drafts safe when editing in two windows on this computer.');
  if (body.protectDates === true) statements.push('Check the change of calendar day at midnight.');
  if (body.protectRounding === true)
    statements.push('Check rounding at halfway values and calculate totals before rounding.');
  if (!statements.length) return brief;
  const result = brief + '\n' + statements.join('\n');
  if (result.length > 12000) throw fail('Shorten the goal to leave room for the selected checks.');
  return result;
}
