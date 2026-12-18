'use strict';
const {formatUnits}=require('ethers');

// Quantities use the six decimal units of the V6 contracts. The reserve is
// already included in collateralBalance. A general order is not a pledge.
function classifyCoverage({matured,eligible,reserved,feeBps}) {
    for (const n of [matured,eligible,reserved,feeBps]) {
        if (typeof n !== 'bigint' || n < 0n) throw Error('Cobertura V6 no verificable');
    }
    if (feeBps > 500n) throw Error('Comisión FIFO fuera del rango de V6');
    const residual = matured > eligible ? matured - eligible : 0n;
    // ExchangeRouter rounds down on each fill. One fill is conservative
    // for partial executions at the same fee. Re-evaluate after fee changes.
    const net = reserved - reserved * feeBps / 10000n;
    const exposed = residual > net ? residual - net : 0n;
    const state = !matured ? 'current' : !residual ? 'awaiting_burn'
        : !exposed ? 'covered_fifo' : 'uncovered';
    return {
        settlementState:state, hasMatured:matured>0n, isDelinquent:exposed>0n,
        maturedRed:formatUnits(matured,6), uncoveredRed:formatUnits(exposed,6),
        coveredByBlue:formatUnits(matured-residual,6),
        coveredByFifo:formatUnits(residual-exposed,6),
        exchangeFeeBps:feeBps.toString()
    };
}
async function accrue(client,userId,wallet,episode,audit) {
    if (!episode) return 0;
    const {blockTimestamp:now,blockHash:hash,credit}=audit;
    if(!/^0x[0-9a-f]{64}$/i.test(hash) || now*1000<new Date(episode).getTime())
        throw Error('Bloque de cobertura no verificable');
    const key=[userId,wallet.toLowerCase(),episode];
    if (['awaiting_burn','covered_fifo'].includes(credit.settlementState)) {
        await client.query(`INSERT INTO red_coverage_pauses(user_id,wallet,episode_at,since_epoch,start_hash)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...key,now,hash]);
        return 0;
    }
    await client.query(`UPDATE red_coverage_pauses SET until_epoch=$4,end_hash=$5
        WHERE user_id=$1 AND wallet=$2 AND episode_at=$3 AND until_epoch IS NULL`,[...key,now,hash]);
    const {rows:[row]}=await client.query(`SELECT COALESCE(SUM(until_epoch-since_epoch),0) seconds
        FROM red_coverage_pauses WHERE user_id=$1 AND wallet=$2 AND episode_at=$3`,key);
    const seconds=Number(row.seconds);
    if(!Number.isSafeInteger(seconds)||seconds<0)throw Error('Intervalos de cobertura inválidos');
    return seconds;
}
module.exports={classifyCoverage,accrue};
