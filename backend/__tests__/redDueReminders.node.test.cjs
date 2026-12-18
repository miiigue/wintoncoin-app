'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {reminder,tick}=require('../src/services/redDueReminders');
const {preferences,channels}=require('../src/services/redDuePreferences');
const DAY=86400000, now=Date.now();
const core='0x'+'1'.repeat(40),wallet='0x'+'2'.repeat(40);
function snapshot(due) {
    return {success:true,finality:'safe',epoch:'V6_DEMO',chainId:'11155420',wallet,blockHash:'0x'+'3'.repeat(64),
        redCommitment:'123.0',debtLots:[{id:'15',repaid:false,isOverdue:false,remainingAmount:'1.000009',dueAt:due.toISOString()}]};
}
test('7, 3 y 1 día. Sin acumular ventanas omitidas. Solo saldo del lote',()=>{
    for(const [hours,expected] of [[169,null],[168,7],[73,7],[72,3],[25,3],[24,1],[1,1],[0,null]]){
        const due=new Date(now+hours*3600000);
        const msg=reminder(snapshot(due),wallet,due,now);
        assert.equal(msg?.window??null,expected);
        if(msg){
            assert.match(msg.body,/1,000009 RED/);assert.doesNotMatch(msg.body,/123\.0/);
            assert.match(msg.body,/FIFO/);assert.match(msg.body,/UTC/);
            assert.equal(msg.next?.getTime()??null,expected===1?null:due.getTime()-(expected===7?3:1)*DAY);
        }
    }
});
test('Se omite un lote cambiado o amortizado. Una lectura insegura no envía avisos',()=>{
    const due=new Date(now+DAY),s=snapshot(due);
    assert.throws(()=>reminder({...s,chainId:'1'},wallet,due,now));
    assert.throws(()=>reminder({...s,finality:'latest'},wallet,due,now));
    assert.equal(reminder({...s,debtLots:[]},wallet,due,now),null);
    assert.equal(reminder(s,wallet,new Date(now+2*DAY),now),null);
    s.debtLots[0].remainingAmount='<img>';
    assert.throws(()=>reminder(s,wallet,due,now));
});
test('Canales externos apagados por defecto. No se acepta cambiar el destinatario',async()=>{
    assert.deepEqual(channels({}),{push:false,email:false});
    await assert.rejects(preferences(null,{method:'PUT',user:{userId:1},body:{version:1,email:true,push:false,userId:2}}),/INVALID_CONSENT/);
});

// Disposable local instance only. No DATABASE_URL and no network providers.
test('PostgreSQL. Revalidación, deduplicación, fallos parciales y revocación', {
    skip:!process.env.TEST_RED_REMINDER_LOCAL_PORT
},async()=>{
    const {Pool}=require('pg');
    const schema='red_due_'+randomUUID().replaceAll('-','');
    const port=Number(process.env.TEST_RED_REMINDER_LOCAL_PORT);
    assert(Number.isInteger(port)&&port>50000&&port<65536);
    const pool=new Pool({host:'127.0.0.1',port,user:'queue_test',database:'postgres',ssl:false,
        options:'-c search_path='+schema,connectionTimeoutMillis:3000});
    const query=(sql,params)=>pool.query(sql,params);
    let created=false;
    try{
        await query('CREATE SCHEMA '+schema);
        created=true;
        await query(`CREATE TABLE users(id integer primary key,username text,email text,is_verified boolean,web3_wallet_address text);
            CREATE TABLE notifications(recipient_username text,message text)`);
        await require('../migrations/136_chain_maintenance_queue').up(pool);
        const due=new Date(now+2*DAY);
        await query("INSERT INTO users VALUES (4,'test','test@example.invalid',true,$1)",[wallet]);
        await query('INSERT INTO web3_maintenance_queue(chain_id,core_address,wallet_address,due_at) VALUES(11155420,$1,$2,$3)',[core,wallet,due]);
        const m=require('../migrations/137_red_due_reminders');
        await m.up(pool);await m.up(pool);
        const req={method:'PUT',user:{userId:4},body:{version:1,email:true,push:true}};
        await assert.rejects(preferences(pool,req,async()=>({recorded:false})),/AUDIT_REQUIRED/);
        assert.equal((await query('SELECT * FROM red_due_preferences')).rowCount,0);
        await preferences(pool,req,async()=>({recorded:true}));
        const sent=[];
        const options={core,audit:async()=>snapshot(due),enabled:{push:true,email:true},
            sendEmail:async()=>{sent.push('email');return 'accepted';},
            sendPush:async()=>{sent.push('push');throw Error('timeout');}};
        const stats=await Promise.all(Array.from({length:8},()=>tick(pool,options)));
        assert.equal(stats.reduce((n,s)=>n+s.created,0),1);
        assert.deepEqual(sent,['push','email']);
        assert.deepEqual((await query('SELECT push_status,email_status FROM red_due_reminders')).rows,
            [{push_status:'unknown',email_status:'accepted'}]);
        await query("UPDATE web3_maintenance_queue SET reminder_at=now()");
        await tick(pool,options);
        assert.equal((await query('SELECT * FROM notifications')).rowCount,1);
        assert.equal(sent.length,2);
        await preferences(pool,{...req,body:{version:1,push:false,email:false}},async()=>({recorded:true}));
        due.setTime(now+DAY/2);
        await query("UPDATE red_due_reminders SET created_at=now()-interval '22 hours'");
        await query('UPDATE web3_maintenance_queue SET due_at=$1',[due]);
        assert.equal((await tick(pool,options)).created,1);
        assert.equal(sent.length,2);
        due.setTime(now+DAY/4);
        await query('UPDATE web3_maintenance_queue SET due_at=$1',[due]);
        assert.equal((await tick(pool,options)).created,0);
        assert.equal((await query('SELECT * FROM notifications')).rowCount,2);
        await query('UPDATE web3_maintenance_queue SET reminder_at=now()');
        assert.equal((await tick(pool,{...options,audit:async()=>{throw Error('rpc');}})).failed,1);
        assert.equal((await tick(pool,options)).claimed,0);
        await query('UPDATE web3_maintenance_queue SET reminder_at=now()');
        assert.equal((await tick(pool,{...options,audit:async()=>{
            await query('UPDATE web3_maintenance_queue SET due_at=NULL');return snapshot(due);
        }})).created,0);
    } finally {
        try{if(created)await query('DROP SCHEMA '+schema+' CASCADE');}
        finally{await pool.end();}
    }
});
