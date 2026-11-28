import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createModalSession, openKitCheck, submitSignup } from '../utils/signupFlow.ts';

const HOLD = { status: 'quarantined', url: 'https://app.kit.com/forms/guards/abc' };

// Runs a submitSignup-shaped function with a fake Kit and records what it did.
async function drive(submit, { reply, staleAfterKit = false }) {
  const calls = [];
  let current = true;
  const view = await submit({
    subscribe: async () => { calls.push('subscribe'); if (staleAfterKit) current = false; return reply; },
    logLead: async () => { calls.push('logLead'); },
    rememberSubscriber: () => calls.push('rememberSubscriber'),
    rememberPending: () => calls.push('rememberPending'),
    clearPending: () => calls.push('clearPending'),
    isCurrent: () => current,
    show: v => calls.push(`show:${v.name}`),
  });
  return { view, calls };
}

// Codex P2 (a): a signup Kit is holding is never remembered as a subscription, and tapping
// "Finish signing up" never shows the success view. Returns the problems found.
async function heldSignupProblems(submit, openCheck) {
  const problems = [];
  const { calls } = await drive(submit, { reply: HOLD });
  if (calls.includes('rememberSubscriber')) problems.push('a held signup was remembered as subscribed');
  if (!calls.includes('rememberPending')) problems.push('a held signup was not kept as pending');
  if (!calls.includes('show:kitCheck')) problems.push('a held signup did not show "One more step"');
  const shown = [];
  openCheck({ name: 'kitCheck', url: HOLD.url }, v => shown.push(v));
  if (shown.length !== 1 || shown[0].name !== 'checkEmail') problems.push(`"Finish signing up" showed ${shown.map(v => v.name).join(',') || 'nothing'}, not checkEmail`);
  if (shown[0]?.url !== HOLD.url) problems.push('the check-email view lost the link to Kit\'s check');
  return problems;
}

// Codex P2 (b): a Kit reply that lands after the modal moved on changes nothing on screen.
async function lateReplyProblems(submit) {
  const problems = [];
  for (const reply of [{ status: 'success' }, HOLD, { status: 'failed', message: 'x' }]) {
    const { view, calls } = await drive(submit, { reply, staleAfterKit: true });
    const shown = calls.filter(c => c.startsWith('show:'));
    if (shown.length) problems.push(`a late ${reply.status} reply showed ${shown.join(',')}`);
    if (view !== 'stale') problems.push(`a late ${reply.status} reply returned ${view}`);
  }
  return problems;
}

test('a successful signup shows the success view and is remembered', async () => {
  const { view, calls } = await drive(submitSignup, { reply: { status: 'success' } });
  assert.equal(view, 'done');
  assert.deepEqual(calls, ['subscribe', 'logLead', 'clearPending', 'rememberSubscriber', 'show:done']);
});

test('a refused signup shows the error on the form and records nothing', async () => {
  const { view, calls } = await drive(submitSignup, { reply: { status: 'failed', message: 'Please check your email address and try again.' } });
  assert.equal(view, 'form');
  assert.deepEqual(calls, ['subscribe', 'show:form']);
});

test('a held signup stays pending, and "Finish signing up" says to check email instead of claiming success', async () => {
  assert.deepEqual(await heldSignupProblems(submitSignup, openKitCheck), []);
});

test('negative control: the PR 14 behaviour fails the held-signup check', async () => {
  // PR 14's click handler: remember the visitor as subscribed and jump to the success view.
  const pr14OpenCheck = (_view, show) => show({ name: 'done' });
  const pr14Submit = async deps => {
    const r = await deps.subscribe();
    if (r.status === 'failed') { deps.show({ name: 'form', error: r.message }); return 'form'; }
    await deps.logLead();
    if (r.status === 'quarantined') { deps.rememberSubscriber(); deps.show({ name: 'kitCheck', url: r.url }); return 'kitCheck'; }
    deps.rememberSubscriber(); deps.show({ name: 'done' }); return 'done';
  };
  const problems = await heldSignupProblems(pr14Submit, pr14OpenCheck);
  assert.ok(problems.some(p => /remembered as subscribed/.test(p)), problems.join('; '));
  assert.ok(problems.some(p => /not checkEmail/.test(p)), problems.join('; '));
});

test('a late Kit reply never changes the modal, but a real signup is still recorded', async () => {
  assert.deepEqual(await lateReplyProblems(submitSignup), []);
  const late = await drive(submitSignup, { reply: { status: 'success' }, staleAfterKit: true });
  assert.deepEqual(late.calls, ['subscribe', 'logLead', 'clearPending', 'rememberSubscriber']);
  const held = await drive(submitSignup, { reply: HOLD, staleAfterKit: true });
  assert.deepEqual(held.calls, ['subscribe', 'logLead', 'rememberPending']);
});

test('negative control: a flow that ignores the session fails the late-reply check', async () => {
  const unguarded = async deps => {
    const r = await deps.subscribe();
    if (r.status === 'failed') { deps.show({ name: 'form', error: r.message }); return 'form'; }
    await deps.logLead();
    if (r.status === 'quarantined') { deps.show({ name: 'kitCheck', url: r.url }); return 'kitCheck'; }
    deps.show({ name: 'done' }); return 'done';
  };
  const problems = await lateReplyProblems(unguarded);
  assert.equal(problems.length, 6, problems.join('; '));
});

test('closing or reopening the modal makes an earlier stamp stale', () => {
  const s = createModalSession();
  s.begin();
  const stamp = s.stamp();
  assert.equal(s.isCurrent(stamp), true);
  s.begin(); // closed
  s.begin(); // reopened for another resource
  assert.equal(s.isCurrent(stamp), false);
  assert.equal(s.isCurrent(s.stamp()), true);
});

test('openKitCheck does nothing outside the "One more step" view', () => {
  const shown = [];
  openKitCheck({ name: 'form', error: '' }, v => shown.push(v));
  openKitCheck({ name: 'done' }, v => shown.push(v));
  assert.deepEqual(shown, []);
});

// The component must use the flow above, not its own copy of it.
const src = readFileSync(new URL('../components/DownloadModal.tsx', import.meta.url), 'utf8');

test('the modal sends signups through submitSignup with a session guard', () => {
  assert.match(src, /await submitSignup\(\{/);
  assert.match(src, /isCurrent,\s*\n\s*show: setView/);
  assert.match(src, /session\.begin\(\);/);
  assert.match(src, /\}, \[isOpen, resource\?\.id\]\);/, 'a new session starts when the modal opens, closes or changes resource');
  assert.match(src, /finally \{\s*if \(isCurrent\(\)\) setIsSubmitting\(false\);/);
});

// Problems with how a copy of DownloadModal.tsx wires "Finish signing up" and remembers subscribers.
function finishProblems(text) {
  const problems = [];
  const finish = text.match(/<a[^>]*?onClick=\{([^}]*)[^>]*>\s*Finish signing up/);
  if (!finish) return ['no Finish signing up link'];
  if (!/^\(\) => openKitCheck\(view, setView\)$/.test(finish[1].trim())) problems.push(`Finish signing up runs ${finish[1].trim()}`);
  // Only two calls may remember a visitor: Kit's success (lead.email) and "No thanks" (the anonymous marker).
  const saves = [...text.matchAll(/saveSubscriberEmail\(([^)]*)\)/g)].map(m => m[1]).sort();
  const allowed = ["'anonymous@subscriber.direct'", 'lead.email'].sort();
  if (JSON.stringify(saves) !== JSON.stringify(allowed)) problems.push(`saveSubscriberEmail calls: ${saves.join(', ')}`);
  return problems;
}

test('"Finish signing up" goes through openKitCheck, and only Kit\'s success remembers a subscriber', () => {
  assert.deepEqual(finishProblems(src), []);
});

test('negative control: the source check catches PR 14\'s click handler', () => {
  const pr14 = src.replace('onClick={() => openKitCheck(view, setView)}',
    "onClick={() => { saveSubscriberEmail(email.trim()); setKitCheckUrl(null); setIsSubmitted(true); }}");
  assert.notEqual(pr14, src, 'the broken copy differs from the source');
  const problems = finishProblems(pr14);
  assert.ok(problems.some(p => /saveSubscriberEmail calls/.test(p)), problems.join('; '));
});

// Decisions 17 and 19 (bpm-data #190): Kit's success still leaves a confirmation email under
// double opt-in, so no success view claims more than that. Each view (plain download, coming
// soon, tool, Google Drive) states what actually happened and tells the visitor to confirm by
// email. Returns the problems found.
const CONFIRM = 'Check your email to confirm your subscription.';
const SUCCESS_VIEWS = [
  { name: 'coming soon', heading: "'Almost done'" },
  { name: 'tool', heading: "'Your tool opened in a new\\u00a0tab'" },
  { name: 'Google Drive', heading: "'Google Drive opened in a new\\u00a0tab'" },
  { name: 'download', heading: "'Your download has started'" },
];
// Phrases the old success views used. None of them is true until the visitor confirms.
const OLD_CLAIMS = [/All Set/i, /welcome/i, /community/i, /We've added your email/i, /will now receive/i,
  /notify you as soon/i, /on the list/i, /successfully started/i, /downloads folder/i, /has opened!/i];

function successCopyProblems(text) {
  const problems = [];
  const copy = text.match(/const successCopy = ([\s\S]*?);\n/);
  const view = text.match(/const renderSuccess = \(\) => \(([\s\S]*?)\n  \);/);
  if (!copy) return ['no successCopy'];
  if (!view) return ['no success view'];
  const branches = [...copy[1].matchAll(/\{ heading: ('(?:[^'\\]|\\.)*'|"[^"]*"), line: ("[^"]*"|'[^']*') \}/g)];
  if (branches.length !== SUCCESS_VIEWS.length) problems.push(`expected ${SUCCESS_VIEWS.length} success views, found ${branches.length}`);
  SUCCESS_VIEWS.forEach((expected, i) => {
    const branch = branches[i];
    if (!branch) return;
    if (branch[1] !== expected.heading) problems.push(`the ${expected.name} heading is ${branch[1]}, not ${expected.heading}`);
    if (!branch[2].includes(CONFIRM)) problems.push(`the ${expected.name} line does not say to confirm by email`);
  });
  if (!/^resource\.isComingSoon\s*\?[\s\S]*?: resource\.isOpenDirectly\s*\?[\s\S]*?: actionType === 'gdrive'\s*\?/.test(copy[1])) {
    problems.push('successCopy does not branch coming soon, tool, Google Drive, download in that order');
  }
  for (const claim of OLD_CLAIMS) {
    if (claim.test(copy[1]) || claim.test(view[1])) problems.push(`a success view still says ${claim.source}`);
  }
  if (!view[1].includes('{successCopy.heading}') || !view[1].includes('{successCopy.line}')) problems.push('the success view does not show successCopy');
  // Each view keeps its job: the Drive link stays, and Back to Library closes the modal.
  if (!/actionType === 'gdrive' && resource\.googleDriveUrl && \(/.test(view[1]) || !view[1].includes('Open in Google Drive')) problems.push('the Drive link is gone');
  if (!view[1].includes('Back to Library')) problems.push('the Back to Library button is gone');
  return problems;
}

test('every success view says what happened and to confirm by email, nothing more', () => {
  assert.deepEqual(successCopyProblems(src), []);
});

// The success view as it stood on main before Decision 19 (after PR 15).
const PRE_19 = `  const isPlainDownload = !resource.isComingSoon && !resource.isOpenDirectly && actionType !== 'gdrive';

  const renderSuccess = () => (
    <div className="text-center py-8 animate-fade-in-scale">
      <h2 className="text-2xl font-black text-ink tracking-tight mb-2">{isPlainDownload ? 'Your download has started' : "You're All Set!"}</h2>
      <p className="text-gray-600 text-sm max-w-sm mx-auto mb-8 leading-relaxed">
        {resource.isComingSoon
          ? "We've added your email. We will notify you as soon as this brand new resource launches!"
          : resource.isOpenDirectly
            ? "The web app/calculator has opened in a new tab! Welcome to our community."
            : actionType === 'gdrive'
              ? "Your Google Drive folder has opened! You will now receive future updates and free resources."
              : "Check your email to confirm your subscription."}
      </p>
      <span>Open in Google Drive</span> Back to Library
    </div>
  );
`;

test('negative control: the pre-Decision 19 success views fail the copy check', () => {
  const problems = successCopyProblems(PRE_19);
  assert.deepEqual(problems, ['no successCopy']);
  // With a successCopy that still carries the old lines, every old claim is caught by name.
  const oldCopy = src.replace(/const successCopy = [\s\S]*?;\n/, `const successCopy = resource.isComingSoon
    ? { heading: "You're All Set!", line: "We've added your email. We will notify you as soon as this brand new resource launches!" }
    : resource.isOpenDirectly
      ? { heading: "You're All Set!", line: "The web app/calculator has opened in a new tab! Welcome to our community." }
      : actionType === 'gdrive'
        ? { heading: "You're All Set!", line: "Your Google Drive folder has opened! You will now receive future updates and free resources." }
        : { heading: 'Your download has started', line: 'Check your email to confirm your subscription.' };
`);
  assert.notEqual(oldCopy, src, 'the broken copy differs from the source');
  const old = successCopyProblems(oldCopy);
  for (const p of [/All Set/, /welcome/, /We've added your email/, /will now receive/, /coming soon line does not say to confirm/, /tool line does not say to confirm/, /Google Drive line does not say to confirm/]) {
    assert.ok(old.some(x => p.test(x)), `${p} not caught: ${old.join('; ')}`);
  }
});

test('negative control: each success view is checked on its own', () => {
  const cases = [
    ["'Almost done'", "'You\\'re on the list'", /coming soon heading|on the list/],
    ["'Your tool opened in a new\\u00a0tab'", "'Your calculator is ready'", /tool heading/],
    ["'Google Drive opened in a new\\u00a0tab'", "'Welcome aboard'", /Google Drive heading|welcome/],
    ["line: 'Check your email to confirm your subscription.' }\n      : actionType", "line: 'Enjoy the tool.' }\n      : actionType", /tool line does not say to confirm/],
  ];
  for (const [from, to, caught] of cases) {
    const broken = src.replace(from, to);
    assert.notEqual(broken, src, `the broken copy differs from the source (${from})`);
    const problems = successCopyProblems(broken);
    assert.ok(problems.some(p => caught.test(p)), `${caught} not caught: ${problems.join('; ')}`);
  }
  const noDrive = src.replace('<span>Open in Google Drive</span>', '<span>Done</span>');
  assert.notEqual(noDrive, src);
  assert.ok(successCopyProblems(noDrive).some(p => /Drive link/.test(p)));
});
