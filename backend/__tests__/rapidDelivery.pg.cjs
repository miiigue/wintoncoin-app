'use strict';
// Solo instancia desechable creada por el ejecutor local. Sin red externa ni claves de usuario.
const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const policy=require('../src/services/rapidDeliveryPolicy');
const verify=require('../src/services/deliveryVerification');
async function exercise(pool){
    const db=await pool.query('select current_database() as name,current_user as actor,inet_server_addr()::text as ip');
    assert.deepEqual(db.rows[0],{name:'postgres',actor:'ratingtest',ip:'127.0.0.1/32'});
    await pool.query(`
        CREATE TABLE users(id int primary key,username text,account_status text default 'active',web3_wallet_address text);
        INSERT INTO users(id,username) VALUES(1,'buyer'),(2,'seller');
        CREATE TABLE publications(id int,title text);
        CREATE TABLE notifications(recipient_username text,message text);
        CREATE TABLE push_subscriptions(id bigint,user_id integer);
        CREATE TABLE chain_operations(id uuid primary key,chain_id text,kind text,state text,steps jsonb,payload jsonb,created_at timestamptz default now());
        CREATE TABLE marketplace_payment_settlements(operation_id uuid,applied_at timestamptz,tx_hash text);
        CREATE TABLE term_sale_acceptances(acceptance_id bigint,seller_id bigint,buyer_id bigint,publication_id bigint,digest text,state text,agreement jsonb,closed_at timestamptz,tx_hash text)`);
    for(const file of ['149_account_operation_notification_outbox','151_rapid_delivery_policy','152_delivery_review_notices']){
        await require('../migrations/'+file).up(pool);
    }
    const settings=await policy.getPolicy(pool);
    const hash=()=> '0x'+randomBytes(32).toString('hex');
    async function payment(gross,buyerId=1){
        const input={operationId:randomUUID(),buyerId,sellerId:2,gross,net:gross,dualVerified:true,txHash:hash(),blockHash:hash(),blockNumber:10};
        await pool.query(`insert into chain_operations(id,chain_id,kind,state,steps,payload)
            values($1,'11155420','marketplace','pending',$2,$3)`,[input.operationId,JSON.stringify([{hash:input.txHash}]),{payerId:buyerId,payeeId:2,publicationId:1,fingerprint:'fixture'}]);
        return input;
    }
    const batch=await Promise.all(Array.from({length:30},()=>payment('5')));
    const results=await Promise.all(batch.map(input=>policy.decide(pool,input)));
    assert.equal(results.filter(o=>o.canDeliver).length,10);
    const a=batch[results.findIndex(r=>r.canDeliver)];
    assert.equal((await policy.decide(pool,a)).state,'authorized');
    assert.equal((await policy.listOpen(pool,100)).length,30);
    const rows=await pool.query(require('../src/services/incomingPayments').deliveryQuery,['fixture',[2],null,null]);
    assert.equal(rows.rows.filter(r=>r.delivery_state==='authorized').length,10);
    const different=hash();
    const rpc={getNetwork:async()=>({chainId:11155420}),getBlock:async n=>({hash:different,number:n==='safe'?12:n}),getTransactionReceipt:async()=>null};
    await verify.reconcile(pool,{...a,state:'authorized',mode:'rapid'},[rpc,rpc]);
    await verify.reconcile(pool,{...a,state:'authorized',mode:'rapid'},[rpc,rpc]);
    assert.equal((await policy.listClaims(pool)).length,1);
    assert.equal((await pool.query('select * from notifications')).rowCount,2);
    assert.equal((await pool.query('select * from account_operation_notification_outbox')).rowCount,6);
    const exposure=async()=>require('ethers').parseUnits(await policy.getExposure(pool),6);
    const units=blue=>BigInt(blue)*1000000n;
    assert.equal(await exposure(),units(50));
    await assert.rejects(policy.reviewClaim(pool,a.operationId,'resolved','Sin revisar','demo'),e=>e.status===409);
    for(const action of ['review','contacted','verified'])await policy.reviewClaim(pool,a.operationId,action,'Evidencia de prueba','demo');
    assert.equal((await policy.decide(pool,await payment('1'))).state,'waiting');
    const close=()=>policy.reviewClaim(pool,a.operationId,'resolved','Cierre documentado en el expediente de prueba','demo');
    const closed=await Promise.allSettled([close(),close()]);
    assert.equal(closed.filter(r=>r.status==='fulfilled').length,1);
    assert.equal((await policy.listClaims(pool)).length,0);
    assert.equal(await exposure(),units(45));
    assert.equal((await policy.decide(pool,a)).canDeliver,false);
    assert.equal((await pool.query("SELECT count(*)::int n FROM rapid_delivery_reviews WHERE action='resolved'")).rows[0].n,1);
    assert.equal((await pool.query('SELECT count(*)::int n FROM marketplace_payment_settlements')).rows[0].n,0);
    await Promise.all(batch.filter((r,i)=>r!==a&&results[i].canDeliver).map(r=>policy.markSettled(pool,r.operationId)));
    assert.equal(await exposure(),0n);
    assert.equal(settings.globalLimit,'5000');
    await pool.query("INSERT INTO users(id,username) SELECT n,'buyer'||n FROM generate_series(3,122) n");
    const group=await Promise.all(Array.from({length:120},(_,i)=>payment('50',i+3)));
    const decisions=await Promise.all(group.map(r=>policy.decide(pool,r)));
    const allowed=group.filter((_,i)=>decisions[i].canDeliver);
    assert.equal(allowed.length,100);
    assert.equal(decisions.filter(r=>r.state==='waiting'&&r.mode==='safe').length,20);
    assert.equal(await exposure(),units(5000));
    await Promise.all(allowed.map(r=>policy.decide(pool,r)));
    assert.equal(await exposure(),units(5000));
    await Promise.all(allowed.flatMap(r=>[policy.markSettled(pool,r.operationId),policy.markSettled(pool,r.operationId)]));
    assert.equal(await exposure(),0n);
    console.log('PASS 120 x 50: 100 authorized, 20 safe, double close and repeated settlements counted once');
    const large=await payment('100.000001');
    assert.equal((await policy.decide(pool,{...large,settled:true})).state,'waiting');
    assert.equal((await policy.decide(pool,{...large,settled:true,finalized:true})).state,'settled');
    const reduced=await policy.setPolicy(pool,{...settings,globalLimit:'100'},'demo');
    const more=await Promise.all([3,4,5,6].map(id=>payment('50',id)));
    const verdict=await Promise.all(more.map(input=>policy.decide(pool,input)));
    assert.equal(verdict.filter(r=>r.canDeliver).length,2);
    assert.equal(await exposure(),units(100));
    const lower=await policy.setPolicy(pool,{...reduced,globalLimit:'50'},'demo');
    assert.equal((await policy.decide(pool,await payment('1',7))).mode,'safe');
    assert.equal(await exposure(),units(100));
    await pool.query("UPDATE rapid_deliveries SET next_check_at=now()-interval '1 hour' WHERE state='waiting'");
    const due=await policy.listOpen(pool,4);
    assert.equal(due.filter(row=>row.state==='authorized').length,2);
    await Promise.all(more.filter((r,i)=>verdict[i].canDeliver).map(r=>policy.markSettled(pool,r.operationId)));
    assert.equal(await exposure(),0n);
    const unknown={...await payment('1',7),operationId:randomUUID()};
    await assert.rejects(policy.decide(pool,unknown),e=>e.status===409);
    assert.equal(await exposure(),0n);
    await policy.setPolicy(pool,{...lower,globalLimit:'5000',enabled:false},'demo');
    console.log('PASS smaller global cap, priority, rollback and restored defaults');
    await assert.rejects(policy.setPolicy(pool,settings,'demo'),e=>e.status===409);
    console.log('PASS PostgreSQL: 30 simultáneas, 10 rápidas, 50 BLUE máximo, reorg, 1 reclamo y 6 avisos sin envío, revisión, finalidad reforzada y control de versión');
}
module.exports={exercise};
