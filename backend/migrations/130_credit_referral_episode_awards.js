'use strict';
async function up(client) {
    await client.query(`CREATE TABLE IF NOT EXISTS credit_referral_awards (
        referred_user_id INTEGER PRIMARY KEY REFERENCES users(id),
        referrer_user_id INTEGER NOT NULL REFERENCES users(id),
        amount NUMERIC(24,6) NOT NULL CHECK (amount >= 0),
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        baseline BOOLEAN NOT NULL DEFAULT FALSE,
        CHECK (referred_user_id <> referrer_user_id)
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS credit_referral_awards_referrer
        ON credit_referral_awards(referrer_user_id, recorded_at)`);
    // Existing approvals are history, not new referral awards at deployment.
    await client.query(`INSERT INTO credit_referral_awards(referred_user_id,referrer_user_id,amount,recorded_at,baseline)
        SELECT id,referrer_id,0,'epoch'::timestamptz,TRUE FROM users
        WHERE kyc_verified=TRUE AND referrer_id IS NOT NULL AND referrer_id<>id
        ON CONFLICT(referred_user_id) DO NOTHING`);
    await client.query(`ALTER TABLE users
        ADD COLUMN IF NOT EXISTS mora_episode_earned_base NUMERIC(24,6) CHECK (mora_episode_earned_base >= 0),
        ADD COLUMN IF NOT EXISTS mora_episode_referral_base NUMERIC(24,6) CHECK (mora_episode_referral_base >= 0),
        ADD COLUMN IF NOT EXISTS mora_episode_target_base NUMERIC(24,6) CHECK (mora_episode_target_base >= 0),
        ADD COLUMN IF NOT EXISTS mora_episode_bonus_applied NUMERIC(24,6) CHECK (mora_episode_bonus_applied >= 0)`);
}
async function down() { throw new Error('Los eventos de bonos y sus bases deben conservarse.'); }
module.exports = { up, down };
