'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {notifyCoverage}=require('../src/services/redCoverageNotice');
const wallet='0x'+'ab'.repeat(20), ledger='0x'+'cd'.repeat(20);
const audit={wallet,chainId:'11155420',success:true,finality:'safe',blockHash:'0x'+'12'.repeat(32),
    blockTimestamp:1893456000,debtLots:[{dueAt:'2030-01-01T00:00:00Z',isOverdue:true,repaid:false}],
    credit:{settlementState:'covered_fifo',isDelinquent:false,coveredByFifo:'0.000001',uncoveredRed:'0.0'}};
test('La notificación exige respaldo neto completo, la misma cuenta y un bloque seguro',async()=>{
    const db={query:()=>assert.fail('No se debe crear un aviso')};
    for(const patch of [{wallet:ledger},{finality:'latest'},{blockHash:null},{success:false},{chainId:'1'},
        {debtLots:[]},{blockTimestamp:audit.blockTimestamp-1}])
        assert.equal(await notifyCoverage(db,1,wallet,ledger,{...audit,...patch}),false);
    for(const patch of [{uncoveredRed:'0.000001'},{coveredByFifo:'0.0'},{isDelinquent:true},{settlementState:'awaiting_burn'}])
        assert.equal(await notifyCoverage(db,1,wallet,ledger,{...audit,credit:{...audit.credit,...patch}}),false);
});
test('Aviso interno sin promesa de pago ni aumento de capacidad',async()=>{
    let entries=0;
    const db={query:async(sql,args)=>{
        assert.match(sql,/ON CONFLICT DO NOTHING/);
        assert.equal(args[2],wallet);
        assert.match(args[6],/Gracias/);
        assert.doesNotMatch(args[6],/\bV\d+|capacidad|pagado/);
        return {rowCount:entries++===0?1:0};
    }};
    assert.equal(await notifyCoverage(db,1,wallet,ledger,audit),true);
    assert.equal(await notifyCoverage(db,1,wallet,ledger,audit),false);
});
