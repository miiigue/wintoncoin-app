'use strict';

/**
 * Migración 134: Precisión financiera exacta de 6 decimales en `web3_escrow_holds.amount_locked`.
 *
 * Alinea la columna con `publications.base_blue_cost` (NUMERIC(30,6)) y el estándar ERC-20
 * de 6 decimales de BlueToken/RedToken, eliminando redondeos silenciosos a 2 decimales
 * en reservas fraccionarias (ej. 0.525000 o 0.000001 RED).
 * Idempotente y no destructiva: no altera registros históricos existentes.
 */
async function up(client) {
    await client.query(`
        ALTER TABLE web3_escrow_holds
        ALTER COLUMN amount_locked TYPE NUMERIC(30, 6)
    `);
}

async function down() {
    throw new Error('Reducir la precisión de web3_escrow_holds perdería importes económicos.');
}

module.exports = { up, down };
