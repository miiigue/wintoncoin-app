'use strict';
exports.up=async client=>{
    await client.query(`CREATE INDEX IF NOT EXISTS payment_feed_created
        ON chain_operations (created_at DESC)
        WHERE kind IN ('marketplace','sale') AND state IN ('pending','confirmed')`);
};
