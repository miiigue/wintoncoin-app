'use strict';

// One inbox entry per oldest covered maturity. No push, email or balance writes.
async function notifyCoverage(client,userId,wallet,ledger,audit) {
    const lot=audit?.debtLots?.[0], credit=audit?.credit;
    const address=/^0x[0-9a-f]{40}$/i;
    if(audit?.success!==true || audit.finality!=='safe' || audit.chainId!=='11155420' ||
        !address.test(wallet) || !address.test(ledger) || audit.wallet?.toLowerCase()!==wallet.toLowerCase() ||
        !/^0x[0-9a-f]{64}$/i.test(audit.blockHash) || lot?.isOverdue!==true || lot.repaid!==false ||
        !Number.isSafeInteger(audit.blockTimestamp) || !(Date.parse(lot.dueAt)<=audit.blockTimestamp*1000) ||
        credit?.settlementState!=='covered_fifo' || credit.isDelinquent!==false ||
        !/^0(?:\.0{1,6})?$/.test(credit.uncoveredRed) ||
        !/^\d+(?:\.\d{1,6})?$/.test(credit.coveredByFifo) || !/[1-9]/.test(credit.coveredByFifo)) return false;
    const message='Gracias por respaldar tus compromisos. Al revisar tu billetera, confirmamos que el saldo RED vencido estaba cubierto. '+
        'Mientras se mantenga la cobertura completa, esperar la compra de BLUE con tus USDT reservados no genera mora. '+
        'El compromiso disminuye al confirmarse la quema. Consulta el estado actual en tu billetera.';
    const result=await client.query(`WITH saved AS (
        INSERT INTO red_coverage_notices(chain_id,ledger,wallet,user_id,due_at,block_hash)
        SELECT $1,$2,$3,id,$5,$6 FROM users WHERE id=$4 AND lower(web3_wallet_address)=$3
        ON CONFLICT DO NOTHING RETURNING user_id)
        INSERT INTO notifications(recipient_username,message)
        SELECT u.username,$7 FROM saved JOIN users u ON u.id=saved.user_id`,
        [audit.chainId,ledger.toLowerCase(),wallet.toLowerCase(),userId,lot.dueAt,audit.blockHash,message]);
    return result.rowCount===1;
}
module.exports={notifyCoverage};
