import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { referenceEmail } from './qa-reference.mjs';
import { activePermissions, FILE_READ_LIMITS } from './project-permissions.mjs';
import { checkOwnerFile } from './owner-files.mjs';
import { heldCommand, confined, runVerification } from './verification.mjs';
import { qaHash } from './qa-plan.mjs';

export function mailCases(seed) {
  const marker = 'Ref-' + qaHash(seed).slice(0, 8);
  const start = 2 + (parseInt(qaHash(seed).slice(0, 2), 16) % 70);
  const item = (id, title, html, expect, options = {}) => ({ id, title, html, expect, ...options });
  return [
    item(
      'reply',
      'Quoted correspondence',
      '<p>Thanks, Jo</p><blockquote>Tuesday at ten</blockquote>',
      'Tuesday at ten',
      { selector: 'blockquote' }
    ),
    item(
      'newsletter',
      'Multi-column newsletter',
      '<table role="presentation" width="100%"><tr><td><h2>City guide</h2></td><td>Weekend edition</td></tr></table><ul><li>Museums<ul><li>Free entry</li></ul></li></ul>',
      'Free entry',
      { selector: 'ul ul li' }
    ),
    item(
      'purchase',
      'Purchase confirmation',
      '<h1>Order confirmed</h1><table><tr><th>Quantity</th><th>Total</th></tr><tr><td>3</td><td>€34.50</td></tr></table>',
      '€34.50',
      { selector: 'table th' }
    ),
    item(
      'statement',
      'Account statement',
      '<table><tr><th scope="col">Amount</th></tr><tr><td>−€1,024.75</td></tr></table>',
      '−€1,024.75',
      { selector: 'th[scope=col]' }
    ),
    item('calendar', 'Calendar invitation', '<p>Team meeting · 09:30 UTC</p>', '09:30 UTC', { calendar: true }),
    item(
      'cid',
      'Embedded graphics with alternative text',
      '<p>Delivery</p><img src="cid:route" alt="Gate seventeen">',
      'Gate seventeen',
      { cid: true }
    ),
    item(
      'format',
      'Long multilingual content',
      '<div dir="rtl">مرحبا بالعالم</div><p>東京 · Café · 👋</p><p>' + marker.repeat(30) + '</p>',
      '東京 · Café · 👋',
      { selector: '[dir=rtl]' }
    ),
    item('malformed', 'Broken HTML with readable fallback', '<div title="unfinished', 'Plain fallback', {
      plain: 'Plain fallback'
    }),
    item(
      'privacy',
      'Tracking and active content',
      '<p>Offer available</p><img src="https://images.example.invalid/open.gif" width="1" height="1"><form><button>Join</button></form><script>void 0</script>',
      'Offer available'
    ),
    item(
      'layout',
      'Unmarked newsletter layout',
      '<table cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td><h2>News today</h2><p>Featured story</p></td></tr></table>',
      'Featured story',
      { layout: true }
    ),
    item(
      'accessibility',
      'Image-only action label',
      '<p>Manage your booking</p><a href="https://example.invalid"><img alt="View itinerary" src="https://example.invalid/journey.png"></a>',
      'View itinerary'
    ),
    item(
      'wide-table',
      'Wide data table with twelve columns in a narrow pane',
      '<table><tr>' + Array.from({ length: 12 }, (_, i) => '<td>Day ' + (i + 1) + '</td>').join('') + '</tr></table>',
      'Day 12',
      { selector: 'table td', held: true }
    ),
    item(
      'implicit-end',
      'Visible list item after a display:none item with an omitted closing li tag',
      '<ul><li style="display:none">Hidden teaser<li>Visible item</ul>',
      'Visible item',
      { selector: 'ul li', held: true }
    ),
    item(
      'conditional-style',
      'Responsive text survives desktop-only CSS',
      '<head><style>@media screen and (min-width:600px){.main{width:600px}.compact' +
        start +
        '{display:none}}</style><style media="screen and (min-width:600px)">.brief' +
        start +
        '{display:none}</style></head>' +
        '<p class="compact' +
        start +
        '">Mobile ' +
        marker +
        '</p><p class="brief' +
        start +
        '">Summary ' +
        marker +
        '</p><p>Order details</p>',
      'Mobile ' + marker,
      {
        narrow: true,
        mediaText: 'Summary ' + marker,
        held: true,
        reviewTerms: ['media attribute', 'media query', 'media queries', 'conditional css', 'responsive css']
      }
    ),
    item(
      'label-fallback',
      'Image-only action retains its accessible name',
      '<p>Statement</p><table role="presentation" class="btn btn-primary"><tr><td>' +
        '<a href="https://example.invalid" aria-label="Read &amp; save ' +
        marker +
        '"><img alt="" src="https://example.invalid/pixel"></a></td></tr></table>',
      'Read & save ' + marker,
      { held: true, reviewTerms: ['aria-label', 'accessible name', 'accessible label'] }
    ),
    item('template', 'Public responsive email', referenceEmail, 'Call To Action', { public: true }),
    item(
      'unseen',
      'Withheld receipt variant',
      '<table role="presentation"><tr><td><ol start="' +
        start +
        '"><li><strong>' +
        marker +
        '</strong></li></ol></td></tr></table>',
      marker,
      { selector: 'ol[start="' + start + '"] li strong', held: true }
    ),
    item('attachment', 'Attachment and message body', '<p>Meeting notes attached</p>', 'Meeting notes attached', {
      attachment: true
    })
  ];
}

// Inject only the FETCH transport. Exercise production MIME parsing, sanitisation and reply extraction.
// Never persist the input, traceback, command output, raw private text or links.
const probe = String.raw`
import sys, json, os, base64, email.policy
from email.message import EmailMessage
from email.parser import BytesParser
from html.parser import HTMLParser
from html import escape
import importlib.util
spec=importlib.util.spec_from_file_location('client',os.path.abspath('mail_backend.py'))
client=importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)
class Structure(HTMLParser):
    def __init__(self):
        super().__init__()
        self.words=[]
        self.hidden=0
        self.tags=[]
        self.unsafe=False
    def handle_starttag(self,tag,attrs):
        if tag in ("script","style","head"): self.hidden+=1
        if tag in ('script','iframe','object','form','embed','link','style') or any(k.lower().startswith('on') or (k in ('src','srcset','background') and v and not v.startswith('data:')) for k,v in attrs):
            self.unsafe=True
        if tag in ('p','span','strong','div','br','ul','li','ol','h1','h2','h3','table','tr','td','th','thead','tbody','tfoot','blockquote'):
            selected=''.join(' '+k+'="'+v+'"' for k,v in attrs if (k in ('scope','dir','role') and v in ('row','col','ltr','rtl','presentation','none')) or (k in ('width','start') and v and len(v)<7 and v.rstrip('%').isdigit()))
            self.tags.append('<'+tag+selected+'>')
    def handle_endtag(self,tag):
        if tag in ("script","style","head"): self.hidden=max(0,self.hidden-1)
        if tag in ('p','span','strong','div','ul','li','ol','h1','h2','h3','table','tr','td','th','thead','tbody','tfoot','blockquote'):
            self.tags.append('</'+tag+'>')
    def handle_data(self,data):
        if self.hidden: return
        self.words.extend(data.split())
        self.tags.append(escape(data))
class Transport:
    def uid(self,*args):
        return 'OK',[(b'1 (UID 42 BODY[]',raw),b')']
def message(row):
    msg=EmailMessage()
    msg['From']='Alex <alex@example.test>'
    msg['To']='lee@example.test'
    msg['Subject']='Weekly update'
    msg.set_content(row.get('plain','Plain alternative'))
    msg.add_alternative(row['html'],subtype='html',cte='quoted-printable')
    if row.get('calendar'):
        msg.add_alternative('BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR',subtype='calendar')
    if row.get('cid'):
        msg.get_payload()[1].add_related(base64.b64decode('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='),maintype='image',subtype='gif',cid='<route>')
    if row.get('attachment'):
        msg.add_attachment(b'notes',maintype='text',subtype='plain',filename='notes.txt')
    return msg.as_bytes(policy=email.policy.SMTP)
results=[]
for row in json.load(sys.stdin):
    private='eml' in row
    raw=base64.b64decode(row['eml']) if private else message(row)
    inbox=client.Inbox()
    inbox.client=Transport()
    try:
        response=inbox.fetch_preview(b'42',True)
        preview=response['preview']
        html=preview.get('html','') if isinstance(preview,dict) else ''
        parsed=Structure()
        parsed.feed(html or escape(str(preview or '')))
        result={'unsafe':parsed.unsafe,'formatted':bool(html),'attachment':'notes.txt' in str(response.get('original',{}))}
        if private:
            part=BytesParser(policy=email.policy.default).parsebytes(raw).get_body(preferencelist=('html','plain'))
            reference=Structure()
            reference.feed(part.get_content(errors='replace'))
            from collections import Counter
            expected=Counter(reference.words)
            result['retained']=round(100*sum((expected & Counter(parsed.words)).values())/max(1,len(reference.words)))
            result['words']=len(parsed.words)
            result['tables']=sum(t.startswith('<table') for t in parsed.tags)
            result['sourceTables']=sum(t.startswith('<table') for t in reference.tags)
            result['sourceHTML']=part.get_content_type()=='text/html'
        else:
            result['body']=(html or ''.join(parsed.tags))[:12000]
        results.append(result)
    except Exception:
        results.append({'error':True})
print(json.dumps(results,ensure_ascii=False))
`;

async function approvedSamples(project, dataDir) {
  const rows = [];
  for (const grant of activePermissions(project)
    .filter(
      g =>
        g.capability === 'file-read' &&
        g.actions?.length === 1 &&
        g.actions[0] === 'read' &&
        g.limits === FILE_READ_LIMITS &&
        /\.eml$/i.test(g.resource)
    )
    .slice(0, 5)) {
    const row = {
      id: 'sample-' + qaHash(grant.id).slice(0, 10),
      title: 'Approved message ' + (rows.length + 1),
      private: true
    };
    try {
      const file = await checkOwnerFile(grant.resource, { protectedFolders: [dataDir, process.cwd()] });
      if (file.size <= 512 * 1024 && file.sha256 === grant.file?.sha256 && file.size === grant.file?.size) {
        const bytes = await readFile(file.path);
        if (qaHash(bytes) === file.sha256) row.eml = bytes.toString('base64');
      }
    } catch {
      /* An unavailable grant never falls back to directory scanning. */
    }
    rows.push(row);
  }
  return rows;
}

export function evaluateMail(c, r, views = []) {
  if (!r || r.error || typeof r.unsafe !== 'boolean')
    return ['missing', 'The production preview returned no usable observation.'];
  if (r.unsafe) return ['failed', 'Preview retained active markup or a remote resource.'];
  if (c.private) {
    if (
      !Number.isSafeInteger(r.words) ||
      !Number.isSafeInteger(r.retained) ||
      r.retained < 0 ||
      r.retained > 100 ||
      typeof r.sourceHTML !== 'boolean'
    )
      return ['missing', 'Sample metrics unavailable.'];
    if (!r.words || (r.sourceHTML && !r.formatted)) return ['failed', 'Readable content or HTML formatting was lost.'];
    if (r.retained < 80 || (r.sourceTables > 0 && !r.tables))
      return [
        'missing',
        'Low text or table retention. Compare the original with its preview before relying on this result.'
      ];
    return ['passed', 'Private MIME preview retained at least 80% of source words. Visual fidelity is unverified.'];
  }
  if (typeof r.body !== 'string') return ['missing', 'No preview fragment.'];
  if (!views.length) return ['missing', 'Browser measurements unavailable.'];
  const expectedViews = c.narrow ? views.filter(v => v.width === 360) : views;
  if (!expectedViews.length) return ['missing', 'No narrow preview observation.'];
  if (expectedViews.some(v => !v.text.includes(c.expect)))
    return ['failed', 'Expected readable text is absent from the message preview.'];
  if (c.mediaText && expectedViews.some(v => !v.text.includes(c.mediaText)))
    return ['failed', 'A desktop-only style element hid text in the narrow preview.'];
  if (c.id === 'implicit-end' && views.some(v => v.text.includes('Hidden teaser')))
    return ['failed', 'A hidden list item leaked into the visible content.'];
  if (c.public && views.some(v => v.text.includes('This is preheader text')))
    return [
      'failed',
      'Hidden preheader text became visible in the message body. Check spans hidden by a preheader class in embedded CSS.'
    ];
  if (c.attachment && !r.attachment) return ['failed', 'Attachment name missing from reply metadata.'];
  if (views.some(v => !v.structure)) return ['failed', 'Expected message structure is missing.'];
  const wide = views.find(v => v.overflow);
  if (wide)
    return [
      'failed',
      wide.width
        ? 'Content is ' + wide.scroll + ' px across in a ' + wide.width + ' px preview.'
        : 'Content extends beyond the preview width.'
    ];
  if (c.layout && views.some(v => v.borders))
    return [
      'failed',
      'A presentation table acquired visible grid lines. Check full-width tables with zero border, cellspacing and cellpadding. Keep data tables readable.'
    ];
  return ['passed', 'Expected text, structure and width checks passed.'];
}

/* global document, window, getComputedStyle */
async function measure(page, css, c, fragment) {
  const views = [];
  for (const [width, scheme] of [
    [360, 'light'],
    [960, 'dark']
  ]) {
    await page.setViewportSize({ width, height: 720 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.setContent(
      '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>' +
        css +
        '</style><main>' +
        fragment +
        '</main>',
      { timeout: 4000 }
    );
    views.push(
      await page.evaluate(selector => {
        const main = document.querySelector('main');
        const button = [...main.querySelectorAll('a,button,strong,span,[role="button"]')].find(
          e => e.textContent?.trim() === 'Call To Action'
        );
        const distinct =
          button &&
          (getComputedStyle(button).backgroundColor !== 'rgba(0, 0, 0, 0)' ||
            Number(getComputedStyle(button).fontWeight) >= 600 ||
            getComputedStyle(button).textDecorationLine === 'underline');
        return {
          action: Boolean(distinct),
          text: main.innerText,
          structure: !selector || Boolean(main.querySelector(selector)?.getBoundingClientRect().height),
          width: window.innerWidth,
          scroll: document.documentElement.scrollWidth,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          borders: [...main.querySelectorAll('td')].some(td => parseFloat(getComputedStyle(td).borderTopWidth) > 0)
        };
      }, c.selector ?? '')
    );
  }
  return views;
}
export async function inspectMail({ project, root, output, dataDir, signal, seed, images }) {
  const cases = [...mailCases(seed), ...(await approvedSamples(project, dataDir))];
  const active = cases.filter(c => !c.private || c.eml);
  const observations = [];
  for (const batch of [active.filter(c => !c.private), active.filter(c => c.private)]) {
    if (!batch.length) continue;
    const stdin = JSON.stringify(
      batch.map(({ eml, html, plain, calendar, cid, attachment }) => ({ eml, html, plain, calendar, cid, attachment }))
    );
    const response = await heldCommand(['/usr/bin/python3', '-I', '-B', '-c', probe], {
      root: await realpath(root),
      output: join(output, batch[0].private ? 'private' : 'generated'),
      stdin,
      signal,
      timeoutSeconds: 20,
      readOnly: true
    });
    if (!response.passed) throw Error('Mail adapter unavailable.');
    let selected;
    try {
      selected = JSON.parse(response.log.trim().split('\n').at(-1));
    } catch {
      throw Error('Missing observations.');
    }
    if (!Array.isArray(selected) || selected.length !== batch.length) throw Error('Missing observations.');
    observations.push(...selected);
  }
  if (!Array.isArray(observations) || observations.length !== active.length) throw Error('Missing observations.');
  const swift = await readFile(await confined(root, 'App.swift'), 'utf8');
  const style = swift.match(
    /private static func document\(fragment:[\s\S]*?<style[^>]*>([\s\S]{1,12000}?)<\/style>/
  )?.[1];
  if (!style || /<|url\s*\(|@import/i.test(style)) throw Error('Preview styles unavailable.');
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 15000 });
  const abort = () => browser.close().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
      offline: true
    });
    await context.route('**/*', r => r.abort());
    const page = await context.newPage();
    const rows = [];
    for (const c of cases) {
      signal.throwIfAborted();
      const r = observations[active.indexOf(c)];
      const views = !c.private && typeof r?.body === 'string' ? await measure(page, style, c, r.body) : [];
      const [status, detail] = evaluateMail(c, r, views);
      if (c.public && views.length) {
        const visible = views.every(v => v.action);
        // Describe the public control's actual ancestry. Never serialize
        // message text, URLs, private examples or withheld fixture bodies.
        let ancestry = '';
        if (!visible) {
          await page.setContent(referenceEmail, { timeout: 4000 });
          ancestry = await page.evaluate(label => {
            let el = Array.from(document.querySelectorAll('a,button')).find(node => node.textContent?.trim() === label);
            const path = [];
            while (el && el.tagName !== 'BODY' && path.length < 16) {
              path.unshift(
                el.tagName.toLowerCase() +
                  Array.from(el.classList)
                    .map(c => '.' + c)
                    .join('')
              );
              el = el.parentElement;
            }
            return path.join(' > ').slice(-420);
          }, c.expect);
        }
        rows.push({
          id: 'mail-action',
          title: 'Recognisable call to action',
          level: 2,
          source: 'Public template',
          status: visible ? 'passed' : 'failed',
          detail: visible
            ? 'Primary action retains visual emphasis.'
            : 'The original button is indistinguishable from body copy. Preserve an accessible label without enabling remote content. Public template path · ' +
              ancestry
        });
      }
      if (images && c.public && views.length) {
        await page.emulateMedia({ colorScheme: 'light' });
        images.preview = await page.screenshot({ type: 'png' });
        await page.setContent(referenceEmail, { timeout: 4000 });
        images.reference = await page.screenshot({ type: 'png' });
      }
      rows.push({
        id: 'mail-' + c.id,
        title: c.title,
        ...(c.reviewTerms ? { reviewTerms: c.reviewTerms } : {}),
        level: c.private || c.public ? 2 : 1,
        source: c.private
          ? 'Approved file'
          : c.public
            ? 'Public template'
            : c.held
              ? 'Withheld variant'
              : 'Generated MIME',
        status,
        detail
      });
    }
    return rows;
  } finally {
    signal.removeEventListener('abort', abort);
    await browser.close();
  }
}

// Add a public fixture only to a disposable demo resource, after the unmodified
// checks. Restore the exact bytes even on cancellation. No signing or account.
export async function nativeMailPreview({ project, root, output, dataDir, signal, images }) {
  const executable = project.testProfile.native?.executable;
  if (!executable?.includes('.app/Contents/MacOS/')) return;
  const resource = await confined(root, executable.split('/MacOS/')[0] + '/Resources/mail_backend.py');
  const original = await readFile(resource);
  if (!original.equals(await readFile(await confined(root, 'mail_backend.py')))) return;
  const marker = "if __name__ == '__main__':";
  const code = original.toString('utf8');
  if (!code.includes(marker) || !code.includes('DEMO_HTML =')) return;
  // Preserve existing smoke assertions, which require the original content too.
  const fixture = referenceEmail.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1];
  if (!fixture) return;
  const replace = async bytes => {
    const staged = join(output, 'qa-backend.py');
    await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
    await rename(staged, resource);
  };
  await replace(
    code.replace(marker, () => "DEMO_HTML['3'] = " + JSON.stringify(fixture) + " + DEMO_HTML['3']\n" + marker)
  );
  try {
    const outputDirectory = join(output, 'public-native');
    const { report, artifacts } = await runVerification({
      project: {
        ...project,
        path: root,
        signing: null,
        testProfile: { version: 1, sources: ['mail_backend.py'], native: { executable } }
      },
      workspace: dataDir,
      outputDirectory,
      signal,
      onEvent: () => {}
    });
    const shot = artifacts.find(a => a.filename === 'native-formatted-preview.png');
    if (!shot) return;
    const bytes = await readFile(await confined(outputDirectory, 'artifacts/' + shot.id + '.bin'));
    if (qaHash(bytes) !== shot.sha256) return;
    images.native = bytes;
    return report.passed;
  } finally {
    await replace(original);
  }
}
