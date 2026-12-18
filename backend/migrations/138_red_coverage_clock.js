'use strict';
// Evidence of protected periods per open episode. Keep the start used for
// referral awards unchanged. Repeated evaluations do not restart the clock.
exports.up=async client=>client.query(`
    CREATE TABLE IF NOT EXISTS red_coverage_pauses (
        user_id INTEGER NOT NULL REFERENCES users(id),
        wallet TEXT NOT NULL,
        episode_at TIMESTAMPTZ NOT NULL,
        since_epoch BIGINT NOT NULL,
        until_epoch BIGINT CHECK(until_epoch>=since_epoch),
        start_hash TEXT NOT NULL,
        end_hash TEXT,
        PRIMARY KEY(user_id,wallet,episode_at,since_epoch)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS red_coverage_one_open
      ON red_coverage_pauses(user_id,wallet,episode_at) WHERE until_epoch IS NULL;
`);
