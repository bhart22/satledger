// Google Drive sync, end to end in headless Chrome against a fake Drive.
//
//   npm run test:drive
//
// Drive's REST endpoints are answered here through the DevTools Fetch domain, and Google's
// sign-in library is replaced by a stub defined before any page script runs, so GDriveSync, the
// push queue and the launch reconciliation all run as shipped. No real Google request is made.
//
// What is being protected (CLAUDE.md, "Storage and sync"): launch pulls before anything can
// push, an HTTP error is never read as "no file", an unsynced edit is never dropped, and a copy
// another device wrote is never overwritten without asking.
//
// Skips cleanly (exit 0) if no Chrome/Edge is installed. A skip is not a pass.
import { launch, createChecks, findChrome } from './lib/harness.mjs';
import { loadAppHelpers } from '../lib/app-helpers.mjs';

// The app's own sync crypto, to build and open envelopes the way another device would
globalThis.crypto ??= (await import('node:crypto')).webcrypto;
const C = loadAppHelpers(['makeSyncKey', 'encryptSyncPayload', 'decryptSyncPayload', 'isSyncEnvelope']);

if (!(await findChrome())) {
  console.log('No Chrome/Edge found — skipping Drive sync tests. Set CHROME_PATH to enable them.');
  process.exit(0);
}

const PORT = 8793;
const PAGE = process.env.SATLEDGER_PAGE || 'app.html';
const { send, on, evaluate, wait, close, errors } = await launch({ page: PAGE, port: PORT, debugPort: 9293, label: 'drive' });
const { check, report } = createChecks();

// ── the fake Drive ───────────────────────────────────────────────────────────
const FILE = 'btc-tracker-data.json';
const drive = { file: null, rev: 0, log: [], fail: null, hold: null };
const stampRev = () => new Date(Date.UTC(2026, 0, 1) + ++drive.rev * 60000).toISOString();
// appProperties survive a content upload, as on Drive; a metadata update merges them (null deletes)
const putFile = (content, appProperties) => {
  drive.file = { id: 'file1', modifiedTime: stampRev(), content, appProperties: appProperties ?? drive.file?.appProperties ?? {} };
  return drive.file.modifiedTime;
};
const kindOf = (method, u) => u.pathname.endsWith('/about') ? 'about'
  : method === 'PATCH' && !u.pathname.startsWith('/upload/') ? 'meta'
  : method === 'PATCH' ? 'update' : method === 'POST' ? 'create'
  : u.searchParams.get('alt') === 'media' ? 'read' : 'list';
const writes = () => drive.log.filter(r => r.kind === 'update' || r.kind === 'create');

const answer = (requestId, status, body) => send('Fetch.fulfillRequest', {
  requestId, responseCode: status,
  responseHeaders: [
    { name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' },
    { name: 'Access-Control-Allow-Headers', value: 'authorization, content-type' },
    { name: 'Access-Control-Allow-Methods', value: 'GET, POST, PATCH, OPTIONS' },
  ],
  body: Buffer.from(body === undefined ? '' : JSON.stringify(body)).toString('base64'),
});
on('Fetch.requestPaused', async p => {
  const { url, method, headers } = p.request;
  if (!url.includes('www.googleapis.com')) { send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'InternetDisconnected' }); return; }
  if (method === 'OPTIONS') { answer(p.requestId, 204); return; }
  const u = new URL(url), kind = kindOf(method, u);
  const raw = p.request.postData ?? null;
  drive.log.push({ kind, auth: headers.Authorization || headers.authorization || '' });
  const entry = drive.log[drive.log.length - 1];
  const status = drive.fail ? drive.fail(kind, entry) : 0;
  if (status) { answer(p.requestId, status, { error: { code: status } }); return; }
  if (kind === 'about') { answer(p.requestId, 200, { user: { emailAddress: 'tester@example.com', displayName: 'Tester' } }); return; }
  if (kind === 'list') { answer(p.requestId, 200, { files: drive.file ? [{ id: drive.file.id, name: FILE, modifiedTime: drive.file.modifiedTime, appProperties: drive.file.appProperties }] : [] }); return; }
  if (kind === 'meta') {
    entry.meta = JSON.parse(raw);
    const props = { ...drive.file.appProperties };
    for (const [k, v] of Object.entries(entry.meta.appProperties || {})) { if (v === null) delete props[k]; else props[k] = v; }
    drive.file.appProperties = props;
    drive.file.modifiedTime = stampRev(); // assume the worst: a metadata change moves the revision
    answer(p.requestId, 200, { id: drive.file.id, modifiedTime: drive.file.modifiedTime });
    return;
  }
  if (kind === 'read') { answer(p.requestId, drive.file ? 200 : 404, drive.file ? drive.file.content : {}); return; }
  // The multipart create carries the metadata part first and the document second.
  entry.body = JSON.parse(kind === 'update' ? raw : raw.split('\r\n\r\n')[2].split('\r\n--')[0]);
  if (kind === 'create') entry.meta = JSON.parse(raw.split('\r\n\r\n')[1].split('\r\n--')[0]);
  if (kind === 'create') drive.file = null;
  putFile(entry.body, kind === 'create' ? (entry.meta.appProperties || {}) : undefined);
  entry.raw = raw;
  answer(p.requestId, 200, { id: drive.file.id, modifiedTime: drive.file.modifiedTime });
});
await send('Network.enable');
await send('Network.setBypassServiceWorker', { bypass: true });
await send('Fetch.enable', { patterns: [{ urlPattern: '*www.googleapis.com*' }, { urlPattern: '*coinbase.com*' }] });
// localStorage 'test-grant' decides what Google answers: 'refuse' declines a silent grant.
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  window.__grants = [];
  window.google = { accounts: { oauth2: {
    initTokenClient: cfg => ({ callback: cfg.callback, error_callback: null,
      requestAccessToken(opts) {
        window.__grants.push(opts);
        const refuse = localStorage.getItem('test-grant') === 'refuse' && opts.prompt === '';
        setTimeout(() => this.callback(refuse ? { error: 'interaction_required' } : { access_token: 'token' + window.__grants.length, expires_in: 3600 }), 20);
      } }),
    revoke() {},
  } } };` });

// ── driving the app ──────────────────────────────────────────────────────────
const tx = (id, o = {}) => ({ id, date: '2024-01-01', datetimeUtc: '2024-01-01T12:00:00.000Z', sequence: 0, type: 'Buy', wallet: 'Kraken', wallet2: '',
  amount: '0.1', price: '40000', fee: '', totalUsd: '4000', notes: '', txhash: '', excludeStats: false, ...o });
const wallets = (o = {}) => [{ id: 'w1', name: 'Kraken', type: 'Exchange', address: '', ...o }];
const OLD = '2026-01-01T00:00:00.000Z', NEW = '2026-02-01T00:00:00.000Z', FUTURE = '2099-01-01T00:00:00.000Z';
const remoteDoc = (ids, lastModified, o = {}) => ({ transactions: ids.map(i => tx(i)), wallets: wallets(), settings: {}, vault: null, lastModified, ...o });

const waitFor = async (js, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await evaluate(js).catch(() => null); // a navigation can be in progress
    if (v || Date.now() > end) return v;
    await wait(60);
  }
};
const navigate = async (path, ready) => { await send('Page.navigate', { url: `http://localhost:${PORT}/${path}` }); await waitFor(ready); };
// Each scenario starts from a plain same-origin page, so the previous app instance is gone (and
// its page-hide push with it) before storage and the fake Drive are replaced.
const boot = async ({ local = {}, file = null, fileProps = {}, seen = false, dirty = false, enabled = true, grant = 'allow', fail = null, hash = 'wallets' }) => {
  await navigate('version.json', `return location.pathname === '/version.json' && document.readyState === 'complete';`);
  await wait(100);
  Object.assign(drive, { file: null, log: [], fail });
  const mtime = file ? putFile(file, fileProps) : null;
  const store = {
    'btc-wallets': JSON.stringify(wallets()), 'btc-tx-v2': '[]', 'btc-sync-user': JSON.stringify({ email: 'tester@example.com', name: 'Tester' }), 'test-grant': grant,
    ...(enabled ? { 'btc-sync-enabled': 'true' } : {}),
    ...(seen ? { 'btc-drive-seen-mtime': seen === true ? mtime : seen } : {}),
    ...(dirty ? { 'btc-pending-push': '1' } : {}), ...local,
  };
  await evaluate(`localStorage.clear(); sessionStorage.clear(); const s = ${JSON.stringify(store)}; for(const k in s) localStorage.setItem(k, s[k]); return 1;`);
  await navigate(`${PAGE}#${hash}`, `return !!document.querySelector('.page-title');`);
};
const localData = (ids, lastModified) => ({ 'btc-tx-v2': JSON.stringify(ids.map(i => tx(i))), 'btc-last-modified': lastModified });
const state = () => evaluate(`const g = k => localStorage.getItem(k);
  return { ids: JSON.parse(g('btc-tx-v2') || '[]').map(t => t.id).join(), mod: g('btc-last-modified'), pending: g('btc-pending-push'), seen: g('btc-drive-seen-mtime'),
    enabled: g('btc-sync-enabled'), snapshot: JSON.parse(g('btc-presync-backup') || 'null')?.transactions?.map(t => t.id).join() ?? null,
    archived: !!JSON.parse(g('btc-wallets'))[0]?.archived, toast: document.querySelector('.toast')?.textContent || '',
    dialog: document.querySelector('.modal[role=dialog] .modal-title')?.textContent || '', grants: window.__grants };`);
const until = async (cond, ms = 8000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await wait(50); return cond(); };
const saw = kind => () => drive.log.some(r => r.kind === kind);
const settle = () => wait(500); // after the last expected request: time for an unexpected one
const click = re => evaluate(`const b = [...document.querySelectorAll('button')].find(x => ${re}.test(x.textContent.trim())); if(!b) return false; b.click(); return true;`);
const archive = () => evaluate(`const b = document.querySelector('button[aria-label="Archive wallet"], button[aria-label="Unarchive wallet"], button[aria-label="Restore wallet"]'); if(!b) return false; b.click(); return true;`);
const brief = s => JSON.stringify({ ...s, log: drive.log.map(r => r.kind).join() });
const idsOf = doc => (doc?.transactions || []).map(t => t.id).join();

// ── launch ───────────────────────────────────────────────────────────────────
console.log('\n[launch: pull before push]');
{
  await boot({ local: localData(['a'], OLD), file: remoteDoc(['a', 'b'], NEW), seen: 'an older revision' });
  await until(saw('read')); await settle();
  let s = await state();
  check('a clean device takes the newer Drive copy without writing', s.ids === 'a,b' && s.mod === NEW && writes().length === 0, brief(s));
  check('what it replaced is kept as a recovery snapshot', s.snapshot === 'a', brief(s));
  check('the revision it now matches is recorded', s.seen === drive.file.modifiedTime && !s.pending, brief(s));
  check('the silent grant names the account last synced with', s.grants[0]?.prompt === '' && s.grants[0]?.login_hint === 'tester@example.com', JSON.stringify(s.grants));

  await boot({ local: localData(['a', 'mine'], OLD), file: remoteDoc(['a'], FUTURE), seen: true, dirty: true });
  await until(() => writes().length > 0); await settle();
  s = await state();
  check('an unsynced edit is sent when Drive has not moved, even if Drive carries a later clock', idsOf(drive.file.content) === 'a,mine' && s.ids === 'a,mine' && !s.pending, brief(s));
  check('the launch read Drive before writing to it', drive.log.findIndex(r => r.kind === 'read') < drive.log.findIndex(r => r.kind === 'update') && saw('read')(), brief(s));

  await boot({ local: localData(['a', 'mine'], NEW), file: remoteDoc(['a', 'mine'], NEW), seen: 'before my own push', dirty: true });
  await until(saw('read')); await settle();
  s = await state();
  check('our own push that landed unseen is adopted: no dialog, no second write', !s.dialog && !s.pending && s.seen === drive.file.modifiedTime && writes().length === 0, brief(s));

  await boot({ local: localData(['a'], OLD), dirty: true });
  await until(saw('create')); await settle();
  s = await state();
  check('with no Drive file, an unsynced edit creates one in the app folder', idsOf(drive.file?.content) === 'a' && !s.pending
    && JSON.stringify(writes()[0]?.meta) === JSON.stringify({ name: FILE, parents: ['appDataFolder'] }), brief(s));
}

console.log('\n[launch: conflict]');
{
  const conflict = { local: localData(['a', 'mine'], NEW), file: remoteDoc(['a', 'theirs'], NEW.replace('02-01', '02-02')), dirty: true };
  await boot({ ...conflict, seen: 'an older revision' });
  await waitFor(`return !!document.querySelector('.modal[role=dialog]');`); await settle();
  let s = await state();
  check('edits on both sides ask, and nothing is written or replaced meanwhile', s.dialog === 'Sync Conflict' && writes().length === 0 && s.ids === 'a,mine' && !!s.pending, brief(s));
  await click('/^Keep this device$/');
  await until(() => writes().length > 0); await settle();
  s = await state();
  check('"Keep this device" overwrites Drive and clears the marker', idsOf(drive.file.content) === 'a,mine' && s.ids === 'a,mine' && !s.pending && s.seen === drive.file.modifiedTime, brief(s));

  await boot({ ...conflict }); // no recorded revision: can't tell whether Drive moved
  await waitFor(`return !!document.querySelector('.modal[role=dialog]');`); await settle();
  s = await state();
  check('an unsynced edit with no recorded revision also asks', s.dialog === 'Sync Conflict' && writes().length === 0, brief(s));
  await click('/^Use Google Drive copy$/'); await settle();
  s = await state();
  check('"Use Google Drive copy" replaces local, keeps a snapshot and writes nothing', s.ids === 'a,theirs' && s.snapshot === 'a,mine' && !s.pending && writes().length === 0, brief(s));

  await boot({ local: { ...localData(['a'], NEW), 'btc-wallets': JSON.stringify(wallets({ reportedBalance: { sats: 5, at: OLD } })) }, file: remoteDoc(['a'], FUTURE), dirty: true });
  await waitFor(`return !!document.querySelector('.modal[role=dialog]');`);
  check('a difference only inside a wallet is named, not reported as "no differences"', await evaluate(`const t = document.querySelector('.modal[role=dialog]')?.textContent || '';
    return /Wallet details/.test(t) && !/No differences detected/.test(t);`));
}

console.log('\n[launch: Drive errors are not "no file"]');
for (const [name, kind, status] of [['the file search answers 503', 'list', 503], ['the file search answers 403', 'list', 403], ['reading the file answers 500', 'read', 500]]) {
  await boot({ local: localData(['a', 'mine'], NEW), file: remoteDoc(['a'], OLD), seen: true, dirty: true, fail: k => k === kind ? status : 0 });
  await until(saw(kind)); await settle();
  const s = await state();
  check(`${name}: nothing written, the edit stays marked unsynced`, writes().length === 0 && s.ids === 'a,mine' && !!s.pending && idsOf(drive.file.content) === 'a', brief(s));
}

console.log('\n[launch: silent grant refused]');
{
  await boot({ local: localData(['a'], OLD), file: remoteDoc(['a', 'b'], NEW), seen: true, grant: 'refuse' });
  await waitFor(`return window.__grants.length > 0;`); await settle();
  check('no Drive request is made without a token', drive.log.length === 0, brief(await state()));
  check('an edit is saved here and marked unsynced', await archive()); await wait(1900);
  const s = await state();
  check('…and still not sent', s.archived && !!s.pending && s.mod > OLD && drive.log.length === 0, brief(s));
}

// ── interactive sign-in ──────────────────────────────────────────────────────
console.log('\n[sign in]');
{
  const signIn = async o => { await boot({ enabled: false, hash: 'settings', ...o }); await waitFor(`return [...document.querySelectorAll('button')].some(b => /Sign in with Google/.test(b.textContent));`); return click('/^Sign in with Google$/'); };
  check('the sign-in button is there', await signIn({ local: { 'btc-wallets': '[]' }, file: remoteDoc(['a', 'b'], NEW) }));
  await until(saw('read')); await settle();
  let s = await state();
  check('a fresh device restores from Drive and writes nothing', s.ids === 'a,b' && s.enabled === 'true' && writes().length === 0, brief(s));

  await signIn({ local: localData(['a'], OLD) });
  await until(saw('create')); await settle();
  check('the first device creates the Drive file', idsOf(drive.file?.content) === 'a', brief(await state()));

  await signIn({ local: { 'btc-last-modified': NEW, 'btc-wallets': '[]' }, file: remoteDoc(['a'], OLD), seen: 'an older revision', dirty: true });
  await waitFor(`return !!document.querySelector('.modal[role=dialog]');`); await settle();
  s = await state();
  check('data deliberately reset while signed out is not silently restored', s.dialog === 'Sync Conflict' && s.ids === '' && writes().length === 0, brief(s));

  await signIn({ local: localData(['a'], NEW), file: remoteDoc(['b'], OLD), fail: k => k === 'list' ? 429 : 0 });
  await until(saw('list')); await waitFor(`return /Nothing was changed/.test(document.querySelector('.toast')?.textContent || '');`);
  s = await state();
  check('a Drive error stops sign-in, says so and changes nothing', /Nothing was changed/.test(s.toast) && writes().length === 0 && s.ids === 'a' && s.enabled === null, brief(s));
}

// ── edits while connected ────────────────────────────────────────────────────
console.log('\n[pushing edits]');
{
  const connected = async (o = {}) => { await boot({ local: localData(['a'], NEW), file: remoteDoc(['a'], NEW), seen: true, ...o }); await until(saw('read')); await settle(); drive.log.length = 0; };
  await connected();
  await archive();
  check('an edit is marked unsynced at once', !!(await state()).pending);
  await until(() => writes().length > 0); await settle();
  let s = await state();
  check('it reaches Drive once, with the local stamp', writes().length === 1 && drive.file.content.wallets[0].archived === true && drive.file.content.lastModified === s.mod && !s.pending && s.seen === drive.file.modifiedTime, brief(s));

  await connected();
  putFile(remoteDoc(['a', 'theirs'], FUTURE)); // another device writes while this one is open
  await archive();
  await waitFor(`return /changed on another device/.test(document.querySelector('.toast')?.textContent || '');`); await wait(2500);
  s = await state();
  check('a push onto another device\'s write is refused and not retried', writes().length === 0 && idsOf(drive.file.content) === 'a,theirs' && s.archived && !!s.pending, brief(s));

  await connected();
  let failures = 1;
  drive.fail = k => k === 'update' && failures-- > 0 ? 500 : 0;
  await archive();
  await until(() => writes().length >= 2, 9000); await settle();
  s = await state();
  check('a failed push is retried and lands', writes().length === 2 && drive.file.content.wallets[0].archived === true && !s.pending, brief(s));

  await connected();
  let rejected = false;
  drive.fail = (k, e) => { if (k === 'list' && !rejected) { rejected = e.auth; return 401; } return 0; };
  await archive();
  await until(() => writes().length > 0); await settle();
  s = await state();
  check('a rejected token is renewed silently and the push goes through', !!rejected && writes()[0]?.auth !== rejected && !s.pending && s.grants.length === 2 && s.grants[1].prompt === '', brief(s));

  await connected();
  await archive();
  await evaluate(`window.dispatchEvent(new Event('pagehide')); return 1;`);
  await until(() => writes().length > 0, 1000);
  check('leaving the page sends the edit immediately, without a search first', drive.log[0]?.kind === 'update' && drive.file.content.wallets[0].archived === true, brief(await state()));
}

console.log('\n[disconnect]');
{
  await boot({ local: localData(['a'], NEW), file: remoteDoc(['a'], NEW), seen: true, hash: 'settings' });
  await until(saw('read')); await waitFor(`return [...document.querySelectorAll('button')].some(b => /^Disconnect$/.test(b.textContent.trim()));`);
  await settle();
  await evaluate(`GDriveSync.tokenExpiry = 1; localStorage.setItem('btc-pending-push', 'x'); return 1;`); // the hour has passed
  const before = await state();
  await click('/^Disconnect$/'); await settle();
  const s = await state();
  check('Disconnect works after the token has lapsed', s.enabled === null && await evaluate(`return !GDriveSync.hasSession() && !sessionStorage.getItem('btc-gtoken') && !localStorage.getItem('btc-gdrive-fileid');`), brief(s));
  check('it keeps the seen revision and the unsynced marker, so reconnecting can detect a conflict', s.seen === before.seen && !!s.seen && s.pending === 'x', brief(s));
}

// ── end-to-end encryption of the Drive copy ──────────────────────────────────
console.log('\n[encrypted sync]');
{
  const PASS = 'correct horse battery';
  const setInput = (sel, value) => evaluate(`const el = document.querySelector(${JSON.stringify(sel)}); if(!el) return false;
    const proto = el.type === 'checkbox' ? 'checked' : 'value';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, proto).set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.type === 'checkbox' ? 'click' : 'input', { bubbles: true })); return true;`);
  const encState = () => evaluate(`return document.querySelector('[data-sync-encryption]')?.dataset.syncEncryption || '';`);
  const storedKey = () => evaluate(`return JSON.parse(localStorage.getItem('btc-sync-key') || 'null');`);
  const open = async () => C.decryptSyncPayload(drive.file.content, await storedKey());

  // Turning it on
  await boot({ local: localData(['a', 'b'], NEW), file: remoteDoc(['a', 'b'], NEW), seen: true, hash: 'settings' });
  await until(saw('read')); await waitFor(`return !!document.querySelector('[data-sync-encryption="off"]');`); await settle();
  drive.log.length = 0;
  await click('/^Encrypt…$/');
  await waitFor(`return !!document.getElementById('sync-new-pass');`);
  await setInput('#sync-new-pass', PASS); await setInput('#sync-new-pass2', PASS);
  await evaluate(`document.querySelector('[data-sync-encryption] input[type=checkbox]').click(); return 1;`);
  await click('/^Encrypt Drive copy$/');
  await until(() => drive.log.some(r => r.kind === 'meta'), 15000); await settle();
  let s = await state();
  const written = writes()[0];
  check('turning encryption on rewrites Drive as an envelope with no plaintext in it',
    C.isSyncEnvelope(drive.file.content) && !/"a"|"b"|Kraken|lastModified/.test(written?.raw || 'x'), brief(s));
  check('…marks the file encrypted, keeps the key here and records the revision',
    drive.file.appProperties.enc === '1' && !!(await storedKey()) && s.seen === drive.file.modifiedTime && !s.pending && (await encState()) === 'on', brief(s));
  check('…and the envelope opens with the key to the same data', idsOf(await open()) === 'a,b');
  await evaluate(`location.hash = '#wallets'; return 1;`); await wait(300); drive.log.length = 0;
  await archive();
  await until(() => writes().length > 0); await settle();
  check('later edits are pushed encrypted too', C.isSyncEnvelope(drive.file.content) && (await open()).wallets[0].archived === true
    && !drive.log.some(r => r.kind === 'meta'), brief(await state()));

  // A device without the key
  const key = await C.makeSyncKey(PASS, { iterations: 1000 });
  const sealed = async doc => C.encryptSyncPayload(doc, key);
  await boot({ local: localData(['a', 'mine'], NEW), file: await sealed(remoteDoc(['a', 'theirs'], NEW)), fileProps: { enc: '1' }, seen: true, dirty: true, hash: 'settings' });
  await until(saw('read')); await waitFor(`return !!document.querySelector('[data-sync-encryption="locked"]');`); await settle();
  s = await state();
  check('a device without the key writes nothing, keeps its data and its unsynced marker, and asks for the passphrase',
    writes().length === 0 && s.ids === 'a,mine' && !!s.pending && (await encState()) === 'locked', brief(s));
  await evaluate(`location.hash = '#wallets'; return 1;`); await wait(300);
  await archive(); await wait(2200);
  check('…an edit made while locked is kept here and not pushed', writes().length === 0 && (await state()).archived, brief(await state()));
  await evaluate(`location.hash = '#settings'; return 1;`); await waitFor(`return !!document.getElementById('sync-unlock-pass');`);
  await click('/^Force Push$/'); await waitFor(`return !!document.querySelector('.modal[role=dialog]');`);
  await click('/^Overwrite Drive$/'); await settle(); await settle();
  check('…even Force Push cannot replace the encrypted copy with a plain one', writes().length === 0 && C.isSyncEnvelope(drive.file.content), brief(await state()));
  await setInput('#sync-unlock-pass', 'not it'); await click('/^Unlock$/');
  await waitFor(`return /does not open/.test(document.querySelector('.toast')?.textContent || '');`, 15000);
  check('a wrong passphrase is refused and nothing is stored', !(await storedKey()) && writes().length === 0);
  await setInput('#sync-unlock-pass', PASS); await click('/^Unlock$/');
  await until(() => writes().length > 0, 20000); await settle();   // reload → launch reconcile with the key
  s = await state();
  check('the right passphrase unlocks: after the reload the unsynced edit is sent, encrypted', C.isSyncEnvelope(drive.file.content)
    && idsOf(await C.decryptSyncPayload(drive.file.content, key)) === 'a,mine' && !s.pending && !!(await storedKey()), brief(s));

  // Another device turns encryption on while this one is open
  await boot({ local: localData(['a'], NEW), file: remoteDoc(['a'], NEW), seen: true });
  await until(saw('read')); await settle(); drive.log.length = 0;
  putFile(await sealed(remoteDoc(['a', 'theirs'], FUTURE)), { enc: '1' });
  await archive();
  await waitFor(`return /encrypted/.test(document.querySelector('.toast')?.textContent || '');`); await settle();
  s = await state();
  check('a push onto a copy another device just encrypted is refused, never written in the clear', writes().length === 0 && C.isSyncEnvelope(drive.file.content) && !!s.pending, brief(s));

  // Another device turned it off
  await boot({ local: { ...localData(['a'], OLD), 'btc-sync-key': JSON.stringify(key) }, file: remoteDoc(['a', 'b'], NEW), seen: 'an older revision' });
  await until(saw('read')); await settle();
  s = await state();
  check('a device with the key follows a Drive copy that is plain again: key dropped, data taken', !(await storedKey()) && s.ids === 'a,b' && writes().length === 0, brief(s));

  // Turning it off here
  await boot({ local: { ...localData(['a'], NEW), 'btc-sync-key': JSON.stringify(key) }, file: await sealed(remoteDoc(['a'], NEW)), fileProps: { enc: '1' }, seen: true, hash: 'settings' });
  await until(saw('read')); await waitFor(`return !!document.querySelector('[data-sync-encryption="on"]');`); await settle();
  drive.log.length = 0;
  await click('/^Turn off…$/'); await waitFor(`return !!document.querySelector('.modal[role=dialog]');`);
  await click('/^Stop encrypting$/');
  await until(() => drive.log.some(r => r.kind === 'meta')); await settle();
  s = await state();
  check('turning it off writes the plain payload, clears the flag and forgets the key',
    idsOf(drive.file.content) === 'a' && !drive.file.appProperties.enc && !(await storedKey()) && s.seen === drive.file.modifiedTime && (await encState()) === 'off', brief(s));
}

// Errors the app logs for the failures injected above are expected; an uncaught one is not.
const uncaught = errors.filter(e => /^UNCAUGHT/.test(e));
check('nothing was thrown uncaught', uncaught.length === 0, uncaught.join(' | '));

const failed = report();
close();
process.exit(failed ? 1 : 0);
