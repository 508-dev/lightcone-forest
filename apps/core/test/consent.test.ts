// Terms and privacy consent records (#32 follow-up). Invented data only; loopback fake mail only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { Browser, field } from './ui-helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { saveMailSettings } from '../src/mail/settings.ts';
import { SignupFieldError, signUpAccount } from '../src/signup/accounts.ts';
import { saveLegalSettings, loadLegalSettings, isConsentActive, LegalSettingsError } from '../src/legal/settings.ts';
import { acceptCurrentLegal, recordConsents } from '../src/legal/consent.ts';
import { activeLegalDocuments } from '../src/legal/settings.ts';
import { consentCounts } from '../src/console/queries.ts';
import { readZip } from '../src/archive/zip.ts';
import { MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';
import { hashToken } from '../src/tokens.ts';
import { issueFirstRunToken } from '../src/first-run.ts';
import * as adminApi from '../src/admin.ts';
import { legalEnvWarning } from '../src/legal/settings.ts';

const PASSWORD = 'a synthetic consent password';
const ZIP_LIMITS = { maxZipBytes: MAX_IMPORT_ZIP_BYTES, maxEntries: 5000, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };
let smtp: FakeSmtp;
let seq = 0;

before(async () => {
  smtp = new FakeSmtp();
  await smtp.listen();
});
after(async () => { if (smtp) await smtp.close(); });

async function configureMail(t: TestDb): Promise<void> {
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false,
    globalHourlyLimit: '100',
  }, null, {});
}

async function setSignup(t: TestDb, mode: 'open' | 'waitlist' | 'closed'): Promise<void> {
  await sql`insert into instance_setting(key, value) values ('feature.signup', ${JSON.stringify(mode)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
}

async function makeAccount(t: TestDb, name: string, opts: { admin?: boolean; email?: string; accept?: boolean } = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, `reader-${++seq}`);
  const email = opts.email ?? `consent-user-${++seq}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD, { accept: opts.accept });
  if (typeof result === 'string') throw new Error(result);
  if (opts.admin) await sql`update app_user set is_admin = true where id = ${ws.userId}`.execute(t.systemDb);
  return { ...ws, email, session: result.session, sessionToken: result.token, auth };
}

function appFor(t: TestDb) {
  const config = readConfig();
  return createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
}

function browserFor(app: ReturnType<typeof appFor>, token?: string): Browser {
  const browser = new Browser(app, readConfig().publicBaseUrl);
  if (token) browser.cookies.set('lf_session', token);
  return browser;
}

const LEGAL_V1 = {
  termsVersion: '2027-01-15', termsUrl: 'https://terms.example.test/',
  privacyVersion: '2027-01-15', privacyUrl: 'https://privacy.example.test/',
};
const LEGAL_V2 = {
  termsVersion: '2027-02-01', termsUrl: 'https://terms.example.test/v2/',
  privacyVersion: '2027-02-01', privacyUrl: 'https://privacy.example.test/v2/',
};

async function consentRows(t: TestDb, userId: string) {
  return (await sql<{ document: string; version: string; accepted_at: Date }>`
    select document, version, accepted_at from consent_record where user_id = ${userId} order by document, version
  `.execute(t.systemDb)).rows;
}

function consentFields(body: string) {
  return { terms_version: field(body, 'terms_version'), privacy_version: field(body, 'privacy_version') };
}

function zipConsent(zip: Buffer) {
  const files = readZip(zip, ZIP_LIMITS);
  assert.ok(files.has('consent.json'), 'export includes consent.json');
  return JSON.parse(files.get('consent.json')!.toString('utf8')) as {
    records: Array<{ document: string; version: string; acceptedAt: string }>;
  };
}

test('signup requires acceptance on the server and stores both document versions; no configured versions means no UI and no records', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await configureMail(t);
    const admin = await makeAccount(t, 'Consent signup admin', { admin: true });
    await setSignup(t, 'open');
    const app = appFor(t);

    // Unconfigured: no checkbox and no record.
    const openBrowser = browserFor(app, undefined);
    openBrowser.address = '203.0.113.10';
    const plain = await openBrowser.get('/signup');
    assert.doesNotMatch(plain, /id="legal"|name="accept"/);
    const plainEmail = `plain-signup-${++seq}@example.test`;
    const plainCsrf = field(plain, 'csrf');
    const plainPost = await openBrowser.post('/signup', { email: plainEmail, password: PASSWORD }, plainCsrf);
    assert.equal(plainPost.status, 303);
    const plainUser = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${plainEmail}`.execute(t.systemDb)).rows[0]!;
    assert.equal((await consentRows(t, plainUser.user_id)).length, 0, 'nothing is recorded when consent is off');

    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);
    const legalBrowser = browserFor(app, undefined);
    legalBrowser.address = '203.0.113.11';
    const page = await legalBrowser.get('/signup');
    assert.match(page, /href="https:\/\/terms\.example\.test\/"/);
    assert.match(page, /href="https:\/\/privacy\.example\.test\/"/);
    assert.match(page, /terms of use/);
    assert.match(page, /privacy policy/);
    assert.match(page, /2027-01-15/);
    assert.match(page, /name="accept"[^>]*required/);
    assert.match(page, /name="terms_version" value="2027-01-15"/);
    assert.match(page, /name="privacy_version" value="2027-01-15"/);
    const csrf = field(page, 'csrf');

    const refusedEmail = `refused-signup-${++seq}@example.test`;
    const refused = await legalBrowser.post('/signup', { email: refusedEmail, password: PASSWORD, ...consentFields(page) }, csrf);
    assert.equal(refused.status, 200);
    assert.match(await refused.text(), /Please accept the terms and privacy policy/);
    assert.equal((await sql`select 1 from login_identity where normalized_email = ${refusedEmail}`.execute(t.systemDb)).rows.length, 0);
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from consent_record`.execute(t.systemDb)).rows[0]!.n, 0);
    await assert.rejects(
      signUpAccount(t.systemDb, { email: `direct-refused-${++seq}@example.test`, password: PASSWORD, env: {} }),
      error => error instanceof SignupFieldError && error.field === 'accept',
    );

    const acceptedEmail = `accepted-signup-${++seq}@example.test`;
    const accepted = await legalBrowser.post('/signup', { email: acceptedEmail, password: PASSWORD, accept: '1', ...consentFields(page) }, csrf);
    assert.equal(accepted.status, 303);
    const created = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${acceptedEmail}`.execute(t.systemDb)).rows[0]!;
    const rows = await consentRows(t, created.user_id);
    assert.deepEqual(rows.map(row => [row.document, row.version]), [['privacy', '2027-01-15'], ['terms', '2027-01-15']]);
    assert.equal(rows[0]!.accepted_at.getTime(), rows[1]!.accepted_at.getTime(), 'both records share one acceptance time');
    const columns = (await sql<{ column_name: string }>`
      select column_name from information_schema.columns where table_schema='lf' and table_name='consent_record' order by column_name
    `.execute(t.systemDb)).rows.map(row => row.column_name);
    assert.deepEqual(columns, ['accepted_at', 'document', 'id', 'user_id', 'version'], 'no IP address or user agent is stored');

    // An invitation uses the same signup page and server check, and stores the records too.
    const inviteEmail = `invited-consent-${++seq}@example.test`;
    const token = `invite-consent-${randomBytes(12).toString('hex')}`;
    const entryId = randomUUID();
    await sql`insert into waitlist_entry(id, email, removal_nonce, removal_token_hash, confirmed_at, created_at, updated_at)
      values (${entryId}, ${inviteEmail}, ${randomUUID()}, ${hashToken(`remove-${token}`)}, now(), now(), now())`.execute(t.systemDb);
    await sql`insert into setup_token(waitlist_entry_id, token_hash, purpose, expires_at, created_at)
      values (${entryId}, ${hashToken(token)}, 'waitlist_invite', now() + interval '7 days', now())`.execute(t.systemDb);
    const inviteBrowser = browserFor(app, undefined);
    inviteBrowser.address = '203.0.113.12';
    const invitePage = await inviteBrowser.get(`/signup?invite=${encodeURIComponent(token)}`);
    assert.match(invitePage, /https:\/\/terms\.example\.test\//);
    assert.match(invitePage, /name="accept"[^>]*required/);
    assert.match(invitePage, /name="terms_version" value="2027-01-15"/);
    const inviteCsrf = field(invitePage, 'csrf');
    const inviteRefused = await inviteBrowser.post('/signup', { email: inviteEmail, password: PASSWORD, invite: token, ...consentFields(invitePage) }, inviteCsrf);
    assert.equal(inviteRefused.status, 200);
    assert.equal((await sql`select 1 from login_identity where normalized_email = ${inviteEmail}`.execute(t.systemDb)).rows.length, 0);
    const inviteAccepted = await inviteBrowser.post('/signup', { email: inviteEmail, password: PASSWORD, invite: token, accept: '1', ...consentFields(invitePage) }, inviteCsrf);
    assert.equal(inviteAccepted.status, 303);
    const invited = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${inviteEmail}`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual((await consentRows(t, invited.user_id)).map(row => [row.document, row.version]), [['privacy', '2027-01-15'], ['terms', '2027-01-15']]);
  } finally {
    await teardownTestDb(t);
  }
});

test('first-run setup and an invited setup link require acceptance and record both versions', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await saveLegalSettings(t.systemDb, LEGAL_V1, null);
    const app = appFor(t);
    const token = (await issueFirstRunToken(t.systemDb))!;
    const browser = browserFor(app);
    const page = await browser.get(`/setup?token=${encodeURIComponent(token)}`);
    assert.match(page, /https:\/\/terms\.example\.test\//);
    assert.match(page, /https:\/\/privacy\.example\.test\//);
    assert.match(page, /name="accept"[^>]*required/);
    assert.match(page, /name="terms_version" value="2027-01-15"/);
    assert.match(page, /name="privacy_version" value="2027-01-15"/);
    const csrf = field(page, 'csrf');
    const values = { workspace: 'Consent setup', email: 'first-admin@example.test', password: PASSWORD, timezone: 'UTC' };
    const refused = await browser.post('/setup', { ...values, token, ...consentFields(page) }, csrf);
    assert.equal(refused.status, 303);
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from app_user`.execute(t.systemDb)).rows[0]!.n, 0, 'no account without acceptance');
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from consent_record`.execute(t.systemDb)).rows[0]!.n, 0);
    const settled = await browser.get(`/setup?token=${encodeURIComponent(token)}`);
    assert.match(settled, /Please accept the terms and privacy policy/);
    const created = await browser.post('/setup', { ...values, token, accept: '1', ...consentFields(settled) }, field(settled, 'csrf'));
    assert.equal(created.status, 303);
    assert.equal(created.headers.get('location'), '/today');
    const admin = (await sql<{ id: string }>`select id from app_user where is_admin`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual((await consentRows(t, admin.id)).map(row => [row.document, row.version]), [['privacy', '2027-01-15'], ['terms', '2027-01-15']]);

    // A CLI-invited account sets its password through /setup/:token and must accept there too.
    const ws = await createWorkspaceUser(t.systemDb, 'Consent invited workspace', 'consent-invited');
    const inviteEmail = `setup-invite-${++seq}@example.test`;
    const setupToken = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, inviteEmail));
    const invitedUser = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${inviteEmail}`.execute(t.systemDb)).rows[0]!;
    const invitedBrowser = browserFor(app);
    const invitePage = await invitedBrowser.get(`/setup/${setupToken}`);
    assert.match(invitePage, /https:\/\/terms\.example\.test\//);
    assert.match(invitePage, /name="accept"[^>]*required/);
    assert.match(invitePage, /name="terms_version" value="2027-01-15"/);
    const inviteCsrf = field(invitePage, 'csrf');
    const refusedInvite = await invitedBrowser.post(`/setup/${setupToken}`, { password: PASSWORD, ...consentFields(invitePage) }, inviteCsrf);
    assert.equal(refusedInvite.status, 303);
    assert.ok(await createLoginAuth(t.systemDb).setupInfo(setupToken), 'the link stays usable');
    assert.equal((await consentRows(t, invitedUser.user_id)).length, 0);
    const settledInvite = await invitedBrowser.get(`/setup/${setupToken}`);
    assert.match(settledInvite, /Please accept the terms and privacy policy/);
    const acceptedInvite = await invitedBrowser.post(`/setup/${setupToken}`, { password: PASSWORD, accept: '1', ...consentFields(settledInvite) }, field(settledInvite, 'csrf'));
    assert.equal(acceptedInvite.status, 303);
    assert.equal(acceptedInvite.headers.get('location'), '/today');
    assert.deepEqual((await consentRows(t, invitedUser.user_id)).map(row => [row.document, row.version]), [['privacy', '2027-01-15'], ['terms', '2027-01-15']]);
  } finally {
    await teardownTestDb(t);
  }
});

test('a version bump blocks a reader, keeps export, deletion, sign-out and documents reachable, and acceptance clears it; admins see the notice without the block', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await configureMail(t);
    const admin = await makeAccount(t, 'Consent bump admin', { admin: true });
    const reader = await makeAccount(t, 'Consent bump reader');
    const doomed = await makeAccount(t, 'Consent deletion reader');
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);
    await acceptCurrentLegal(t.systemDb, reader.userId);
    await acceptCurrentLegal(t.systemDb, doomed.userId);
    await saveLegalSettings(t.systemDb, LEGAL_V2, admin.userId);

    const app = appFor(t);
    const readerBrowser = browserFor(app, reader.sessionToken);
    const blocked = await readerBrowser.request('/today');
    assert.equal(blocked.status, 200);
    const notice = await blocked.text();
    assert.match(notice, /Accept and continue/);
    assert.match(notice, /2027-02-01/);
    assert.match(notice, /2027-01-15/);
    assert.match(notice, /href="https:\/\/terms\.example\.test\/v2\/"/);
    assert.match(notice, /href="https:\/\/privacy\.example\.test\/v2\/"/);
    assert.match(notice, /name="terms_version" value="2027-02-01"/);
    assert.match(notice, /name="privacy_version" value="2027-02-01"/);
    assert.match(notice, /href="\/settings\/export"/);
    assert.match(notice, /href="\/settings\/account\/delete"/);
    assert.doesNotMatch(notice, /href="\/editions"/, 'the app navigation is not rendered on the notice');

    // A blocked reader's POST is refused with 403 and creates nothing.
    const blockedPost = await readerBrowser.post('/sources/add', { choice: '0', folder: '' }, field(notice, 'csrf'));
    assert.equal(blockedPost.status, 403);
    assert.match(await blockedPost.text(), /Accept and continue/);
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from source where owner_workspace_id = ${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n, 0);

    // Export still works while blocked and includes the older accepted versions.
    const exported = await readerBrowser.request('/settings/export');
    assert.equal(exported.status, 200);
    const before = zipConsent(Buffer.from(await exported.arrayBuffer()));
    assert.deepEqual(before.records.map(row => [row.document, row.version]), [['privacy', '2027-01-15'], ['terms', '2027-01-15']]);

    // The delete page is reachable too.
    const deletePageResponse = await readerBrowser.request('/settings/account/delete');
    assert.equal(deletePageResponse.status, 200);
    assert.match(await deletePageResponse.text(), /Delete your account\?/);

    // Signing out works from the notice (POST /logout).
    const signout = await readerBrowser.post('/logout', {}, field(notice, 'csrf'));
    assert.equal(signout.status, 303);
    assert.match(signout.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await readerBrowser.request('/today')).status, 303);

    // Sign back in; accepting records the new versions and clears the notice.
    const signedIn = await createLoginAuth(t.systemDb).login(reader.email, PASSWORD);
    assert.ok(signedIn);
    const acceptedBrowser = browserFor(app, signedIn.token);
    const noticeAgain = await acceptedBrowser.get('/today');
    assert.match(noticeAgain, /Accept and continue/);
    const acceptCsrf = field(noticeAgain, 'csrf');
    const accepted = await acceptedBrowser.post('/consent', { ...consentFields(noticeAgain) }, acceptCsrf);
    assert.equal(accepted.status, 303);
    assert.equal(accepted.headers.get('location'), '/today');
    const afterAccept = await acceptedBrowser.get('/today');
    assert.doesNotMatch(afterAccept, /Accept and continue/);
    assert.match(afterAccept, /href="\/editions"/, 'the app is reachable again');
    const allRows = await consentRows(t, reader.userId);
    assert.deepEqual([...new Set(allRows.filter(row => row.version === '2027-02-01').map(row => row.document))].sort(), ['privacy', 'terms']);
    assert.equal(allRows.filter(row => row.version === '2027-01-15').length, 2, 'older records stay in the history');
    const afterExport = await acceptedBrowser.request('/settings/export');
    const after = zipConsent(Buffer.from(await afterExport.arrayBuffer()));
    assert.ok(after.records.some(row => row.version === '2027-02-01' && row.document === 'terms'));
    assert.ok(after.records.some(row => row.version === '2027-02-01' && row.document === 'privacy'));

    // Deleting while blocked works and removes that account's consent records.
    const doomedBrowser = browserFor(app, doomed.sessionToken);
    const doomedDelete = await doomedBrowser.get('/settings/account/delete');
    const deleted = await doomedBrowser.post('/settings/account/delete', { password: PASSWORD }, field(doomedDelete, 'csrf'));
    assert.equal(deleted.status, 200);
    assert.match(await deleted.text(), /Account deleted/);
    assert.equal((await consentRows(t, doomed.userId)).length, 0);

    // Admin is exempt from the block but sees the notice and can accept from /consent.
    const adminBrowser = browserFor(app, admin.sessionToken);
    const adminToday = await adminBrowser.request('/today');
    assert.equal(adminToday.status, 200);
    const adminHtml = await adminToday.text();
    assert.match(adminHtml, /href="https:\/\/terms\.example\.test\/v2\/"/);
    assert.match(adminHtml, /Review and accept/);
    assert.match(adminHtml, /href="\/editions"/, 'the admin can keep using the app');
    const adminConsentPage = await adminBrowser.get('/consent');
    assert.match(adminConsentPage, /Accept and continue/);
    const adminAccepted = await adminBrowser.post('/consent', { ...consentFields(adminConsentPage) }, field(adminConsentPage, 'csrf'));
    assert.equal(adminAccepted.status, 303);
    const adminAfter = await adminBrowser.get('/today');
    assert.doesNotMatch(adminAfter, /Review and accept/);
    assert.deepEqual((await consentRows(t, admin.userId)).map(row => [row.document, row.version]), [['privacy', '2027-02-01'], ['terms', '2027-02-01']]);
  } finally {
    await teardownTestDb(t);
  }
});

test('export includes only the member\'s consent records with their dates, and deletion removes them', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    const admin = await makeAccount(t, 'Consent export admin', { admin: true });
    const reader = await makeAccount(t, 'Consent export reader');
    const other = await makeAccount(t, 'Consent export other');
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);
    await acceptCurrentLegal(t.systemDb, reader.userId, undefined, new Date('2027-01-20T10:00:00Z'));
    await recordConsents(t.systemDb, reader.userId, activeLegalDocuments(await loadLegalSettings(t.systemDb)), new Date('2027-03-01T00:00:00Z'));
    const otherUser = other.userId;
    await sql`insert into consent_record(user_id, document, version, accepted_at)
      values (${otherUser}, 'terms', 'other-only-version', '2027-01-21T11:00:00Z')`.execute(t.systemDb);

    const app = appFor(t);
    const readerBrowser = browserFor(app, reader.sessionToken);
    const response = await readerBrowser.request('/settings/export');
    assert.equal(response.status, 200);
    const consent = zipConsent(Buffer.from(await response.arrayBuffer()));
    assert.deepEqual(consent.records.map(row => [row.document, row.version]), [
      ['privacy', '2027-01-15'], ['terms', '2027-01-15'],
    ]);
    assert.ok(consent.records.every(row => row.acceptedAt === '2027-01-20T10:00:00.000Z'));
    assert.equal(JSON.stringify(consent).includes('other-only-version'), false, 'another account\'s consent is not exported');
    assert.equal(JSON.stringify(consent).includes(reader.userId), false);

    const deletePage = await readerBrowser.get('/settings/account/delete');
    const deleted = await readerBrowser.post('/settings/account/delete', { password: PASSWORD }, field(deletePage, 'csrf'));
    assert.equal(deleted.status, 200);
    assert.equal((await consentRows(t, reader.userId)).length, 0, 'deletion removes consent records');
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from consent_record where user_id = ${otherUser}`.execute(t.systemDb)).rows[0]!.n, 1);
  } finally {
    await teardownTestDb(t);
  }
});

test('Settings -> Instance -> Legal validates and saves versions and URLs, logs changes, and clears back to off', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await configureMail(t);
    const admin = await makeAccount(t, 'Legal settings admin', { admin: true });
    await setSignup(t, 'open');
    const app = appFor(t);
    const adminBrowser = browserFor(app, admin.sessionToken);
    const page = await adminBrowser.get('/settings/instance');
    assert.match(page, /id="legal"/);
    assert.match(page, /id="legal-terms-version"/);
    assert.match(page, /id="legal-privacy-url"/);
    const csrf = field(page, 'csrf');

    const partial = await adminBrowser.post('/settings/instance/legal', { termsVersion: '2027-01-15', termsUrl: '', privacyVersion: '', privacyUrl: '' }, csrf);
    assert.equal(partial.status, 303);
    const invalidPage = await adminBrowser.get('/settings/instance');
    assert.match(invalidPage, /aria-invalid="true"/);
    assert.match(invalidPage, /Enter the current privacy policy version/);
    assert.equal(isConsentActive(await loadLegalSettings(t.systemDb)), false);
    assert.equal((await sql`select 1 from instance_setting where key='legal'`.execute(t.systemDb)).rows.length, 0);

    const saved = await adminBrowser.post('/settings/instance/legal', LEGAL_V1, field(invalidPage, 'csrf'));
    assert.equal(saved.status, 303);
    const savedPage = await adminBrowser.get('/settings/instance');
    assert.match(savedPage, /Legal settings saved/);
    assert.match(savedPage, /value="2027-01-15"/);
    assert.match(savedPage, /value="https:\/\/terms\.example\.test\/"/);
    const stored = await loadLegalSettings(t.systemDb);
    assert.deepEqual(stored, {
      terms: { version: '2027-01-15', url: 'https://terms.example.test/' },
      privacy: { version: '2027-01-15', url: 'https://privacy.example.test/' },
    });
    assert.ok((await sql`select 1 from instance_setting_change where key = 'legal'`.execute(t.systemDb)).rows.length >= 1);
    const signupPage = await browserFor(app).get('/signup');
    assert.match(signupPage, /https:\/\/terms\.example\.test\//);
    assert.match(signupPage, /name="accept"[^>]*required/);

    const badUrl = await adminBrowser.post('/settings/instance/legal', { ...LEGAL_V1, termsUrl: 'http://bad.example.test/' }, field(savedPage, 'csrf'));
    assert.equal(badUrl.status, 303);
    assert.match(await adminBrowser.get('/settings/instance'), /Enter an https URL without credentials/);
    assert.equal((await loadLegalSettings(t.systemDb)).terms.url, 'https://terms.example.test/', 'a rejected save leaves the previous values');

    const bidi = await adminBrowser.post('/settings/instance/legal', { ...LEGAL_V1, termsVersion: '2027-01-15\u202e' }, field(savedPage, 'csrf'));
    assert.equal(bidi.status, 303);
    assert.match(await adminBrowser.get('/settings/instance'), /Enter the current terms version/);
    assert.equal((await loadLegalSettings(t.systemDb)).terms.version, '2027-01-15');

    const cleared = await adminBrowser.post('/settings/instance/legal', { termsVersion: '', termsUrl: '', privacyVersion: '', privacyUrl: '' }, field(savedPage, 'csrf'));
    assert.equal(cleared.status, 303);
    assert.equal(isConsentActive(await loadLegalSettings(t.systemDb)), false);
    assert.equal((await sql`select 1 from instance_setting where key='legal'`.execute(t.systemDb)).rows.length, 0);
    const afterClear = await browserFor(app).get('/signup');
    assert.doesNotMatch(afterClear, /id="legal"|name="accept"/);
    const history = (await sql<{ old_value: unknown; new_value: unknown }>`select old_value, new_value from instance_setting_change
      where key = 'legal' order by id`.execute(t.systemDb)).rows;
    assert.ok(history.some(row => row.new_value === null), 'clearing is recorded as a change to off');
  } finally {
    await teardownTestDb(t);
  }
});

test('the console counts readers missing current versions, shows each account\'s accepted versions and dates, and updates after acceptance', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    const admin = await makeAccount(t, 'Consent console admin', { admin: true });
    const current = await makeAccount(t, 'Consent console current');
    const missing = await makeAccount(t, 'Consent console missing');
    const acceptedSoon = await makeAccount(t, 'Consent console accepted soon');
    const old = await makeAccount(t, 'Consent console old');
    const half = await makeAccount(t, 'Consent console half');
    const suspended = await makeAccount(t, 'Consent console suspended');
    const LEGAL_V0 = {
      termsVersion: '2026-12-01', termsUrl: 'https://terms.example.test/v0/',
      privacyVersion: '2026-12-01', privacyUrl: 'https://privacy.example.test/v0/',
    };
    await saveLegalSettings(t.systemDb, LEGAL_V0, admin.userId);
    await acceptCurrentLegal(t.systemDb, old.userId);
    await acceptCurrentLegal(t.systemDb, suspended.userId);
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);
    await acceptCurrentLegal(t.systemDb, admin.userId);
    await acceptCurrentLegal(t.systemDb, current.userId);
    await acceptCurrentLegal(t.systemDb, acceptedSoon.userId, undefined, new Date('2027-01-02T03:04:00Z'));
    await recordConsents(t.systemDb, half.userId, activeLegalDocuments(await loadLegalSettings(t.systemDb)).filter(doc => doc.document === 'terms'));
    await sql`update login_identity set disabled_at = now() where user_id = ${suspended.userId}`.execute(t.systemDb);

    const settings = await loadLegalSettings(t.systemDb);
    const counts = await consentCounts(t.systemDb, settings);
    assert.deepEqual(counts, {
      configured: true, total: 5, pending: 3,
      documents: [{ document: 'terms', version: '2027-01-15' }, { document: 'privacy', version: '2027-01-15' }],
    });

    const app = appFor(t);
    const adminBrowser = browserFor(app, admin.sessionToken);
    const overview = await adminBrowser.get('/admin');
    assert.match(overview, /id="health-consent"/);
    assert.match(overview, /3 of 5/);
    assert.match(overview, /2027-01-15/);
    const detail = await adminBrowser.get(`/admin/accounts/${acceptedSoon.userId}`);
    assert.match(detail, /id="consent"/);
    assert.match(detail, /Accepted document versions and dates/);
    assert.match(detail, /2027-01-15/);
    assert.match(detail, /datetime="2027-01-02T03:04:00.000Z"/);
    const missingDetail = await adminBrowser.get(`/admin/accounts/${missing.userId}`);
    assert.match(missingDetail, /No consent records/);

    await acceptCurrentLegal(t.systemDb, missing.userId);
    const overviewAfter = await adminBrowser.get('/admin');
    assert.match(overviewAfter, /2 of 5/);
    const off = await consentCounts(t.systemDb, { terms: { version: '', url: '' }, privacy: { version: '', url: '' } });
    assert.deepEqual(off, { configured: false, total: 0, pending: 0, documents: [] });
    const offOverview = await (async () => {
      await saveLegalSettings(t.systemDb, { termsVersion: '', termsUrl: '', privacyVersion: '', privacyUrl: '' }, admin.userId);
      return adminBrowser.get('/admin');
    })();
    assert.match(offOverview, /Legal documents are not configured/);
  } finally {
    await teardownTestDb(t);
  }
});

test('re-signup over an existing unverified account with an invitation records consent', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await configureMail(t);
    const admin = await makeAccount(t, 'Consent re-signup admin', { admin: true });
    await setSignup(t, 'open');
    const email = `re-signup-${++seq}@example.test`;
    await signUpAccount(t.systemDb, { email, password: PASSWORD, env: {} });
    const existing = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${email}`.execute(t.systemDb)).rows[0]!;
    assert.equal((await consentRows(t, existing.user_id)).length, 0);
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);

    const token = `re-signup-invite-${randomBytes(12).toString('hex')}`;
    const entryId = randomUUID();
    await sql`insert into waitlist_entry(id, email, removal_nonce, removal_token_hash, confirmed_at, created_at, updated_at)
      values (${entryId}, ${email}, ${randomUUID()}, ${hashToken(`remove-${token}`)}, now(), now(), now())`.execute(t.systemDb);
    await sql`insert into setup_token(waitlist_entry_id, token_hash, purpose, expires_at, created_at)
      values (${entryId}, ${hashToken(token)}, 'waitlist_invite', now() + interval '7 days', now())`.execute(t.systemDb);

    const app = appFor(t);
    const browser = browserFor(app);
    browser.address = '203.0.113.51';
    const page = await browser.get(`/signup?invite=${encodeURIComponent(token)}`);
    assert.match(page, /name="terms_version" value="2027-01-15"/);
    const csrf = field(page, 'csrf');
    const refused = await browser.post('/signup', { email, password: 'a new synthetic consent password', invite: token, ...consentFields(page) }, csrf);
    assert.equal(refused.status, 200);
    assert.equal((await consentRows(t, existing.user_id)).length, 0);
    const accepted = await browser.post('/signup', { email, password: 'a new synthetic consent password', invite: token, accept: '1', ...consentFields(page) }, csrf);
    assert.equal(accepted.status, 303);
    assert.deepEqual((await consentRows(t, existing.user_id)).map(row => [row.document, row.version]), [
      ['privacy', '2027-01-15'], ['terms', '2027-01-15'],
    ]);
    const identity = (await sql<{ email_verified_at: Date | null }>`select email_verified_at from login_identity where user_id = ${existing.user_id}`.execute(t.systemDb)).rows[0]!;
    assert.ok(identity.email_verified_at);
  } finally {
    await teardownTestDb(t);
  }
});

test('acceptance and signup are bound to the versions shown; a bump between render and POST records nothing', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    await configureMail(t);
    const admin = await makeAccount(t, 'Consent stale admin', { admin: true });
    const reader = await makeAccount(t, 'Consent stale reader');
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);
    await acceptCurrentLegal(t.systemDb, reader.userId, undefined, new Date('2027-01-10T00:00:00Z'));
    await saveLegalSettings(t.systemDb, LEGAL_V2, admin.userId);
    const app = appFor(t);
    const readerBrowser = browserFor(app, reader.sessionToken);
    const notice = await readerBrowser.get('/today');
    assert.match(notice, /name="terms_version" value="2027-02-01"/);
    assert.match(notice, /name="privacy_version" value="2027-02-01"/);
    const shown = consentFields(notice);
    const legalV3 = {
      termsVersion: '2027-03-01', termsUrl: 'https://terms.example.test/v3/',
      privacyVersion: '2027-03-01', privacyUrl: 'https://privacy.example.test/v3/',
    };
    await saveLegalSettings(t.systemDb, legalV3, admin.userId);
    const stale = await readerBrowser.post('/consent', { ...shown }, field(notice, 'csrf'));
    assert.equal(stale.status, 200);
    const staleHtml = await stale.text();
    assert.match(staleHtml, /The documents changed while you were reading\. Please review the new versions and accept them\./);
    assert.match(staleHtml, /name="terms_version" value="2027-03-01"/);
    assert.match(staleHtml, /href="https:\/\/terms\.example\.test\/v3\/"/);
    assert.deepEqual((await consentRows(t, reader.userId)).map(row => [row.document, row.version]), [
      ['privacy', '2027-01-15'], ['terms', '2027-01-15'],
    ], 'a stale POST records nothing');
    const accepted = await readerBrowser.post('/consent', { ...consentFields(staleHtml) }, field(staleHtml, 'csrf'));
    assert.equal(accepted.status, 303);
    const acceptedRows = await consentRows(t, reader.userId);
    assert.deepEqual(acceptedRows.filter(row => row.version === '2027-03-01').map(row => row.document).sort(), ['privacy', 'terms']);
    assert.equal(acceptedRows.some(row => row.version === '2027-02-01'), false, 'the version never shown was never accepted');

    // Signup carries the same hidden versions and refuses a stale POST too.
    await setSignup(t, 'open');
    const signupBrowser = browserFor(app);
    signupBrowser.address = '203.0.113.61';
    const signupPage = await signupBrowser.get('/signup');
    assert.match(signupPage, /name="terms_version" value="2027-03-01"/);
    const oldSignupFields = consentFields(signupPage);
    const legalV4 = {
      termsVersion: '2027-04-01', termsUrl: 'https://terms.example.test/v4/',
      privacyVersion: '2027-04-01', privacyUrl: 'https://privacy.example.test/v4/',
    };
    await saveLegalSettings(t.systemDb, legalV4, admin.userId);
    const email = `stale-signup-${++seq}@example.test`;
    const staleSignup = await signupBrowser.post('/signup', { email, password: PASSWORD, accept: '1', ...oldSignupFields }, field(signupPage, 'csrf'));
    assert.equal(staleSignup.status, 200);
    const staleSignupHtml = await staleSignup.text();
    assert.match(staleSignupHtml, /The documents changed while you were reading\. Please review the new versions and accept them\./);
    assert.match(staleSignupHtml, /name="terms_version" value="2027-04-01"/);
    assert.equal((await sql`select 1 from login_identity where normalized_email = ${email}`.execute(t.systemDb)).rows.length, 0);
    assert.equal((await sql<{ n: number }>`select count(*)::int as n from consent_record where version = '2027-04-01'`.execute(t.systemDb)).rows[0]!.n, 0);
    const freshSignup = await signupBrowser.post('/signup', { email, password: PASSWORD, accept: '1', ...consentFields(staleSignupHtml) }, field(staleSignupHtml, 'csrf'));
    assert.equal(freshSignup.status, 303);
    const created = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email = ${email}`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual((await consentRows(t, created.user_id)).map(row => [row.document, row.version]), [
      ['privacy', '2027-04-01'], ['terms', '2027-04-01'],
    ]);
  } finally {
    await teardownTestDb(t);
  }
});

test('personal and device ingest is refused with 451 while consent is owed and works after acceptance; service tokens and admins are exempt', { timeout: 60000 }, async () => {
  const t = await setupTestDb();
  try {
    const admin = await makeAccount(t, 'Consent ingest admin', { admin: true });
    const reader = await makeAccount(t, 'Consent ingest reader');
    await withSystem(t.systemDb, async db => {
      await adminApi.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:front' });
      await adminApi.subscribe(db, reader.slug, 'hn:front');
    });
    const readerDevice = await makeToken(t.systemDb, { workspaceSlug: reader.slug, userHandle: reader.handle, name: 'consent-device', scopes: ['ingest'] });
    const adminDevice = await makeToken(t.systemDb, { workspaceSlug: admin.slug, userHandle: admin.handle, name: 'consent-admin-device', scopes: ['ingest'] });
    const service = await makeToken(t.systemDb, { workspaceSlug: reader.slug, userHandle: reader.handle, name: 'consent-service', scopes: ['ingest'], sourceKey: 'hn:front' });
    await saveLegalSettings(t.systemDb, LEGAL_V1, admin.userId);

    const app = appFor(t);
    const capture = (id: string) => ({
      sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', content: 'hello', title: 'Synthetic capture',
      url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: '2026-12-10T00:00:00.000Z' },
      engagement: { score: 1, comments: 0 },
    });
    const hnItem = (id: string) => ({
      sourcePlatform: 'hacker-news', sourceId: id, type: 'article', title: 'A shared story',
      url: 'https://example.test/story', engagement: { points: 10, comments: 2, asOf: '2026-12-10T00:00:00.000Z' },
    });
    const send = (token: string, items: unknown[]) => app.request('/api/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ items }),
    });

    const blocked = await send(readerDevice.token, [capture('consentgate')]);
    assert.equal(blocked.status, 451);
    assert.deepEqual(await blocked.json(), { error: 'consent_required' });
    assert.equal((await sql`select 1 from item where source_item_id = 't3_consentgate'`.execute(t.systemDb)).rows.length, 0, 'a refused capture writes nothing');

    const shared = await send(service.token, [hnItem('service-consent-gate')]);
    assert.equal(shared.status, 200, 'a service token for a shared source is not a reader');
    assert.equal(((await shared.json()) as { accepted: number }).accepted, 1);
    const adminCapture = await send(adminDevice.token, [capture('adminconsentgate')]);
    assert.equal(adminCapture.status, 200, 'an admin is exempt');

    await acceptCurrentLegal(t.systemDb, reader.userId);
    const accepted = await send(readerDevice.token, [capture('consentgate')]);
    assert.equal(accepted.status, 200);
    assert.equal(((await accepted.json()) as { accepted: number }).accepted, 1);
    assert.equal((await sql`select 1 from item where source_item_id = 't3_consentgate'`.execute(t.systemDb)).rows.length, 1);
  } finally {
    await teardownTestDb(t);
  }
});

test('retired LF_TERMS_URL and LF_PRIVACY_URL log one startup warning', () => {
  const both = legalEnvWarning({
    LF_TERMS_URL: 'https://terms.example.test/', LF_PRIVACY_URL: 'https://privacy.example.test/',
  });
  assert.ok(both);
  assert.match(both, /^WARNING:/);
  assert.match(both, /LF_TERMS_URL and LF_PRIVACY_URL are no longer read/);
  assert.match(both, /Settings → Instance → Legal/);
  assert.match(legalEnvWarning({ LF_TERMS_URL: 'https://terms.example.test/' })!, /LF_TERMS_URL is no longer read/);
  assert.equal(legalEnvWarning({}), null);
  assert.equal(legalEnvWarning({ LF_TERMS_URL: '   ', LF_PRIVACY_URL: '' }), null);
});
