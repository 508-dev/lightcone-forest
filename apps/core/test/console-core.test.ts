// Operator console core (#29): unified suspension, scheduler pause, CLI accounts commands and the
// action log. Invented data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLoginAuth, disableLogin, inviteUser, SUSPENDED_ERROR } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { resolveToken } from '../src/auth.ts';
import { suspendAccount, unsuspendAccount, assignAccountPlan } from '../src/console/actions.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { createPlan } from '../src/quotas.ts';
import { saveSchedule, tick } from '../src/schedule.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { createLinkToken } from '../src/links.ts';

let t: TestDb;
const PASSWORD = 'a synthetic console core password';
const at = (iso: string) => new Date(iso);

before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function account(name: string, opts: { admin?: boolean } = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  await sql`update app_user set is_admin=${opts.admin === true} where id=${ws.userId}`.execute(t.systemDb);
  return { ...ws, email, session: result.session, sessionToken: result.token, auth };
}

function captureItem(id: string) {
  return { sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: `Synthetic ${id}`,
    content: 'Synthetic capture body.', url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
    capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: '2026-12-10T00:00:00.000Z' },
    engagement: { score: 1, comments: 0 } };
}

test('suspending signs out, refuses sign-in/tokens/ingest and pauses a sole workspace; unsuspend restores access', { timeout: 30000 }, async () => {
  const admin = await account('Suspension admin', { admin: true });
  const reader = await account('Suspension reader');
  const device = await makeToken(t.systemDb, { workspaceSlug: reader.slug, userHandle: reader.handle, name: 'Synthetic device', scopes: ['ingest'] });
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb });
  const ingest = (token: string, id: string) => app.request('/api/v1/ingest', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ items: [captureItem(id)] }),
  });

  assert.ok(await reader.auth.resolve(reader.sessionToken));
  assert.ok(await resolveToken(t.systemDb, device.token));
  assert.equal((await ingest(device.token, 'one')).status, 200);

  await saveSchedule(t.systemDb, reader.workspaceId, { enabled: true, time: '06:00' }, admin.userId, at('2026-06-10T00:00:00Z'));
  // A running run in the sole workspace is cancelled on suspension.
  const soleRun = await requestRun(t.systemDb, reader.workspaceId, reader.userId, '2026-12-09', ['build']);
  await sql`update pipeline_run set status='running', started_at=now() where id=${soleRun.id}`.execute(t.systemDb);
  const suspended = await suspendAccount(t.systemDb, reader.userId, { actorUserId: admin.userId, source: 'console', note: 'Synthetic suspension note' });
  assert.deepEqual(suspended, { ok: true, changed: true });

  assert.equal(await reader.auth.resolve(reader.sessionToken), null, 'old session is revoked and refused');
  assert.equal((await sql<{ revoked_at: Date | null }>`select revoked_at from user_session where id=${reader.session.id}`.execute(t.systemDb)).rows[0]!.revoked_at !== null, true, 'the session row is revoked');
  const attempt = await reader.auth.loginAttempt(reader.email, PASSWORD);
  assert.deepEqual(attempt, { ok: false, reason: 'suspended' });
  assert.match(SUSPENDED_ERROR, /suspended/);
  assert.equal(await reader.auth.login(reader.email, PASSWORD), null);
  assert.equal(await resolveToken(t.systemDb, device.token), null);
  assert.equal((await ingest(device.token, 'two')).status, 401);
  assert.equal((await sql<{ status: string }>`select status from pipeline_run where id=${soleRun.id}`.execute(t.systemDb)).rows[0]!.status, 'cancelling', 'the sole workspace run is cancelled');

  // Feedback links for the suspended account are refused too.
  const link = createLinkToken(readConfig().linkSecret, {
    workspace: reader.workspaceId, user: reader.userId, action: 'like_theme', target: 'Synthetic theme',
    edition: '2026-12-09', exp: Math.floor(Date.now() / 1000) + 3600,
  });
  assert.equal((await app.request(`/f/${link}`)).status, 403);
  const feedbackPost = await app.request(`/f/${link}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(feedbackPost.status, 403);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from preference_event where user_id=${reader.userId}`.execute(t.systemDb)).rows[0]!.n, 0);

  // Simulate the cancelled run finishing so the scheduler can run the paused slot.
  await sql`update pipeline_run set status='cancelled', finished_at=now() where id=${soleRun.id}`.execute(t.systemDb);
  const paused = (await tick(t.systemDb, at('2026-06-10T06:00:00Z'))).filter(o => o.workspaceId === reader.workspaceId);
  assert.deepEqual(paused.map(o => o.outcome), ['suspended']);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id=${reader.workspaceId} and status in ('queued','running','cancelling')`.execute(t.systemDb)).rows[0]!.n, 0);

  const restored = await unsuspendAccount(t.systemDb, reader.userId, { actorUserId: admin.userId, source: 'console', note: 'Restored' });
  assert.deepEqual(restored, { ok: true, changed: true });
  assert.equal(await reader.auth.resolve(reader.sessionToken), null, 'old session stays dead after unsuspending');
  const signedIn = await reader.auth.loginAttempt(reader.email, PASSWORD);
  assert.equal(signedIn.ok, true);
  assert.ok(await resolveToken(t.systemDb, device.token), 'the token works again, nothing was deleted');
  assert.equal((await ingest(device.token, 'three')).status, 200);
  const resumed = (await tick(t.systemDb, at('2026-06-10T06:05:00Z'))).filter(o => o.workspaceId === reader.workspaceId);
  assert.deepEqual(resumed.map(o => o.outcome), ['queued'], 'the paused slot runs after unsuspending within catch-up');

  const actions = (await sql<{ action: string; note: string | null; source: string }>`select action, note, source from admin_action
    where target_user_id=${reader.userId} order by created_at, id`.execute(t.systemDb)).rows;
  assert.deepEqual(actions, [
    { action: 'suspend', note: 'Synthetic suspension note', source: 'console' },
    { action: 'unsuspend', note: 'Restored', source: 'console' },
  ]);
});

test('a shared workspace keeps working for its other active member; a suspended member is never picked to run', { timeout: 30000 }, async () => {
  const owner = await account('Shared suspended owner');
  const other = await account('Shared active member');
  await sql`insert into membership(workspace_id,user_id,role,created_at)
    values (${other.workspaceId},${owner.userId},'member',now())`.execute(t.systemDb);
  // Make the suspended user the workspace's registered owner for scheduling, created before the other member.
  await sql`update membership set role='owner', created_at=now()-interval '1 day' where workspace_id=${other.workspaceId} and user_id=${owner.userId}`.execute(t.systemDb);
  await sql`update membership set role='member' where workspace_id=${other.workspaceId} and user_id=${other.userId}`.execute(t.systemDb);
  const token = await makeToken(t.systemDb, { workspaceSlug: other.slug, userHandle: other.handle, name: 'Other device', scopes: ['ingest'] });
  await saveSchedule(t.systemDb, other.workspaceId, { enabled: true, time: '06:00' }, other.userId, at('2026-06-10T00:00:00Z'));
  const sharedRun = await requestRun(t.systemDb, other.workspaceId, owner.userId, '2026-06-09', ['build']);
  const soleRun = await requestRun(t.systemDb, owner.workspaceId, owner.userId, '2026-06-09', ['build']);

  const suspended = await suspendAccount(t.systemDb, owner.userId, { actorUserId: other.userId, source: 'console' });
  assert.equal(suspended.ok, true);
  // The owner's sole workspace run is cancelled; the shared workspace keeps its run for the other member.
  assert.equal((await sql<{ status: string }>`select status from pipeline_run where id=${soleRun.id}`.execute(t.systemDb)).rows[0]!.status, 'cancelling');
  assert.equal((await sql<{ status: string }>`select status from pipeline_run where id=${sharedRun.id}`.execute(t.systemDb)).rows[0]!.status, 'queued');
  await sql`update pipeline_run set status='done', finished_at=now() where id=${sharedRun.id}`.execute(t.systemDb);
  // The suspended owner of its own workspace pauses that workspace, while the shared workspace runs as the active member.
  await saveSchedule(t.systemDb, owner.workspaceId, { enabled: true, time: '06:00' }, owner.userId, at('2026-06-10T00:00:00Z'));
  const outcomes = await tick(t.systemDb, at('2026-06-10T06:00:00Z'));
  assert.deepEqual(outcomes.filter(o => o.workspaceId === owner.workspaceId).map(o => o.outcome), ['suspended']);
  assert.deepEqual(outcomes.filter(o => o.workspaceId === other.workspaceId).map(o => o.outcome), ['queued']);

  // The other member's session, token and ingest still work.
  assert.ok(await other.auth.resolve(other.sessionToken));
  assert.ok(await resolveToken(t.systemDb, token.token));
  const queuedRun = (await sql<{ user_id: string }>`select user_id from pipeline_run where workspace_id=${other.workspaceId}
    and status='queued'`.execute(t.systemDb)).rows[0]!;
  assert.equal(queuedRun.user_id, other.userId, 'the active member ran the shared workspace');
});

test('a workspace with a membership-only second member keeps its run and schedule when one member is suspended', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const owner = await account('Membership shared owner');
  const member = await account('Membership-only member');
  // The second member joins the owner's workspace by membership only; their home workspace is elsewhere.
  await sql`insert into membership(workspace_id,user_id,role) values (${owner.workspaceId},${member.userId},'member')`.execute(t.systemDb);
  const run = await requestRun(t.systemDb, owner.workspaceId, owner.userId, '2026-06-09', ['build']);
  await saveSchedule(t.systemDb, owner.workspaceId, { enabled: true, time: '06:00' }, owner.userId, at('2026-06-10T00:00:00Z'));
  assert.equal((await suspendAccount(t.systemDb, owner.userId, { source: 'console' })).ok, true);
  assert.equal((await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status, 'queued',
    'the shared workspace run is not cancelled');
  await sql`update pipeline_run set status='done', finished_at=now() where id=${run.id}`.execute(t.systemDb);
  const outcomes = (await tick(t.systemDb, at('2026-06-10T06:00:00Z'))).filter(o => o.workspaceId === owner.workspaceId);
  assert.deepEqual(outcomes.map(o => o.outcome), ['queued'], 'the active membership-only member still runs the schedule');
  const queued = (await sql<{ user_id: string }>`select user_id from pipeline_run where workspace_id=${owner.workspaceId}
    and status='queued'`.execute(t.systemDb)).rows[0]!;
  assert.equal(queued.user_id, member.userId);
});

test('the last active admin cannot be suspended; a second admin makes suspension possible; users disable shares the mechanism', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const admin = await account('Last admin', { admin: true });
  const refused = await suspendAccount(t.systemDb, admin.userId, { actorUserId: admin.userId, source: 'console' });
  assert.deepEqual(refused, { ok: false, error: 'last-admin' });
  assert.equal((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${admin.userId}`.execute(t.systemDb)).rows[0]!.disabled_at, null);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from admin_action where target_user_id=${admin.userId}`.execute(t.systemDb)).rows[0]!.n, 0);

  const reader = await account('Disable by CLI');
  await disableLogin(t.systemDb, reader.email);
  assert.ok((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${reader.userId}`.execute(t.systemDb)).rows[0]!.disabled_at);
  const log = (await sql<{ action: string; source: string; actor_user_id: string | null }>`select action, source, actor_user_id from admin_action where target_user_id=${reader.userId}`.execute(t.systemDb)).rows;
  assert.deepEqual(log, [{ action: 'suspend', source: 'cli', actor_user_id: null }]);
  await assert.rejects(disableLogin(t.systemDb, admin.email), /last active instance admin/);

  const second = await account('Second admin', { admin: true });
  const allowed = await suspendAccount(t.systemDb, admin.userId, { actorUserId: second.userId, source: 'console' });
  assert.equal(allowed.ok, true);
  const secondAllowed = await suspendAccount(t.systemDb, second.userId, { actorUserId: admin.userId, source: 'console' });
  assert.deepEqual(secondAllowed, { ok: false, error: 'last-admin' }, 'the suspended admin does not count as active');
});

test('plan assignment logs the action and uses the home workspace plan', { timeout: 30000 }, async () => {
  const admin = await account('Plan admin', { admin: true });
  const reader = await account('Plan reader');
  await createPlan(t.systemDb, 'console-trial', { active_feeds: 7 });
  const result = await assignAccountPlan(t.systemDb, { actorUserId: admin.userId, targetUserId: reader.userId, planName: 'console-trial', source: 'console', note: 'Trial' });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.plan, 'console-trial');
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'console-trial');
  const row = (await sql<{ action: string; detail: { plan: string; previous: string } }>`select action, detail from admin_action where target_user_id=${reader.userId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.action, 'plan_assign');
  assert.deepEqual(row.detail, { plan: 'console-trial', previous: 'default' });
});

test('account deletion anonymises links and clears notes on actions targeting the deleted account', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const actor = await account('Action log actor', { admin: true });
  const second = await account('Action log second admin', { admin: true });
  const target = await account('Action log target');
  const note = `Synthetic note about ${target.email}`;
  const suspended = await suspendAccount(t.systemDb, target.userId, { actorUserId: actor.userId, source: 'console', note });
  assert.equal(suspended.ok, true);
  const removedTarget = await deleteAccount(t.systemDb, target.userId);
  assert.equal(removedTarget.ok, true);
  let row = (await sql<{ actor_user_id: string | null; target_user_id: string | null; action: string; note: string | null }>`
    select actor_user_id, target_user_id, action, note from admin_action where actor_user_id=${actor.userId} and action='suspend'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.actor_user_id, actor.userId);
  assert.equal(row.target_user_id, null, 'the deleted target is anonymised');
  assert.equal(row.action, 'suspend');
  assert.equal(row.note, null, 'the free-text note that targeted the account is cleared');
  const all = JSON.stringify((await sql`select * from admin_action`.execute(t.systemDb)).rows);
  assert.ok(!all.includes(target.email), 'the deleted account email appears nowhere in the action log');
  const removedActor = await deleteAccount(t.systemDb, actor.userId);
  assert.equal(removedActor.ok, true, 'the second admin remains');
  row = (await sql<{ actor_user_id: string | null; target_user_id: string | null; action: string; note: string | null }>`
    select actor_user_id, target_user_id, action, note from admin_action where action='suspend' and target_user_id is null and actor_user_id is null`.execute(t.systemDb)).rows[0]!;
  assert.ok(row, 'the anonymised action row stays');
  assert.equal(row.note, null);
  assert.ok(second.userId);
});

test('a suspended sole workspace past the catch-up window records suspended, not a missed core', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const reader = await account('Suspended past window');
  await saveSchedule(t.systemDb, reader.workspaceId, { enabled: true, time: '06:00' }, reader.userId, at('2026-06-10T00:00:00Z'));
  assert.equal((await suspendAccount(t.systemDb, reader.userId, { source: 'console' })).ok, true);
  const logs: string[] = [];
  const outcomes = (await tick(t.systemDb, at('2026-06-10T19:00:00Z'), message => logs.push(message))).filter(o => o.workspaceId === reader.workspaceId);
  assert.deepEqual(outcomes.map(o => o.outcome), ['suspended']);
  const schedule = (await sql<{ last_outcome: string; last_message: string }>`select last_outcome, last_message from edition_schedule where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(schedule.last_outcome, 'suspended');
  assert.match(schedule.last_message, /suspended/i);
  assert.doesNotMatch(schedule.last_message, /core was not running/i);
  assert.equal(logs.some(line => /core was not running/i.test(line)), false);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from pipeline_run where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n, 0);
});

test('CLI accounts list, show, suspend and unsuspend; plans assign logs as a CLI action', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const admin = await account('Accounts CLI admin', { admin: true });
  const reader = await account('Accounts CLI reader');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const env = { ...process.env, LF_DB_NAME: t.name };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env });

  const list = JSON.parse((await run('accounts', 'list', '--search', 'accounts-cli', '--sort', 'email', '--page', '1', '--page-size', '1')).stdout);
  assert.equal(list.total, 2);
  assert.equal(list.page, 1);
  assert.equal(list.pageSize, 1);
  assert.equal(list.accounts.length, 1);
  const all = JSON.parse((await run('accounts', 'list', '--search', 'accounts-cli')).stdout);
  assert.equal(all.total, 2);
  assert.ok(all.accounts.every((a: { billing_status: unknown; plan: string }) => a.billing_status === null && a.plan === 'default'));

  const shown = JSON.parse((await run('accounts', 'show', reader.email)).stdout);
  assert.equal(shown.account.email, reader.email);
  assert.ok(Array.isArray(shown.usage.entries));
  assert.ok(Array.isArray(shown.runs));

  const suspended = JSON.parse((await run('accounts', 'suspend', reader.email, '--note', 'CLI note')).stdout);
  assert.equal(suspended.suspended, true);
  assert.equal((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${reader.userId}`.execute(t.systemDb)).rows[0]!.disabled_at !== null, true);
  const afterSuspend = JSON.parse((await run('accounts', 'list', '--search', reader.email)).stdout);
  assert.equal(afterSuspend.accounts[0].suspended_at !== null, true);
  const unsuspended = JSON.parse((await run('accounts', 'unsuspend', reader.email, '--note', 'Back')).stdout);
  assert.equal(unsuspended.suspended, false);
  await assert.rejects(run('accounts', 'suspend', admin.email), /last active instance admin/);
  await assert.rejects(run('accounts', 'list', '--page', '999999999999999999999999999999'), /Use --page from 1 to 1000000/);
  await assert.rejects(run('accounts', 'suspend', reader.email, '--note', 'x'.repeat(1001)), /note must be 1000/i);

  await createPlan(t.systemDb, 'cli-plan', { active_feeds: 3 });
  const assigned = JSON.parse((await run('plans', 'assign', '--workspace', reader.slug, '--plan', 'cli-plan')).stdout);
  assert.deepEqual(assigned, { workspace: reader.slug, plan: 'cli-plan' });
  const logs = (await sql<{ action: string; source: string; note: string | null }>`select action, source, note from admin_action where target_user_id=${reader.userId} order by created_at, id`.execute(t.systemDb)).rows;
  assert.deepEqual(logs.map(l => [l.action, l.source, l.note]), [
    ['suspend', 'cli', 'CLI note'], ['unsuspend', 'cli', 'Back'], ['plan_assign', 'cli', null],
  ]);
});
