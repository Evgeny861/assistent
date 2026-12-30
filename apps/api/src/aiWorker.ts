import type { Database } from 'better-sqlite3';
import type { Routing } from './llmProvider.js';
import { createHash } from 'node:crypto';
import { cloudAllowed } from './llmProvider.js';
import { pinPolicy } from './dataPolicy.js';
import { isTelegramUserAllowed } from './auth.js';
import { localJobs, uuid, type Offer, type Issued } from './localJobs.js';
import { applyClassification, classificationSchema, classifyEntry } from './classifier.js';

// Trusted synthetic adapter only. The admission callback sees no entry text.
export interface TestLocalClassifier {
  owner:string; device:string; boot:string; timeoutMs:number;
  // Separate synthetic sink. Never pass the local offer, tags or context.
  cloudMock?(nonce:string, text:string):Promise<{reservation:string; value:unknown}>;
  admit(offer:Readonly<Offer>):Promise<{lease:string; status:'busy'|'unavailable'|'ready'; reservation?:string}>;
  infer(grant:Readonly<Issued>, text:string):Promise<{lease:string; reservation:string; value:unknown}>;
}

async function bounded<T>(call:Promise<T>, ms:number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([call,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Local timeout')),ms);
    })]);
  } finally { clearTimeout(timer); }
}

const DEFAULTS = { pollMs: 5_000, maxAttempts: 5, concurrency: 2 };
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 30 * 60_000;
const BATCH = 8;

type AiRow = { id: string; owner_id: string; original_text: string; title: string; kind: string; project: string; tags: string; ai_state: string; updated_at: string; ai_attempts: number };

// Recovers entries left in ai_state='pending' (e.g. after a crash or restart) and
// retries unclassified entries with exponential backoff. Single process by design:
// the in-flight set guarantees one entry is never classified in parallel.
// Never deletes or modifies original_text.
export class AiWorker {
  private inFlight = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private opts: Required<typeof DEFAULTS>;

  constructor(private db: Database, opts: Partial<typeof DEFAULTS> = {}, private readonly route?: Routing,
    private readonly testLocal?: TestLocalClassifier) {
    this.opts = { ...DEFAULTS, ...opts };
    // Owner-wide epochs invalidate sibling in-flight results on any write.
    if (testLocal) this.opts.concurrency = 1;
  }

  start(): boolean {
    if (this.timer) return true;
    const adapter = this.testLocal;
    if (adapter && (this.route || !/^[1-9][0-9]*$/.test(adapter.owner) ||
        !isTelegramUserAllowed(adapter.owner) || !uuid(adapter.device) || !uuid(adapter.boot) ||
        !Number.isInteger(adapter.timeoutMs) || adapter.timeoutMs < 1 || adapter.timeoutMs > 10000)) return false;

    // A nested transaction could roll back after dispatch. Commit the mode first.
    if (this.db.inTransaction) return false;
    const mode = adapter ? 'test-local' : 'legacy';
    const admitted = this.db.transaction(() => {
      this.db.prepare(`INSERT INTO classifier_worker_mode(singleton,mode) VALUES(1,?)
        ON CONFLICT(singleton) DO NOTHING`).run(mode);
      return this.db.prepare('SELECT mode FROM classifier_worker_mode WHERE singleton=1').pluck().get() === mode;
    }).immediate();
    if (!admitted) return false;

    // Recover pending work right after startup instead of waiting for the first tick.
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs);
    void this.tick();
    this.timer.unref?.();
    return true;
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // Wake the worker right after a new pending entry is committed (POST /
  // Telegram save), so classification is prompt instead of waiting for the
  // next 5 s tick. The periodic timer remains as the crash-recovery safety net.
  kick(): void {
    if (this.timer) void this.tick();
  }

  private backoffMs(attempts: number): number {
    return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_CAP_MS);
  }

  private async tick(): Promise<void> {
    try {
      const now = new Date().toISOString();
      const rows = this.db.prepare(
        `SELECT id, owner_id, ${this.testLocal ? "" : "original_text, title, kind, project, tags,"} ai_state, updated_at, ai_attempts
          FROM entries e WHERE ai_state='pending' AND (next_ai_at='' OR next_ai_at<=@now)
          AND (@injected=0 OR owner_id=@owner)
          AND NOT EXISTS (SELECT 1 FROM local_jobs j WHERE j.target=e.id AND j.owner=e.owner_id
            AND j.task='classifier' AND (@injected=0 OR j.revision<>e.updated_at OR j.deadline<=@ms
              OR j.state NOT IN ('pending','deferred','offered') OR j.untilMs>@ms))
          ORDER BY created_at ASC LIMIT ` + BATCH
      ).all({now,ms:Date.now(),injected:Number(!!this.testLocal),owner:this.testLocal?.owner ?? ''}) as AiRow[];
      for (const row of rows) {
        if (this.inFlight.size >= this.opts.concurrency) break;
        if (this.inFlight.has(row.id)) continue;
        this.inFlight.add(row.id);
        void this.process(row);
      }
      // Housekeeping: processed Telegram update marks older than 24h are no longer needed.
      this.db.prepare('DELETE FROM tg_updates WHERE processed_at < ?')
        .run(new Date(Date.now() - 24 * 3600 * 1000).toISOString());
    } catch {
      // Keep ticking: a failed pass must not kill the recovery loop.
    }
  }

  private async process(row: AiRow): Promise<void> {
    try {
      if (this.testLocal) return await this.processLocal(row,this.testLocal);
      // A ledger claim may have appeared after this batch was selected.
      if (this.db.prepare("SELECT 1 FROM local_jobs WHERE owner=? AND task='classifier' AND target=?")
        .get(row.owner_id,row.id)) return;
      const outcome = await classifyEntry(row, this.db, this.route);
      if (outcome === 'failed') {
        const attempts = row.ai_attempts + 1;
        if (attempts >= this.opts.maxAttempts) {
          this.db.prepare('UPDATE entries SET ai_state=\'failed\', ai_attempts=? WHERE id=? AND owner_id=? AND ai_state=\'pending\'')
            .run(attempts, row.id, row.owner_id);
        } else {
          this.db.prepare('UPDATE entries SET ai_attempts=?, next_ai_at=? WHERE id=? AND owner_id=? AND ai_state=\'pending\'')
            .run(attempts, new Date(Date.now() + this.backoffMs(attempts)).toISOString(), row.id, row.owner_id);
        }
      }
      // 'done'/'skipped' need no bookkeeping: the entry is either resolved or no longer pending.
    } finally {
      this.inFlight.delete(row.id);
    }
  }

  private async processLocal(row:AiRow, adapter:TestLocalClassifier) {
    const jobs=localJobs(this.db);
    const {owner,device,boot,timeoutMs,cloudMock}=adapter;
    const running=this.timer;
    if (!/^[1-9][0-9]*$/.test(owner) || this.route) return;
    const authorized=()=>running!==null && running===this.timer && adapter.owner===owner && owner===row.owner_id &&
      adapter.cloudMock===cloudMock && adapter.device===device && adapter.boot===boot && isTelegramUserAllowed(owner);
    let issued:Issued|undefined;
    try {
      if (!authorized() || !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>10000) return;
      const prior=this.db.prepare(`SELECT job FROM local_jobs WHERE owner=? AND task='classifier'
        AND target=? AND revision=?`).pluck().get(owner,row.id,row.updated_at) as string|undefined;
      const job=prior ? jobs.lookup(owner,prior) : jobs.enqueue(owner,'classifier',row.id,Date.now()+3600000,cloudMock?'entry-only':'local-only');
      if (!job || job.revision!==row.updated_at) return;
      const offer=jobs.offer(jobs.refresh(job) ?? job,device,boot);
      if (!offer) return;
      const reply=await bounded(adapter.admit(Object.freeze({...offer})),timeoutMs);
      if (!authorized() || reply.lease!==offer.lease) return;
      const cloud=reply.status==='unavailable';
      if (reply.status==='busy' || (cloud && !cloudMock)) {
        jobs.busy(offer,true);
        return;
      }
      if (cloud ? Object.keys(reply).some(k=>k!=='lease' && k!=='status') :
          reply.status!=='ready' || !reply.reservation) return;
      const policy:Routing=cloud ? pinPolicy(this.db,owner,{}, {entry:row.id}) : {policy:'local-only'};
      const payload=cloud ? jobs.issueCloudClassifier(offer) : jobs.issueClassifier(offer,reply.reservation!);
      if (!payload?.text) {
        if (cloud) jobs.busy(offer,true); // only if still offered and current
        return;
      }
      issued=payload.key;
      if (!authorized() || Buffer.byteLength(payload.text)>65536) return;
      let value:unknown;
      if (cloud) {
        if (!cloudMock || !cloudAllowed(policy)) return;
        const answer=await bounded(cloudMock(issued.reservation,payload.text),timeoutMs);
        if (!authorized() || !cloudAllowed(policy) || answer.reservation!==issued.reservation) return;
        value=answer.value;
      } else {
        const answer=await bounded(adapter.infer(Object.freeze({...issued}),payload.text),timeoutMs);
        if (!authorized() || answer.lease!==issued.lease || answer.reservation!==issued.reservation) return;
        value=answer.value;
      }
      const parsed=classificationSchema.strict().safeParse(value);
      if (!parsed.success) return;
      const digest=createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex');
      if (jobs.complete(issued,digest,()=>applyClassification({...row,tags:payload.tags},this.db,parsed.data,cloud?'cloud-mock':'local',!cloud,policy))
          ==='completed') issued=undefined;
    } catch {
      // No general retry/failure bookkeeping on this path. The ledger owns recovery.
    } finally {
      if (issued) try { jobs.unknown(issued); } catch { /* durable issued still fences replay */ }
    }
  }
}
