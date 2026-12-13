'use strict';

// Non-unique: the same participant may legitimately repeat some tasks.
async function up(client) {
    await client.query(`CREATE INDEX IF NOT EXISTS publication_acceptances_lookup_idx
        ON publication_acceptances (publication_id, acceptor_username, status)`);
}

async function down(client) {
    await client.query('DROP INDEX IF EXISTS publication_acceptances_lookup_idx');
}

module.exports = {up, down};
