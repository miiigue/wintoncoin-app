'use strict';
const { Interface, parseUnits } = require('ethers');

// The amount describes this confirmed operation, never a fresh/latest profile
// nor an earned score. Creation shares the operation's SQL commit.
async function enqueueConfirmed(client, operation) {
    const { wallet, value } = operation.projection;
    if (!/^\d+(?:\.\d{1,6})?$/.test(String(value))) throw new Error('Importe confirmado inválido.');
    const expectedCalls = ['uint128', 'uint256'].map(type => new Interface([
        `function setCreditLimit(address,${type})`
    ]).encodeFunctionData('setCreditLimit', [wallet, parseUnits(String(value), 6)]));
    if (!expectedCalls.some(data => data.toLowerCase() === operation.payload?.data?.toLowerCase())) {
        throw new Error('El importe notificado no coincide con la operación.');
    }
    const step = operation.steps?.at(-1);
    if (!step?.confirmed || !step.hash || !step.blockHash) throw new Error('Falta recibo confirmado.');
    const identity = await client.query('SELECT id, username FROM users WHERE LOWER(web3_wallet_address)=LOWER($1)', [wallet]);
    if (identity.rowCount !== 1) throw new Error('La identidad requiere conciliación.');
    const user = identity.rows[0];
    const payload = {
        title: 'Actualización de límite RED confirmada',
        body: `La operación confirmada estableció tu límite efectivo en ${value} RED. Consulta tu billetera para ver el límite vigente.`,
        tag: `credit-confirmed-${operation.id}`,
        data: { url: '/wallet' }
    };
    const inserted = await client.query(`INSERT INTO credit_notification_outbox
        (operation_id,user_id,confirmed_limit,tx_hash,block_hash,payload)
        VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id`,
    [operation.id, user.id, String(value), step.hash, step.blockHash, JSON.stringify(payload)]);
    if (inserted.rowCount) {
        await client.query('INSERT INTO notifications (recipient_username,message) VALUES($1,$2)', [user.username, payload.body]);
    }
}

async function tick(pool, { send = (...args) => require('./notificationService').sendNotificationToUser(...args) } = {}) {
    const { locked } = require('./chainOperationStore');
    const batch = await pool.query(`SELECT operation_id FROM credit_notification_outbox
        WHERE status='pending' AND next_attempt_at<=NOW() ORDER BY next_attempt_at,operation_id LIMIT 20`);
    let processed = 0;
    for (const item of batch.rows) {
        try {
            await locked(pool, `credit-notification:${item.operation_id}`, async client => {
                const selected = await client.query(`SELECT * FROM credit_notification_outbox
                    WHERE operation_id=$1 AND status='pending' AND next_attempt_at<=NOW()`, [item.operation_id]);
                const row = selected.rows[0];
                if (!row) return;
                // Persist retry time before I/O so a process crash leaves a retryable item.
                const delay = Math.min(3600, 15 * 2 ** Math.min(Number(row.attempts), 8));
                await client.query(`UPDATE credit_notification_outbox SET attempts=attempts+1,
                    next_attempt_at=NOW()+($2 * INTERVAL '1 second') WHERE operation_id=$1`, [row.operation_id, delay]);
                try {
                    const result = await send(row.user_id, row.payload, 'TRANSACTIONAL');
                    if (!result || result.error || !Number.isSafeInteger(result.sent) || result.sent < 0 ||
                        !Number.isSafeInteger(result.failed) || result.failed !== 0) throw new Error('PUSH_DELIVERY_FAILED');
                    const status = result.sent > 0 ? 'delivered' : 'unsubscribed';
                    await client.query(`UPDATE credit_notification_outbox SET status=$2,last_error=NULL,
                        delivered_at=CASE WHEN $2='delivered' THEN NOW() ELSE NULL END WHERE operation_id=$1`, [row.operation_id, status]);
                } catch {
                    await client.query("UPDATE credit_notification_outbox SET last_error='PUSH_DELIVERY_FAILED' WHERE operation_id=$1", [row.operation_id]);
                }
                processed++;
            });
        } catch (err) {
            if (err.status !== 409) throw err;
        }
    }
    // Push is at-least-once: a crash after provider acceptance can resend. A stable
    // browser tag reduces duplicates; the in-app entry is transactionally unique.
    return { processed };
}

module.exports = { enqueueConfirmed, tick };
