'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {once} = require('node:events');

test('Demo · permisos, auditoría atómica y cierre sin pago', async t => {
    function mock(path, exports) {
        const id = require.resolve(path);
        const saved = require.cache[id];
        require.cache[id] = {id, loaded:true, exports};
        t.after(() => { if(saved)require.cache[id]=saved;else delete require.cache[id]; });
    }
    const env = process.env;
    process.env = {...env, IS_DEMO_ENV:'true', WINTON_ENVIRONMENT_ID:'demo'};
    t.after(() => {process.env = env;});
    const calls = [];
    let ok = true;
    const client = {query:async sql=>calls.push(sql),release:()=>calls.push('RELEASE')};
    mock('../src/config/db',{connect:async()=>client});
    mock('../src/services/demoEnvironmentGuard',{assertDemoDatabase(){}});
    mock('../src/services/deliveryVerification',{providerStatus:async()=>'match'});
    mock('../src/services/rapidDeliveryPolicy',{
        getPolicy:async()=>({globalLimit:'5000'}), listClaims:async()=>[], getExposure:async()=>'20',
        setPolicy:async(db,body)=>{assert.equal(db,client);calls.push('SAVE');return {version:body.version+1};},
        reviewClaim:async(db,id,action)=>{assert.equal(db,client);calls.push('REVIEW');return {operationId:id,reviewAction:action,state:'resolved'};}
    });
    mock('../src/services/auditService',{logAuditEvent:async(db,req,event)=>{
        assert.equal(db,client);
        assert.equal(event.actorId,null);
        assert.equal(event.actorUsername,'admin_demo');
        assert.equal(event.metadata.adminUserId,1);
        assert.equal(event.metadata.actorType,'admin_users');
        assert(!JSON.stringify(event).includes('private-reason'));
        calls.push(event.eventType);
        return {recorded:ok};
    }});
    const app = express();
    app.use(express.json(),(req,res,next)=>{
        if(req.headers.role)req.user={role:req.headers.role,userId:1,username:'admin_demo'};
        next();
    },require('../src/routes/adminRapidDelivery'));
    const server = app.listen(0,'127.0.0.1');
    t.after(()=>server.close());
    await once(server,'listening');
    async function request(role,path='',body) {
        const response=await fetch('http://127.0.0.1:'+server.address().port+'/'+path,{
            headers:{role,'content-type':'application/json',connection:'close'},
            method:body?'POST':'GET',body:JSON.stringify(body)
        });
        if(!response.ok){await response.text();return response.status;}
        return response.json();
    }
    process.env.IS_DEMO_ENV='false';
    assert.equal(await request('admin'),404);
    process.env.IS_DEMO_ENV='true';
    assert.equal(await request(''),401);
    assert.equal(await request('unknown'),403);
    const read = await request('auditor');
    assert.equal(read.canEdit,false);
    assert.equal(read.exposure,'20');
    assert.equal(read.policy.globalLimit,'5000');
    assert.equal(await request('auditor','policy',{}),403);
    assert.equal(await request('auditor','claims/id',{}),403);
    assert.deepEqual(calls,[]);
    const saved = await request('admin','policy',{version:1});
    assert.equal(saved.policy.version,2);
    assert.equal(saved.providerStatus,'match');
    assert.deepEqual(calls.splice(0),['BEGIN','SAVE','rapid_delivery_policy_changed','COMMIT','RELEASE']);
    const body = {action:'resolved',reason:'private-reason'};
    assert.equal((await request('superadmin','claims/id',body)).claim.state,'resolved');
    assert.deepEqual(calls.splice(0),['BEGIN','REVIEW','rapid_delivery_claim_updated','COMMIT','RELEASE']);
    ok=false;
    assert.equal(await request('admin','claims/id',body),503);
    assert.deepEqual(calls,['BEGIN','REVIEW','rapid_delivery_claim_updated','ROLLBACK','RELEASE']);
});
