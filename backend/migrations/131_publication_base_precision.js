'use strict';

async function up(client) {
    // Preserve the same six-decimal amount in the canonical base and the
    // displayed/payment price. Expanding precision does not rewrite history.
    await client.query(`ALTER TABLE publications
        ALTER COLUMN base_blue_cost TYPE NUMERIC(30,6),
        ALTER COLUMN goal_amount TYPE NUMERIC(30,6)`);
}

async function down() {
    throw new Error('Reducir la precisión perdería importes económicos.');
}

module.exports = { up, down };
