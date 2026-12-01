'use strict';
const { parseUnits, formatUnits } = require('ethers');

// Caller must share the KYC projection transaction. The unique referred identity
// freezes the amount at its first confirmed projection; retries cannot reprice it.
async function recordVerifiedReferral(client, userId, referrerId) {
    if (!referrerId || String(userId) === String(referrerId)) return;
    // Same row lock as scoring: KYC + its award become visible together, before
    // or after the episode snapshot, never halfway through baseline capture.
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [referrerId]);
    const existing = await client.query('SELECT amount FROM credit_referral_awards WHERE referred_user_id=$1', [userId]);
    if (existing.rows.length) return;
    const policy = await client.query("SELECT setting_value FROM app_settings WHERE setting_key='red_credit_referral'");
    const amount = String(policy.rows[0]?.setting_value ?? '5');
    if (!/^\d+(\.\d{1,6})?$/.test(amount) || parseUnits(amount, 6) > 100000000000000n) {
        throw new Error('Política de bono RED inválida; no se confirma la proyección KYC.');
    }
    await client.query(`INSERT INTO credit_referral_awards(referred_user_id,referrer_user_id,amount)
        VALUES($1,$2,$3) ON CONFLICT(referred_user_id) DO NOTHING`, [userId, referrerId, amount]);
}

async function snapshot(client, userId, episodeStart) {
    const result = await client.query(`SELECT COALESCE(SUM(amount),0)::text AS total,
        COUNT(*) FILTER (WHERE NOT baseline AND recorded_at >= to_timestamp($2))::integer AS after_start
        FROM credit_referral_awards awards
        JOIN users referred ON referred.id=awards.referred_user_id
        WHERE referrer_user_id=$1 AND referred.kyc_verified=TRUE`, [userId, episodeStart]);
    const row = result.rows[0];
    if (!row) throw new Error('No se pudo verificar el historial de bonos RED.');
    return { total: formatUnits(parseUnits(row.total, 6), 6), afterStart: Number(row.after_start) };
}
module.exports = { recordVerifiedReferral, snapshot };
