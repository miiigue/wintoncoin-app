'use strict';

const deployment = require('./marketplaceDeployment');
const MAX_TRACKED = 48;
const PAGE_SIZE = 20;
const MAX_ATTEMPTS = 12;
const jobs = new Map();
const hints = new Map();
let after = null;
let recoveryService;
let active = 0;
let verifiedUntil = 0;

function enabled() {
    if (process.env.IS_DEMO_ENV !== 'true' || process.env.WINTON_ENVIRONMENT_ID !== 'demo') return false;
    try {
        // Avoid synchronous manifest I/O on every screen refresh. The write
        // gate independently validates each broadcast, never using this hint.
        if (Date.now() < verifiedUntil) return true;
        const config = deployment.configuration();
        if (config.epoch !== 'V6_DEMO' || String(config.chainId) !== '11155420') return false;
        verifiedUntil = Date.now() + 1000;
        return true;
    } catch {
        return false;
    }
}

// A transient UI hint only. Never use this cache for authorization or progress.
function hint(id) {
    const entry = hints.get(id);
    if (entry && entry.expires > Date.now()) return entry.value;
    hints.delete(id);
    return null;
}

function remember(id, value) {
    hints.delete(id);
    if (!value) return;
    if (hints.size >= 256) hints.delete(hints.keys().next().value);
    hints.set(id, {value, expires: Date.now() + 30000});
}

function schedule(job, delay) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => run(job), delay);
    job.timer.unref?.();
}

async function run(job) {
    if (active >= 2) return schedule(job, 250);
    active++;
    job.running = true;
    let delay = null;
    try {
        const result = await job.service.activationStatus(job.userId, job.id);
        remember(job.id, null);
        if (result.success || result.requiresSignature || result.migration) return;
        if (result.busy || result.deferred) {
            const {busy, code, deferred, deferredCode, retryAfterMs, message} = result;
            remember(job.id, {busy, code, deferred, deferredCode, retryAfterMs, message});
            if (['402', '429'].includes(String(deferredCode))) return;
            delay = Math.max(1500, Number(retryAfterMs) || 4000);
        } else if (result.state === 'pending' || result.state === 'prepared') {
            delay = result.state === 'pending' ? 1500 : 0;
        }
    } catch {
        // Unknown errors stop fast retries. Durable recovery rechecks all gates.
        remember(job.id, {deferred:true, deferredCode:'ACTIVATION_REVIEW',
            message:'No se pudo completar la activación. Consulta de nuevo o solicita ayuda con tu referencia.'});
        console.warn('[activation-follow] Revisión pendiente', {ref:String(job.id).slice(0,8)});
    } finally {
        active--;
        job.running = false;
        // A user authorization may arrive while we are discovering a signature is needed.
        if (job.again) {
            job.again = false;
            delay = 0;
        }
        if (delay === null || ++job.attempts >= MAX_ATTEMPTS) jobs.delete(job.id);
        else schedule(job, delay);
    }
}

// Keep only bounded scheduling hints in memory. The operation store owns the
// signer lock, receipt reconciliation and persistent progress across restarts.
function enqueue(service, userId, id, recovery) {
    const existing = jobs.get(id);
    if (existing) {
        if (!recovery && existing.running) existing.again = true;
        return false;
    }
    if (jobs.size >= MAX_TRACKED) return false;
    const job = {service, userId, id, attempts:0};
    jobs.set(id, job);
    schedule(job, 0);
    return true;
}

function wake(service, userId, id) {
    if (!enabled() || String(service?.config?.chainId) !== '11155420' || !userId || !id) return false;
    return enqueue(service, userId, id, false);
}

async function recover(pool, service) {
    if (!enabled() || jobs.size >= MAX_TRACKED) return;
    if (!service) {
        recoveryService ||= new (require('./recoverableAccounts').RecoverableAccounts)(pool);
        service = recoveryService;
    }
    if (String(service.config.chainId) !== '11155420') return;
    // As in paymentFollow, a rotating cursor prevents old stalled rows from
    // starving newer ones. Approved legacy migrations have their own worker.
    const limit = Math.min(PAGE_SIZE, MAX_TRACKED - jobs.size);
    const {rows} = await pool.query(`SELECT o.id, o.user_id FROM chain_operations o
        JOIN account_identities i ON i.user_id=o.user_id
        JOIN smart_accounts a ON a.identity_id=i.id AND a.chain_id=o.chain_id
            AND a.address=o.payload->>'account' AND a.state='prepared'
        WHERE o.kind='accountActivation' AND o.chain_id='11155420'
            AND o.payload->>'manifestHash'=$1 AND ($2::uuid IS NULL OR o.id>$2::uuid)
            AND (o.state='pending'
                OR (o.state='prepared' AND jsonb_array_length(o.steps)<2)
                OR (o.state='confirmed' AND (o.payload->>'migrationApproved') IS DISTINCT FROM 'true'))
        ORDER BY o.id LIMIT $3`, [service.config.hash, after, limit]);
    after = rows.length === limit ? rows.at(-1).id : null;
    for (const row of rows) {
        enqueue(service, row.user_id, row.id, true);
    }
}

module.exports = {enabled, wake, recover, hint};
