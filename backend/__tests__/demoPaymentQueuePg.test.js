'use strict';
const {Pool}=require('pg');
const {Wallet,keccak256}=require('ethers');
const {ChainOperationStore,locked}=require('../src/services/chainOperationStore');
const {lockKeys}=require('../src/services/demoPaymentQueue');

const env={IS_DEMO_ENV:'true',WINTON_ENVIRONMENT_ID:'demo'};
const address=i=>'0x'+i.toString(16).padStart(40,'0');
const testDb=/^postgres(?:ql)?:\/\/([a-z0-9_]+)(?::([^@/?#]+))?@127\.0\.0\.1:(\d{1,5})\/wintoncoin_test$/i.exec(process.env.TEST_DATABASE_URL||'');
(testDb?describe:describe.skip)('Independent Demo payments on temporary PostgreSQL tables',()=>{
    const signer=Wallet.createRandom(),sender=signer.address.toLowerCase();
    const make=(i,operator=sender)=>({id:String(i),kind:'marketplace',chain_id:'11155420',sender:operator,
        resource_key:'payment:'+address(i),state:'prepared',steps:[],
        payload:{epoch:'V6_DEMO',fingerprint:'demo',payerId:i,payeeId:i+1,payerWallet:address(i),payeeWallet:address(i+1),publicationId:i}});
    const signed=async nonce=>{
        const raw=await signer.signTransaction({chainId:11155420,nonce,gasLimit:21000,gasPrice:1,type:0,to:address(9)});
        return {raw,hash:keccak256(raw),nonce};
    };
    let pool,client,store,left,right,rpc;
    const add=row=>client.query('INSERT INTO chain_operations VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[
        row.id,row.kind,row.chain_id,row.sender,row.resource_key,row.state,JSON.stringify(row.steps),row.payload]);
    beforeAll(async()=>{
        pool=new Pool({user:testDb[1],password:testDb[2]||'',host:'127.0.0.1',port:Number(testDb[3]),database:'wintoncoin_test',ssl:false,max:3});
        client=await pool.connect();
        await client.query('SET search_path TO pg_temp');
        await client.query('CREATE TEMP TABLE chain_operations (id text PRIMARY KEY,kind text,chain_id text,sender text,resource_key text,state text,steps jsonb,payload jsonb,user_id int,updated_at timestamptz)');
    });
    afterAll(async()=>{client?.release(true);await pool?.end();});
    beforeEach(async()=>{
        await client.query('TRUNCATE pg_temp.chain_operations');
        left={...make(1),state:'pending',steps:[await signed(7)]};right=make(3);
        const block={number:225,hash:'0x'+'ba'.repeat(32)};
        rpc={getTransactionCount:async()=>8,getBlock:async()=>block,
            getTransactionReceipt:async hash=>({hash,status:1,from:sender,blockNumber:block.number,blockHash:block.hash})};
        const session={query:client.query.bind(client),release:()=>{}};
        store=new ChainOperationStore({...session,connect:async()=>session},rpc,{env});
        store.ensureBroadcastAllowed=async()=>({allowed:true});
        store.advanceLocked=jest.fn(async row=>row);
    });
    test('independent payment moves while prior inclusion stays pending until safe',async()=>{
        await add(left);await add(right);
        const result=await store.authorize(right.id,null,async()=>[await signed(8)]);
        expect(result.steps[0].includedAfter.hash).toBe(left.steps[0].hash);
        expect((await store.get(left.id)).state).toBe('pending');
        expect((await store.get(right.id)).state).toBe('pending');
    });
    test('50 independent payments can progress on one signer without granting early settlement',async()=>{
        const receipts=new Map();
        let next=7;
        const block=number=>({number,hash:'0x'+number.toString(16).padStart(64,'0')});
        rpc.getBlock=async tag=>block(tag==='latest'?next+100:tag);
        rpc.getTransactionCount=async()=>next;
        rpc.getTransactionReceipt=async hash=>receipts.get(hash);
        for(let i=1;i<101;i+=2){
            const payment=make(i);
            await add(payment);
            const result=await store.authorize(payment.id,null,async()=>[await signed(next)]);
            const step=result.steps[0];
            expect(step.nonce).toBe(next);
            const included=block(next+100);
            receipts.set(step.hash,{hash:step.hash,from:sender,status:1,blockHash:included.hash,blockNumber:included.number});
            next++;
        }
        expect(receipts.size).toBe(50);
        const pending=await client.query("SELECT count(*) AS total FROM chain_operations WHERE state='pending'");
        expect(Number(pending.rows[0].total)).toBe(50);
    },30000);
    test.each(['payeeId','payerWallet','publicationId'])('rejects shared %s on different signers',async key=>{
        left.sender=address(20);left.payload[key]=right.payload[key];
        await add(left);await add(right);
        const build=jest.fn();
        await expect(store.authorize(right.id,null,build)).rejects.toMatchObject({code:'SIGNER_QUEUE_BLOCKED'});
        expect(build).not.toHaveBeenCalled();
    });
    test('a concurrent seller and buyer cannot acquire the same lock, partial locks released',async()=>{
        const other=make(5,address(21));
        other.payload.payeeId=right.payload.payerId;
        await locked(pool,'signer-a',async()=>{
            await expect(locked(pool,'signer-b',async()=>true,lockKeys(other,env))).rejects.toMatchObject({code:'SIGNER_LOCK_BUSY'});
            expect(await locked(pool,'signer-c',async()=>true,lockKeys(make(5),env))).toBe(true);
        },lockKeys(right,env));
        expect(await locked(pool,'signer-b',async()=>true,lockKeys(other,env))).toBe(true);
    });
    test('rejects nonce change before journal write, even with valid signature',async()=>{
        await add(left);await add(right);
        await expect(store.authorize(right.id,null,async()=>[await signed(7)])).rejects.toMatchObject({code:'SIGNER_QUEUE_BLOCKED'});
        expect(store.advanceLocked).not.toHaveBeenCalled();
        expect((await store.get(right.id)).steps).toEqual([]);
    });
});
