'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {enqueuePaymentNotifications:enqueue,dispatchBatch:run}=require('../src/services/paymentNotificationOutbox');
test('Cola de pagos con dos procesos y fallos parciales',{skip:process.env.WINTON_QUEUE_PG_TEST!=='1'},async t=>{
  const schema='outbox_'+process.pid;
  const db=new Pool({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false,
    options:'-c search_path='+schema});
  t.after(()=>db.end());
  const query=async sql=>(await db.query(sql)).rows;
  assert.match((await query('SHOW data_directory'))[0].data_directory,/pg-queue-136$/);
  await query('CREATE SCHEMA '+schema);
  await query(`CREATE TABLE users(id int primary key,email text,account_status text);
    INSERT INTO users VALUES(1,'a@example.test','active'),(2,'b@example.test','active');
    CREATE TABLE push_subscriptions(id serial primary key,user_id int);
    INSERT INTO push_subscriptions(user_id) VALUES(2),(2)`);
  const migration=require('../migrations/148_payment_notification_outbox');
  await migration.up(db);
  await migration.up(db);
  const data={operationKey:'sale:1',payerId:1,receiverId:2,payerReceipt:{amount:'10'},receiverReceipt:{netAmount:'9.6'}};
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    assert.equal(await enqueue(client,data),5);
    assert.equal((await run(db)).claimed,0);
    await client.query('ROLLBACK');
  } finally {client.release();}
  assert.equal(await enqueue(db,data),5);
  assert.equal(await enqueue(db,data),0);
  const devices=[],emails=[];
  const adapters={limit:3,sendPush:async (uid,msg,type,id)=>{
    devices.push(id);
    if(id==='2' && devices.filter(x=>x===id).length===1)return {statusCode:429};
    return {sent:1,failed:0};
  },sendEmail:async msg=>{
    emails.push(msg.amount);
    if(msg.amount==='10 BLUE')throw Error('lost response');
    return {accepted:true};
  }};
  await Promise.all([run(db,adapters),run(db,adapters)]);
  assert.deepEqual(devices.sort(),['1','2']);
  assert.deepEqual(emails.sort(),['10 BLUE','9.6 BLUE']);
  const table='payment_notification_outbox';
  const statuses=async()=> (await query('SELECT status FROM '+table+' ORDER BY status')).map(r=>r.status);
  assert.deepEqual(await statuses(),['pending','sent','sent','skipped','uncertain']);
  await query("UPDATE "+table+" SET next_attempt_at=NOW() WHERE status='pending'");
  assert.equal((await run(db,adapters)).sent,1);
  assert.deepEqual(devices,['1','2','2']);
  assert.equal(emails.length,2);
  await enqueue(db,{...data,operationKey:'sale:2'});
  await query(`UPDATE payment_notification_outbox SET locked_at=now()-interval '6 minutes',
    status=CASE WHEN channel='email' THEN 'processing' ELSE 'sending' END WHERE operation_key='sale:2'`);
  const recovered=await run(db,{...adapters,sendEmail:async()=>({simulated:true})});
  assert.equal(recovered.uncertain,3);
  assert.equal(recovered.simulated,2);
  assert.equal(devices.length,3);
  assert.equal((await run(db,adapters)).claimed,0);
});
