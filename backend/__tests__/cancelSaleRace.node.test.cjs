'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {cancelUnsentSale}=require('../src/services/cancelUnsentSale');

test('Cancelación y pago se excluyen bajo bloqueo del acuerdo', {skip:process.env.WINTON_QUEUE_PG_TEST!=='1'},async t=>{
    const schema='cancel_'+process.pid+'_'+Date.now();
    const pool=new Pool({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false,
        options:'-c search_path='+schema});
    t.after(()=>pool.end());
    assert.match((await pool.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\','/'),/\/pg-queue-136$/);
    await pool.query('CREATE SCHEMA '+schema);
    const client=await pool.connect();
    const cancel=()=>cancelUnsentSale(client,{publicationId:5,acceptanceId:7,payerId:3,username:'a',acceptorUsername:'a'});
    try{
        await client.query(`
            CREATE TABLE term_sale_acceptances(acceptance_id bigint,publication_id bigint,buyer_id bigint,
                state text,digest text,closed_at timestamptz,retirement_reason text);
            CREATE TABLE chain_operations(id bigint,chain_id bigint,sender text,state text,kind text,payload jsonb,steps jsonb);
            CREATE TABLE marketplace_payment_settlements(operation_id bigint);
            INSERT INTO term_sale_acceptances VALUES (7,5,3,'frozen','digest');
        `);
        for(const state of ['prepared','submitted','confirmed']){
            await client.query('UPDATE term_sale_acceptances SET state=$1',[state]);
            await assert.rejects(cancel(),{code:'PAYMENT_PENDING'});
        }
        await client.query("UPDATE term_sale_acceptances SET state='frozen'");
        await client.query("INSERT INTO chain_operations(kind,state,payload) VALUES('sale','pending',$1)",[{acceptanceId:'7'}]);
        await assert.rejects(cancel(),{code:'PAYMENT_PENDING'});
        await client.query("UPDATE chain_operations SET state='abandoned'");
        await client.query('BEGIN');
        await cancel();
        await client.query('ROLLBACK');
        assert.equal((await client.query('SELECT state FROM term_sale_acceptances')).rows[0].state,'frozen');
        await client.query('BEGIN');
        await cancel();
        const prepare=pool.query("UPDATE term_sale_acceptances SET state='prepared' WHERE acceptance_id=7 AND state='frozen'");
        await client.query('COMMIT');
        assert.equal((await prepare).rowCount,0);
        assert.equal((await client.query('SELECT state FROM term_sale_acceptances')).rows[0].state,'withdrawn');
    }finally{
        await client.query('ROLLBACK');
        client.release();
        await pool.query('DROP SCHEMA '+schema+' CASCADE');
    }
});
