import { applyFilter, previewFilterReadOnly, type ImportMode } from '../../filter/file.ts';
import type { FilterFile } from '../../filter/schema.ts';
import { requestProposals } from '../../interests/jobs.ts';
import { reviewProposal } from '../../interests/proposals.ts';
import { previewInterests } from '../../interests/preview.ts';
import { requestRun, cancelRun, STEPS, type StepName } from '../../pipeline/runs.ts';
import { migrationsPending } from '../../db/migrate.ts';
import { modelHealth } from '../../pipeline/models.ts';
import type { EnrichConfig } from '../../enrich/config.ts';
import { saveMailbox, mailboxInfo, unlockMailbox, type MailSettings } from '../../newsletters/store.ts';
import { runMailbox, pythonAvailable, type ImapDeps } from '../../newsletters/process.ts';
import { forwardingEnabled, inboundDomain } from '../../forwarding/config.ts';
import { createAddress, currentAddress, disableAddress, formatAddress, rotateAddress } from '../../forwarding/address.ts';
import { recentMessages } from '../../forwarding/messages.ts';
import { databaseSize as currentDatabaseSize } from '../../console/queries.ts';
import type { ForwardingView } from './forwarding.ts';
/** The UI's only system-data boundary (auth queries stay in login-auth.ts).
 * Authorize withUserScope using the session, then reuse existing system code.
 * Poll only the id from the authorized active subscription row, never a caller's
 * id. Creation/import authorize the workspace before it has a source row; their
 * subsequent fetches repeat source authorization. Preview uses only the session
 * workspace. Shared writes remain unavailable to lf_app.
 */
import { sql, type Kysely } from 'kysely';
import { statfs } from 'node:fs/promises';
import type { Database } from '../../db/types.ts';
import { withUserScope, withSystem } from '../../db/scope.ts';
import type { Session } from '../../login-auth.ts';
import { addFeed, resubscribeFeed } from '../../feeds/admin.ts';
import { importOpmlReport } from '../../feeds/opml.ts';
import { addPack, removePack, packSummaries, PackNotFoundError } from '../../packs/actions.ts';
import { isPersonalFeed, normalizeFeedUrl, type FeedConfig } from '../../feeds/detect.ts';
import { pollSource } from '../../feeds/poll.ts';
import { discoverFeeds } from '../../feeds/discover.ts';
import type { SsrfDeps } from '../../enrich/ssrf.ts';
import { buildEditionForWorkspace } from '../../edition/build.ts';
import { momentInWords } from '../../edition/day.ts';
import { describeModels, dismissNotice, ModelSettingsError, modelNotice, resetEndpoint, resolveEnrichConfig, saveEndpoint, validBaseUrl, type Endpoint, type EndpointInput } from '../../models/settings.ts';
import { priceHistory, usageTotals } from '../../models/usage.ts';
import { checkChat, checkEmbedding } from '../../models/check.ts';
import { catchUpHours, DEFAULT_TIME, latestPastSlot, leadMinutes, listSchedules, nextSlot, saveSchedule as saveWorkspaceSchedule, setCatchUpHours, setLeadMinutes } from '../../schedule.ts';
import { createFirstAdmin, firstRunState, hasAccounts, type FirstRunInput } from '../../first-run.ts';
import { latestEmbeddingJob, requestReembed, staleRecentCount } from '../../models/reembed.ts';
import { generateToken, hashToken } from '../../tokens.ts';
import { Bluesky } from '../../social/bluesky.ts';
import { Mastodon } from '../../social/mastodon.ts';
import { credential } from '../../social/store.ts';
import { disconnectCredential } from '../../social/credentials.ts';
import { listSocial } from '../../social/list.ts';
import { fetchSocial } from '../../social/poll.ts';
import { SocialError, SocialInputError, type SocialDeps } from '../../social/http.ts';
import { secretsAvailable } from '../../social/crypto.ts';
import { features, saveFeatures, sharedPrefetchEnabled, type Features } from '../../instance/features.ts';
import { applyPrefetchModelLimits, loadPrefetchState, prefetchSettings, savePrefetchSettings, type PrefetchSettings } from '../../prefetch/settings.ts';
import { sharedWaitingCount, syncPrefetchSchedule } from '../../prefetch/runner.ts';
import { backgroundRequestRate } from '../../models/concurrency.ts';
import { checkSocialAccountAllowed, listPlans, workspaceUsage, type WorkspaceUsage } from '../../quotas.ts';
import { fetchPolicy, saveFetchPolicy, type FetchPolicy } from '../../instance/fetch-policy.ts';
import { describeMailSettings, resolveMailSettings, saveMailSettings as saveSmtpSettings, type MailInput } from '../../mail/settings.ts';
import { recentMailCounts, sendTestMessage } from '../../mail/send.ts';
import { editionMailView, setEditionMailEnabled } from '../../mail/edition-state.ts';
import { describeSignupGlobalLimit, saveSignupGlobalLimit } from '../../signup/settings.ts';
import { loadLegalSettings, saveLegalSettings, type LegalField } from '../../legal/settings.ts';
import { deleteAccount as deleteAccountInDb, isLastInstanceAdmin } from '../../account/delete.ts';
import { exportAccount } from '../../account/export.ts';
import { importAccountExport } from '../../account/import.ts';
import { billingConfigSummary, billingEnabled, stripeConfig } from '../../billing/config.ts';
import { availablePriceKeys, startCheckout, startPortal } from '../../billing/actions.ts';
import { ensureBillingStarted, loadWorkspaceBilling } from '../../billing/state.ts';
import { freeBetaEnd, loadBillingSettings, saveBillingSettings, type BillingSettings } from '../../billing/settings.ts';
import { demoSettingsView, saveDemoWorkspace } from '../../instance/demo.ts';

export class UiNotFound extends Error {
  constructor(message = 'This source is not available.') {
    super(message);
    this.name = 'UiNotFound';
  }
}
/** The signed-in reader isn't the instance admin. */
export class UiForbidden extends Error {}
export async function authorizeWorkspace(db: Kysely<Database>, session: Session): Promise<void> {
  const row = (await sql`select w.id from workspace w join membership m on m.workspace_id=w.id
    where w.id=${session.workspaceId} and m.user_id=${session.userId}`.execute(db)).rows[0];
  if (!row) throw new UiNotFound();
}
export async function authorizeFeed(db: Kysely<Database>, session: Session, id: string, ended = false) {
  const row = (await sql<{id: string; source_id: string; folder: string | null}>`select sub.id,sub.source_id,sub.folder
    from subscription sub join source s on s.id=sub.source_id
    where sub.id::text=${id} and sub.workspace_id=${session.workspaceId} and s.kind='rss'
      and (s.scope='shared' or s.owner_workspace_id=${session.workspaceId})
      and ${ended ? sql`sub.ended_at is not null` : sql`sub.ended_at is null`}
    for update of sub`.execute(db)).rows[0];
  if (!row) throw new UiNotFound();
  return row;
}
/** Test and startup injection only; never derived from a request. `jobsEnabled`
 * is whether this process's job runner actually started. */
export interface UiOptions extends ImapDeps { enrich?:EnrichConfig; jobsEnabled?:boolean; jobsOff?:JobsOff; now?: () => Date;
  /** Fixed storage figures for deterministic demos and tests; defaults to the real filesystem. */
  diskFree?: () => Promise<{ freeBytes: number | null; totalBytes: number | null }>;
  /** Fixed database size in bytes for deterministic demos and tests; defaults to the real size. */
  databaseSize?: () => Promise<number> }
/** Why the runner did not start: LF_JOBS=off, or migrations were pending at startup. */
export type JobsOff = 'LF_JOBS'|'migrations';
/** A model base URL for display: no user info, query or fragment. */
function displayUrl(value:string):string {
  try { const url=new URL(value); return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/,'')}`; } catch { return 'an invalid URL'; }
}
/** Trim whitespace and zero-width characters from the ends of a pasted credential, never from the middle. */
function trimCredential(value:string):string {
  return value.replace(/^[\s\u200B\u200C\u200D\uFEFF]+|[\s\u200B\u200C\u200D\uFEFF]+$/g,'');
}
export function createSystemActions(appDb: Kysely<Database>, systemDb: Kysely<Database>, feedDeps: SocialDeps = {}, imapDeps: UiOptions = {}) {
  // The guarded fetcher shares host slots across all callers and redirect destinations.
  const deps: SsrfDeps = {...feedDeps};
  const scoped = <T>(session: Session, fn: (db: Kysely<Database>) => Promise<T>) => withUserScope(appDb,session.userId,session.workspaceId,fn);
  const socialDeps={...feedDeps,acquireHost:deps.acquireHost};
  const authorizeAccount = async (session:Session,id:string) => scoped(session,async db=> {
    await authorizeWorkspace(db,session);
    const row=(await sql<{credential_id:string}>`select credential_id from social_feed
      where credential_id::text=${id} and workspace_id=${session.workspaceId} limit 1`.execute(db)).rows[0];
    if(!row) throw new UiNotFound();
    return row.credential_id;
  });
  const socialOperation = async <T>(session:Session,id:string,work:(account:Awaited<ReturnType<typeof credential>>,client:Bluesky|Mastodon)=>Promise<T>) => {
    const authorized=await authorizeAccount(session,id);
    const account=await credential(systemDb,session.workspaceId,authorized);
    const client=account.network==='bluesky'?new Bluesky(socialDeps):new Mastodon(socialDeps);
    try { return await work(account,client); }
    catch(error) {
      if(error instanceof SocialInputError) throw error; // a typo in the form isn't an account error
      const safe=error instanceof SocialError?error:new SocialError();
      client.http.nextAllowed=safe.retryAt;
      await sql`update source_credential set last_error=${safe.message} where id=${authorized} and disconnected_at is null`.execute(systemDb);
      throw safe;
    } finally {
      if(client.http.nextAllowed) await sql`update source_credential set next_allowed_at=greatest(next_allowed_at,${client.http.nextAllowed})
        where id=${authorized} and disconnected_at is null`.execute(systemDb);
    }
  };
  const add = async (session: Session, url: string, opts: {personal?: boolean; folder?: string | null; folderOrder?: number; title?: string; siteUrl?: string} = {}) => {
    const normalized = normalizeFeedUrl(url);
    const personal = isPersonalFeed(normalized,opts.personal);
    await scoped(session, db => authorizeWorkspace(db,session));
    const sourceId = await withSystem(systemDb, db => addFeed(db,session.workspaceId,normalized,{...opts,personal}));
    return scoped(session, async db => {
      const row = (await sql<{id: string}>`select id from subscription where source_id=${sourceId}
        and workspace_id=${session.workspaceId} and ended_at is null`.execute(db)).rows[0];
      if (!row) throw new UiNotFound();
      return (await authorizeFeed(db,session,row.id)).id;
    });
  };
  // Settings → Models may change while the core runs: read the model settings when they're needed.
  const models=()=>resolveEnrichConfig(systemDb,imapDeps.enrich);
  const health=modelHealth(models);
  /** Instance-wide settings belong to the instance admin; checked against the database on every call. */
  const requireAdmin=async(session:Session)=> {
    await scoped(session,db=>authorizeWorkspace(db,session));
    const row=(await sql<{is_admin:boolean}>`select u.is_admin from app_user u
      join login_identity l on l.user_id=u.id where u.id=${session.userId} and l.disabled_at is null`.execute(systemDb)).rows[0];
    if(!row?.is_admin) throw new UiForbidden();
  };
  const jobsEnabled=()=>imapDeps.jobsEnabled??process.env.LF_JOBS!=='off';
  const jobsOff=():JobsOff|undefined=>jobsEnabled()?undefined:imapDeps.jobsOff??(process.env.LF_JOBS==='off'?'LF_JOBS':undefined);
  const now=()=>imapDeps.now?imapDeps.now():new Date();
  // Migration files are fixed for the life of the process, so once the
  // database is current it stays current; only a pending result is rechecked.
  let migrated=false;
  const pending=async()=> { if(migrated)return false; migrated=!await migrationsPending(systemDb); return !migrated; };
  return {
    add,
    async listPacks(session: Session) {
      await scoped(session, db => authorizeWorkspace(db, session));
      if (!(await features(systemDb)).values.packs) return [];
      return packSummaries(systemDb, session.workspaceId);
    },
    async addPack(session: Session, packId: string) {
      await scoped(session, db => authorizeWorkspace(db, session));
      if (!(await features(systemDb)).values.packs) throw new UiNotFound('That starter pack is not available.');
      try {
        return await addPack(systemDb, session.workspaceId, packId);
      } catch (error) {
        if (error instanceof PackNotFoundError) throw new UiNotFound(error.message);
        throw error;
      }
    },
    async removePack(session: Session, packId: string) {
      await scoped(session, db => authorizeWorkspace(db, session));
      if (!(await features(systemDb)).values.packs) throw new UiNotFound('That starter pack is not available.');
      try {
        return await removePack(systemDb, session.workspaceId, packId);
      } catch (error) {
        if (error instanceof PackNotFoundError) throw new UiNotFound(error.message);
        throw error;
      }
    },
    /** First run in the browser: anonymous, guarded by the one-time token printed to the log. */
    firstRun: {
      async state(token:string|undefined):Promise<'open'|'invalid'|'closed'|'pending'> {
        return await pending() ? 'pending' : firstRunState(systemDb,token);
      },
      async create(token:string,input:FirstRunInput) {
        return await pending() ? 'invalid' as const : createFirstAdmin(systemDb,token,input);
      },
      async hasAccounts() { return hasAccounts(systemDb); },
      async legalSettings() { return loadLegalSettings(systemDb); },
    },
    async previewFilter(session:Session,file:FilterFile,mode:ImportMode) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return previewFilterReadOnly(systemDb,session.workspaceId,file,mode);
    },
    async applyFilter(session:Session,file:FilterFile,mode:ImportMode,token:string) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return applyFilter(systemDb,session.workspaceId,session.userId,file,mode,token,await models());
    },
    async proposeInterests(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if(await pending()||!jobsEnabled())throw new Error('Jobs unavailable');
      return requestProposals(systemDb,session.workspaceId,session.userId);
    },
    async reviewInterest(session:Session,id:string,accept:boolean,input?:unknown) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return reviewProposal(systemDb,session.workspaceId,session.userId,id,accept,input);
    },
    async previewInterests(session:Session,day:string) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return previewInterests(systemDb,session.workspaceId,day,await models());
    },
    async migrationsPending(session:Session) {
      if(migrated)return false;
      await scoped(session,db=>authorizeWorkspace(db,session));
      return pending();
    },
    jobsEnabled,
    jobsOff,
    now,
    /**
     * Whether hosted-service features (#17) are turned on for this instance.
     * #17 models hosted mode via feature flags (`billing`, `quotas`) rather than a
     * separate toggle; opening `signup` alone on a self-hosted instance does not
     * make it hosted.
     */
    async isHosted(session: Session) {
      await scoped(session, db => authorizeWorkspace(db, session));
      const f = (await features(systemDb)).values;
      return f.billing || f.quotas;
    },
    /** Whether quotas are on (hosted onboarding gate per #20). */
    async quotasOn(session: Session) {
      await scoped(session, db => authorizeWorkspace(db, session));
      return (await features(systemDb)).values.quotas;
    },
    /**
     * Ensure a default morning schedule (06:00 local) exists and aligns with the reader's
     * chosen time zone when reader_schedules is enabled. Never overrides an already-run or
     * manually customized schedule.
     */
    async ensureOnboardingSchedule(session: Session, timezone: string) {
      await scoped(session, db => authorizeWorkspace(db, session));
      if (!(await features(systemDb)).values.reader_schedules) return;
      const currentNow = now();
      await systemDb.transaction().execute(async trx => {
        const existing = (await sql<{ enabled: boolean; local_time: string; last_outcome: string | null }>`
          select enabled, local_time, last_outcome from edition_schedule
          where workspace_id = ${session.workspaceId} for update
        `.execute(trx)).rows[0];
        if (!existing) {
          const last = latestPastSlot(currentNow, DEFAULT_TIME, timezone);
          await sql`insert into edition_schedule(workspace_id, enabled, local_time, last_day)
            values (${session.workspaceId}, true, ${DEFAULT_TIME}, ${last})
            on conflict (workspace_id) do nothing`.execute(trx);
        } else if (existing.enabled && existing.last_outcome === null) {
          const last = latestPastSlot(currentNow, existing.local_time, timezone);
          await sql`update edition_schedule set last_day = ${last}, updated_at = now()
            where workspace_id = ${session.workspaceId}`.execute(trx);
        }
      });
    },
    /** Whether a newly signed-in verified hosted reader should continue hosted onboarding (#20). */
    async shouldEnterHostedOnboarding(session: Session): Promise<boolean> {
      if (session.emailVerified === false) return false;
      if (await this.isAdmin(session)) return false;
      if (!(await features(systemDb)).values.quotas) return false;
      const row = (await sql<{ has_sources: boolean; has_edition: boolean; timezone_set: boolean; extras_done: boolean }>`select
        (exists (select 1 from subscription where workspace_id = ${session.workspaceId} and ended_at is null)
          or exists (select 1 from source_credential where workspace_id = ${session.workspaceId} and disconnected_at is null)
          or exists (select 1 from newsletter_connection where workspace_id = ${session.workspaceId})
          or exists (select 1 from forwarding_address where workspace_id = ${session.workspaceId})) as has_sources,
        exists (select 1 from edition where workspace_id = ${session.workspaceId}) as has_edition,
        exists (select 1 from workspace_setting where workspace_id = ${session.workspaceId} and key = 'edition.timezone') as timezone_set,
        exists (select 1 from workspace_setting where workspace_id = ${session.workspaceId} and key = 'onboarding.extras_done' and value = 'true'::jsonb) as extras_done
      `.execute(systemDb)).rows[0];
      if (!row || row.has_edition) return false;
      return !row.has_sources || !row.timezone_set || !row.extras_done;
    },
    async modelConfig(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      const config=await models();
      if (!await this.isAdmin(session)) return {llm:config.articleSummary.model ? 'set' : '',embedding:config.embedding.model ? 'set' : '',llmUrl:'',embeddingUrl:''};
      return {llm:config.articleSummary.model,embedding:config.embedding.model,
        llmUrl:config.articleSummary.baseUrl?displayUrl(config.articleSummary.baseUrl):'',embeddingUrl:config.embedding.baseUrl?displayUrl(config.embedding.baseUrl):''};
    },
    async modelHealth(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));return health();
    },
    async isAdmin(session:Session) {
      try { await requireAdmin(session); return true; } catch(error) { if(error instanceof UiForbidden) return false; throw error; }
    },
    async modelNotice(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      const notice = await modelNotice(systemDb,session.workspaceId);
      if (notice && !await this.isAdmin(session)) return {...notice, text:'The embedding model changed. Recent stories may need to be re-embedded.'};
      return notice;
    },
    async instanceFeatures(session:Session) {
      await requireAdmin(session);
      const view = await features(systemDb);
      const history = (await sql<{key:string;old_value:unknown;new_value:unknown;created_at:Date}>`
        select key,old_value,new_value,created_at from instance_setting_change where key like 'feature.%' or key like 'prefetch.%' or key like 'mail.smtp.%' or key like 'legal%' or key like 'demo.%'
        order by created_at desc,id desc limit 12`.execute(systemDb)).rows;
      const plans = view.values.quotas ? await listPlans(systemDb) : [];
      return {...view, history, plans};
    },
    async billingView(session: Session) {
      await scoped(session, db => authorizeWorkspace(db, session));
      if (!await billingEnabled(systemDb)) return null;
      const view = await loadWorkspaceBilling(systemDb, session.workspaceId, { now: now() });
      if (!view) return null;
      const config = stripeConfig(process.env).config;
      return { ...view, availablePrices: config ? availablePriceKeys(config) : [] };
    },
    async billingToday(session: Session) {
      if (!await billingEnabled(systemDb)) return null;
      await scoped(session, db => authorizeWorkspace(db, session));
      const view = await loadWorkspaceBilling(systemDb, session.workspaceId, { now: now() });
      return view?.summary ?? null;
    },
    async startBillingCheckout(session: Session, priceKey: string, publicBaseUrl: string) {
      await scoped(session, db => authorizeWorkspace(db, session));
      const account = (await sql<{ email: string }>`select email from login_identity where user_id = ${session.userId}`.execute(systemDb)).rows[0];
      if (!account) throw new Error('Account not found.');
      return startCheckout(systemDb, {
        workspaceId: session.workspaceId, userId: session.userId, email: account.email,
        priceKey: priceKey || undefined, publicBaseUrl,
      });
    },
    async startBillingPortal(session: Session, publicBaseUrl: string) {
      await scoped(session, db => authorizeWorkspace(db, session));
      return startPortal(systemDb, { workspaceId: session.workspaceId, publicBaseUrl });
    },
    async instanceBilling(session: Session) {
      await requireAdmin(session);
      const [settings, plans, config] = await Promise.all([
        loadBillingSettings(systemDb), listPlans(systemDb), billingConfigSummary(systemDb),
      ]);
      return { settings, plans, config, freeEnd: freeBetaEnd(settings.freeUntil) };
    },
    async saveInstanceBilling(session: Session, input: Partial<Record<keyof BillingSettings, unknown>>) {
      await requireAdmin(session);
      return saveBillingSettings(systemDb, input, session.userId);
    },
    async usageView(session:Session): Promise<WorkspaceUsage | null> {
      // Sessions resolved by the web auth carry the feature flag, so pages pay nothing when quotas are off.
      if(session.quotas===false)return null;
      if(session.quotas!==true&&!(await features(systemDb)).values.quotas)return null;
      await scoped(session,db=>authorizeWorkspace(db,session));
      return workspaceUsage(systemDb, session.workspaceId);
    },
    async saveInstanceFeatures(session:Session, input:Features) {
      await requireAdmin(session);
      await saveFeatures(systemDb,input,session.userId);
      await syncPrefetchSchedule(systemDb);
      await ensureBillingStarted(systemDb, now());
    },
    async demoSettings(session: Session) {
      await requireAdmin(session);
      return demoSettingsView(systemDb);
    },
    async saveDemoSettings(session: Session, workspaceId: string) {
      await requireAdmin(session);
      return saveDemoWorkspace(systemDb, workspaceId, session.userId);
    },
    async signupSettings(session:Session) {
      await requireAdmin(session);
      const [globalLimit, mail, legal] = await Promise.all([describeSignupGlobalLimit(systemDb), resolveMailSettings(systemDb), loadLegalSettings(systemDb)]);
      return { globalLimit, mailConfigured: mail.config !== null, legal };
    },
    async legalSettings(session: Session) {
      await requireAdmin(session);
      return loadLegalSettings(systemDb);
    },
    async saveInstanceLegal(session: Session, input: Partial<Record<LegalField, unknown>>) {
      await requireAdmin(session);
      return saveLegalSettings(systemDb, input, session.userId);
    },
    async saveSignupGlobalLimit(session:Session, raw:unknown) {
      await requireAdmin(session);
      return saveSignupGlobalLimit(systemDb, raw, session.userId);
    },
    async waitlistAdminView(session:Session) {
      await requireAdmin(session);
      const { listWaitlist } = await import('../../signup/waitlist.ts');
      return listWaitlist(systemDb);
    },
    async inviteWaitlist(session:Session, opts: { oldest?: number; ids?: string[] }) {
      await requireAdmin(session);
      const { inviteWaitlist } = await import('../../signup/waitlist.ts');
      return inviteWaitlist(systemDb, { ...opts, actorUserId: session.userId, source: 'console' });
    },
    async inviteWaitlistAddress(session:Session, email: string) {
      await requireAdmin(session);
      const { inviteWaitlistAddress } = await import('../../signup/waitlist.ts');
      return inviteWaitlistAddress(systemDb, email, { actorUserId: session.userId, source: 'console' });
    },
    async removeWaitlist(session:Session, selector: { id?: string; email?: string }) {
      await requireAdmin(session);
      const { removeWaitlistByOperator } = await import('../../signup/waitlist.ts');
      return removeWaitlistByOperator(systemDb, selector, { actorUserId: session.userId, source: 'console' });
    },
    async instancePrefetch(session:Session) {
      await requireAdmin(session);
      const [enabled, settings, state] = await Promise.all([
        sharedPrefetchEnabled(systemDb), prefetchSettings(systemDb), loadPrefetchState(systemDb),
      ]);
      const waiting = enabled ? await sharedWaitingCount(systemDb) : 0;
      return {
        values: settings.values,
        environment: settings.environment,
        enabled,
        state,
        waiting,
        rate: { chat: backgroundRequestRate('chat'), embedding: backgroundRequestRate('embedding') },
      };
    },
    async saveInstancePrefetch(session:Session, input:PrefetchSettings) {
      await requireAdmin(session);
      const saved = await savePrefetchSettings(systemDb, input, session.userId);
      await applyPrefetchModelLimits(systemDb);
      return saved;
    },
    async editionMailSettings(session: Session) {
      await scoped(session, db => authorizeWorkspace(db, session));
      return editionMailView(systemDb, session.userId);
    },
    async saveEditionMailSetting(session: Session, enabled: boolean) {
      await scoped(session, db => authorizeWorkspace(db, session));
      return setEditionMailEnabled(systemDb, session.userId, enabled);
    },
    async mailView(session: Session) {
      await requireAdmin(session);
      const [view, resolved, counts, admin] = await Promise.all([
        describeMailSettings(systemDb),
        resolveMailSettings(systemDb),
        recentMailCounts(systemDb),
        sql<{ email: string }>`select l.email from login_identity l where l.user_id = ${session.userId}`.execute(systemDb),
      ]);
      return { ...view, reason: resolved.problem, counts, adminEmail: admin.rows[0]?.email ?? '' };
    },
    async saveMailSettings(session: Session, input: MailInput) {
      await requireAdmin(session);
      await saveSmtpSettings(systemDb, input, session.userId);
    },
    async testMail(session: Session) {
      await requireAdmin(session);
      const admin = (await sql<{ email: string }>`select l.email from login_identity l
        where l.user_id = ${session.userId}`.execute(systemDb)).rows[0];
      if (!admin) throw new Error('Account not found.');
      return sendTestMessage(systemDb, { to: admin.email, userId: session.userId, workspaceId: session.workspaceId });
    },
    async instanceFetchPolicy(session:Session) {
      await requireAdmin(session);
      return { ...(await fetchPolicy(systemDb)), environment: !!process.env.LF_FETCH_INFO_URL?.trim() };
    },
    async saveInstanceFetchPolicy(session:Session, input:FetchPolicy) {
      await requireAdmin(session);
      const current = await fetchPolicy(systemDb);
      await saveFetchPolicy(systemDb, { ...input, infoUrl: !process.env.LF_FETCH_INFO_URL?.trim() ? input.infoUrl : current.infoUrl }, session.userId);
    },
    async accountDeletionStatus(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return { lastAdmin: await isLastInstanceAdmin(systemDb, session.userId) };
    },
    async deleteAccount(session:Session,password:string) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return deleteAccountInDb(systemDb, session.userId, {password});
    },
    async exportAccountData(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return exportAccount(systemDb, session.workspaceId, session.userId);
    },
    async importAccountData(session:Session, zip:Buffer) {
      await requireAdmin(session);
      return importAccountExport(systemDb, session.workspaceId, session.userId, zip, await models());
    },
    async readerSchedulesEnabled(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return (await features(systemDb)).values.reader_schedules;
    },
    async saveOwnSchedule(session:Session,input:{enabled:boolean;time:string}) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if (!(await features(systemDb)).values.reader_schedules) throw new UiForbidden();
      await saveWorkspaceSchedule(systemDb,session.workspaceId,input,session.userId,now());
    },
    async scheduleView(session:Session) {
      await requireAdmin(session);
      const [hours,lead]=await Promise.all([catchUpHours(systemDb),leadMinutes(systemDb)]),current=now();
      return {hours,lead,workspaces:(await listSchedules(systemDb)).map(s=>({...s,next:nextSlot(s,s.timezone,current,hours,lead)}))};
    },
    async saveSchedule(session:Session,workspaceId:string,input:{enabled:boolean;time:string}) {
      await requireAdmin(session);
      await saveWorkspaceSchedule(systemDb,workspaceId,input,session.userId,now());
    },
    async saveCatchUp(session:Session,hours:number) {
      await requireAdmin(session);
      await setCatchUpHours(systemDb,hours);
    },
    async saveLead(session:Session,minutes:number) {
      await requireAdmin(session);
      await setLeadMinutes(systemDb,minutes);
    },
    /** This workspace's schedule, for Today; any member may see it. */
    async scheduleFor(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      const [row]=await listSchedules(systemDb,session.workspaceId);
      const hours=await catchUpHours(systemDb),lead=await leadMinutes(systemDb);
      return row?{...row,next:nextSlot(row,row.timezone,now(),hours,lead)}:null;
    },
    async modelsView(session:Session) {
      await requireAdmin(session);
      const config=await models();
      return {...await describeModels(systemDb,imapDeps.enrich),job:await latestEmbeddingJob(systemDb),
        stale:config.embedding.model?await staleRecentCount(systemDb,config.embedding.model):0,
        usage:await usageTotals(systemDb), priceHistory:await priceHistory(systemDb)};
    },
    async saveModels(session:Session,endpoint:Endpoint,input:EndpointInput) {
      await requireAdmin(session);
      return saveEndpoint(systemDb,endpoint,input,session.userId,imapDeps.enrich);
    },
    async resetModels(session:Session,endpoint:Endpoint) {
      await requireAdmin(session);
      return resetEndpoint(systemDb,endpoint,session.userId,imapDeps.enrich);
    },
    /** One small request to an endpoint, with the form's values (unsaved) over the current ones. */
    async checkModel(session:Session,endpoint:Endpoint,input:{baseUrl:string;model:string;apiKey?:string}) {
      await requireAdmin(session);
      const config=await models();
      const current=endpoint==='chat'?config.articleSummary:config.embedding;
      // The same URL rules as saving: http(s) only, no credentials, query or fragment in it.
      let baseUrl:string;
      try { baseUrl=validBaseUrl(input.baseUrl); } catch (error) {
        if (error instanceof ModelSettingsError) return {ok:false,kind:'url' as const,message:error.message};
        throw error;
      }
      const cfg={baseUrl,model:input.model.trim(),apiKey:input.apiKey?.trim()||current.apiKey};
      return endpoint==='chat'?checkChat(cfg):checkEmbedding(cfg);
    },
    async dismissModelNotice(session:Session) {
      await requireAdmin(session);
      await dismissNotice(systemDb);
    },
    async reembed(session:Session) {
      await requireAdmin(session);
      if(await pending()||!jobsEnabled())throw new Error('Jobs unavailable');
      const config=await models();
      if(!config.embedding.model)throw new Error('No embedding model');
      return requestReembed(systemDb,session.userId,config.embedding.model);
    },
    async requestRun(session:Session,day:string,steps:readonly StepName[]=STEPS,refreshHn=false) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if(await pending()||!jobsEnabled())throw new Error('Jobs unavailable');
      return requestRun(systemDb,session.workspaceId,session.userId,day,steps,refreshHn);
    },
    async stopRun(session:Session,id:string) {
      const row=await scoped(session,async db=> {
        await authorizeWorkspace(db,session);
        return (await sql<{id:string}>`select id from pipeline_run where id::text=${id} and workspace_id=${session.workspaceId}`.execute(db)).rows[0];
      });
      if(!row)throw new UiNotFound();
      await cancelRun(systemDb,session.workspaceId,row.id);
    },
    async subscribeHn(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      await withSystem(systemDb,async db=> {
        const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope) values('hn','hacker-news','hn:front','shared')
          on conflict(key) where scope='shared' do update set updated_at=now() returning id`.execute(db)).rows[0]!;
        await sql`insert into subscription(workspace_id,source_id) values(${session.workspaceId},${source.id})
          on conflict(workspace_id,source_id) do update set ended_at=null`.execute(db);
      });
    },
    socialAvailable: secretsAvailable,
    pythonAvailable: () => pythonAvailable(imapDeps),
    async mailboxInfo(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return mailboxInfo(systemDb,session.workspaceId);
    },
    /** Whether a forwarding address exists, for the Today checklist. */
    async hasForwarding(session:Session):Promise<boolean> {
      return scoped(session,async db=> {
        await authorizeWorkspace(db,session);
        return (await currentAddress(db,session.workspaceId))!==null;
      });
    },
    async saveMailbox(session:Session,settings:MailSettings,password:string) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return saveMailbox(systemDb,session.workspaceId,session.userId,settings,password);
    },
    async testMailbox(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      const mailbox=await unlockMailbox(systemDb,session.workspaceId);
      if(!mailbox)throw new Error('Mailbox not connected');
      return runMailbox(mailbox.settings,mailbox.password,{test:true,workspace:session.workspaceId,
        source:mailbox.source_id,coreUrl:'http://127.0.0.1'},imapDeps);
    },
    /** What the Newsletters page shows, or null when this instance has no inbound domain. */
    async forwardingView(session:Session):Promise<ForwardingView|null> {
      const domain=inboundDomain();
      if(!domain||!forwardingEnabled())return null;
      return scoped(session,async db=> {
        await authorizeWorkspace(db,session);
        const address=await currentAddress(db,session.workspaceId);
        return {address:address?formatAddress(address.localPart,domain):null,
          messages:address?await recentMessages(db,session.workspaceId,now()):[]};
      });
    },
    async createForwarding(session:Session):Promise<boolean> {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if(!forwardingEnabled())return false;
      await createAddress(systemDb,session.workspaceId,session.userId);
      return true;
    },
    async rotateForwarding(session:Session):Promise<boolean> {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if(!forwardingEnabled())return false;
      await rotateAddress(systemDb,session.workspaceId,session.userId);
      return true;
    },
    async disableForwarding(session:Session):Promise<void> {
      await scoped(session,db=>authorizeWorkspace(db,session));
      await disableAddress(systemDb,session.workspaceId);
    },
    authorizeAccount,
    async socialList(session:Session) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return listSocial(systemDb,session.workspaceId);
    },
    async socialConnect(session:Session,network:string,identity:string,secret:string) {
      await scoped(session,db=>authorizeWorkspace(db,session));
      if(session.quotas!==false)await checkSocialAccountAllowed(systemDb,session.workspaceId);
      const trimmed=trimCredential(secret);
      if(network==='bluesky') return new Bluesky(socialDeps).connect(systemDb,session.workspaceId,session.userId,identity,trimmed);
      if(network==='mastodon') return new Mastodon(socialDeps).connect(systemDb,session.workspaceId,session.userId,identity,trimmed);
      throw new SocialError();
    },
    async socialDisconnect(session:Session,id:string) {
      const authorized=await authorizeAccount(session,id);
      await disconnectCredential(systemDb,session.workspaceId,authorized);
    },
    async socialFetch(session:Session,id:string) {
      const authorized=await authorizeAccount(session,id);
      return fetchSocial(systemDb,session.workspaceId,{accountId:authorized},socialDeps);
    },
    async socialToggle(session:Session,id:string,enabled:boolean) {
      const row=await scoped(session,async db=> {
        await authorizeWorkspace(db,session);
        return (await sql<{id:string}>`select id from social_feed where id::text=${id}
          and workspace_id=${session.workspaceId}`.execute(db)).rows[0];
      });
      if(!row) throw new UiNotFound();
      await sql`update social_feed set enabled=${enabled} where id=${row.id} and workspace_id=${session.workspaceId}`.execute(systemDb);
    },
    async socialLists(session:Session,id:string) {
      return socialOperation(session,id,(account,client)=>client.lists(systemDb,account));
    },
    async socialAdd(session:Session,id:string,input:string,kind:string) {
      return socialOperation(session,id,(account,client)=> {
        if(account.network==='bluesky'&&['custom','list'].includes(kind) || account.network==='mastodon'&&['hashtag','list'].includes(kind))
          return client.addFeed(systemDb,account,input,kind==='list');
        throw new SocialError();
      });
    },
    async resubscribe(session:Session, id:string) {
      const authorized = await scoped(session,async db=> {
        await authorizeWorkspace(db,session);
        return authorizeFeed(db,session,id,true);
      });
      await withSystem(systemDb,async db=> {
        if(!await resubscribeFeed(db,session.workspaceId,authorized.id))throw new UiNotFound();
      });
    },
    async consoleDiskFree() {
      if (imapDeps.diskFree) return imapDeps.diskFree();
      try {
        const stats = await statfs('/');
        return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) };
      } catch {
        return { freeBytes: null, totalBytes: null };
      }
    },
    async consoleDatabaseSize(): Promise<number> {
      if (imapDeps.databaseSize) return imapDeps.databaseSize();
      return currentDatabaseSize(systemDb);
    },
    async createFeedToken(session: Session, name: string): Promise<string> {
      if (!name.trim() || name.trim().length > 100) throw new Error('invalid name');
      await scoped(session,db=>authorizeWorkspace(db,session));
      const token=generateToken();
      await sql`insert into api_token(user_id,workspace_id,name,scopes,token_hash)
        values(${session.userId},${session.workspaceId},${name.trim()},array['feed'],${hashToken(token)})`.execute(systemDb);
      return token;
    },
    async createDevice(session: Session, name: string): Promise<string> {
      if (!name.trim() || name.trim().length > 100) throw new Error('invalid device name');
      await scoped(session, db => authorizeWorkspace(db, session));
      const token = generateToken();
      await withSystem(systemDb, db => sql`insert into api_token(user_id,workspace_id,name,scopes,token_hash)
        values (${session.userId},${session.workspaceId},${name.trim()},array['ingest'],${hashToken(token)})`.execute(db));
      return token;
    },
    async preview(session: Session, day: string): Promise<string | null> {
      await scoped(session,db=>authorizeWorkspace(db,session));
      return withSystem(systemDb,async db=> {
        await sql`set transaction read only`.execute(db);
        const result=await buildEditionForWorkspace(db,session.workspaceId,day,{
          dryRun:true,waitMs:0,linkSecret:'',publicBaseUrl:'',enrichConfig:await models(),
        });
        return result?.html ?? null;
      });
    },
    discover: (url: string) => discoverFeeds(url,deps),
    async import(session: Session, xml: string) {
      await scoped(session,db => authorizeWorkspace(db,session));
      return importOpmlReport(xml, async feed => {
        const url = normalizeFeedUrl(feed.url); const personal = isPersonalFeed(url);
        const exists = await scoped(session, async db => (await sql`select sub.id from subscription sub join source s on s.id=sub.source_id
          where sub.workspace_id=${session.workspaceId} and sub.ended_at is null and s.config->>'url'=${url}
          and (s.scope='shared' or s.owner_workspace_id=${session.workspaceId})`.execute(db)).rows.length > 0);
        if (exists) return personal ? 'Already subscribed · personal' : 'Already subscribed';
        await add(session,url,{...feed,personal});
        return personal ? 'New subscription · detected as personal' : 'New subscription';
      });
    },
    async fetch(session: Session, subscriptionId: string) {
      const claim = await scoped(session,async db => {
        const authorized = await authorizeFeed(db,session,subscriptionId);
        return withSystem(systemDb,async system => {
          // Atomic global claim; the short transaction ends before network I/O.
          return (await sql<{id: string; config: FeedConfig}>`update source set ui_last_fetch_at=now()
            where id=${authorized.source_id}
              and (ui_last_fetch_at is null or ui_last_fetch_at<now()-interval '5 minutes')
              -- A reader's retry skips our own error backoff and dead status, never a server's Retry-After.
              and (coalesce(config->>'lastStatus','')<>'429' or config->>'nextPollAt' is null
                or (config->>'nextPollAt')::timestamptz<=now())
            returning id,config`.execute(system)).rows[0];
        });
      });
      if (!claim) return 'Fetch deferred: please wait five minutes between fetches of a feed, or until the time the feed’s server asked us to wait for.';
      // No transaction or row lock spans the poll. The existing poller uses
      // short statements for ingest/status writes on this one claimed source.
      const result = await pollSource(systemDb,{id:claim.id,config:{...claim.config,nextPollAt:undefined,dead:false}},deps);
      if (result.deferred) {
        await sql`update source set ui_last_fetch_at=null where id=${claim.id}`.execute(systemDb);
        return `Fetch deferred: ${result.deferred.reason}. Next try ${momentInWords(result.deferred.until, 'UTC')}.`;
      }
      return result.error ? `The fetch failed: ${result.error}. Check the address or try again later.` :
        `Fetch complete: ${result.accepted} new items, ${result.updated} updated.`;
    },
  };
}
export type SystemActions = ReturnType<typeof createSystemActions>;
