import { fail } from './store.mjs';

// The private browser runs on the computer hosting Peyton, for its owner.
// The explicit audience covers goals that don't mention access in the brief.
// A contradictory goal must stop even if the form's default was left selected.
const needsAccess = [
  /\b(?:i(?:phone|pad)s?|android|smartphones?|phones?|tablets?|mobiles?)\b/,
  /\b(?:second|another|other|multiple|different|any|all|both|two|2) (?:devices?|computers?|laptops?|macs?|browsers?)\b/,
  /\b(?:cross device|remote access|from anywhere|access remotely|public (?:site|link|access)|over the internet)\b/,
  /\b(?:multi ?user|shared|shareable|collaborat(?:e|ion|ive)|concurrent editors?)\b/,
  /\b(?:another|second|other|two|both|multiple|different|several|many|[2-9]|\d{2,}) (?:users?|people|persons?|editors?|accounts?|members?|teammates?)\b/,
  /\b(?:share\b.{0,60}\b(?:link|it|this|the app|with)|invite|someone else|both of us|my team|our team|my family|my partner|my wife|my husband|my colleague|my friend)\b/,
  /\b(?:edit|use|manage|update|work)\b.{0,60}\btogether\b/,
  /\b(?:give|grant|allow) (?!me |myself ).{1,60}\baccess\b/
];

export function requirePrivateAccess(brief, audience = undefined) {
  const goal = brief
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Pd}\s]+/gu, ' ')
    // Narrow layouts and contact information don't require another device.
    .replace(
      /\b(?:phone|mobile|tablet) (?:sized?|friendly layouts?|layouts?|widths?|sizes?|previews?|views?|breakpoints?|numbers?|fields?|calls?|bills?|plans?)\b/g,
      ''
    )
    .replace(
      /\bshared (?:expenses|costs|folders?|libraries|memory|code|modules?|helpers?|functions?|validation|components?)\b/g,
      ''
    )
    .replace(/\b(?:no|without) (?:phone|mobile|shared|remote) access\b/g, '');
  if ((audience !== undefined && audience !== 'local') || needsAccess.some(rule => rule.test(goal))) {
    throw fail(
      'Only you can open this private app on this computer. Would that meet your needs? If so, ask for a version just for you here, without the sharing or device requirement.',
      409
    );
  }
}
