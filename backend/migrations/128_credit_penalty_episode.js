'use strict';

async function up(client) {
    await client.query(`ALTER TABLE users
        ADD COLUMN IF NOT EXISTS mora_episode_base_limit NUMERIC(24,6)
            CHECK (mora_episode_base_limit >= 0),
        ADD COLUMN IF NOT EXISTS mora_episode_started_at TIMESTAMPTZ`);
}

async function down() {
    throw new Error('La base de un episodio de mora debe conservarse para sus reintentos.');
}

module.exports = { up, down };
