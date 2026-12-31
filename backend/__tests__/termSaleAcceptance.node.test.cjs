'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {id}=require('ethers');

test('Dos modalidades de venta en PostgreSQL aislado, reserva única, recuperación e idempotencia',
    {skip:process.env.WINTON_QUEUE_PG_TEST!=='1'},async t=>{
    const schema='sales_'+process.pid+'_'+Date.now();
    const pool=new Pool({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false,
        options:'-c search_path='+schema});
    t.after(()=>pool.end());
    const rows=async(sql,values)=>(await pool.query(sql,values)).rows;
    assert.match((await rows('SHOW data_directory'))[0].data_directory.replaceAll('\\','/'),/\/pg-queue-136$/);
    await rows('CREATE SCHEMA '+schema);
    try{
        await pool.query(`
            CREATE TABLE push_subscriptions(id serial primary key,user_id integer);
            CREATE TABLE users(id bigint primary key,username text,web3_wallet_address text,account_status text,
                is_minor boolean default false,kyc_verified boolean default true);
            CREATE TABLE publications(id bigint primary key,author_id bigint,category text default 'sell',
                is_sell_post boolean default true,is_booster_task boolean default false,is_quick_sale boolean default false,
                status text default 'open',is_paused boolean default false,expires_at timestamptz,deleted_at timestamptz,
                available_slots int default 1);
            CREATE TABLE publication_acceptances(id bigint primary key,publication_id bigint,acceptor_username text,
                locked_reward_amount numeric(30,6) default 100,locked_unit text default 'BLUE',locked_at timestamptz default now(),
                status text default 'approved',paid_recorded_at timestamptz);
            CREATE TABLE chain_operations(id uuid default gen_random_uuid(),kind text,payload jsonb,state text,
                steps jsonb default '[]'::jsonb,updated_at timestamptz default now());
            CREATE TABLE marketplace_payment_settlements(operation_id uuid primary key);
            CREATE TABLE web3_escrow_holds(author_id bigint,responsible_user_id bigint,amount_locked numeric,
                publication_id bigint,status text);
            CREATE TABLE transactions(id serial primary key,user_id bigint,type text,description text,
                blue_change numeric,red_change numeric,related_publication_id bigint,platform_fee_blue numeric,tx_hash text);
            CREATE TABLE platform_commission_log(related_publication_id bigint,related_user_transaction_id int,commission_amount_blue numeric);
        `);
        await require('../migrations/148_payment_notification_outbox').up(pool);
        await require('../migrations/139_term_sale_acceptances').up(pool);
        await require('../migrations/142_sale_terms').up(pool);
        await require('../migrations/145_sale_approvals').up(pool);
        await require('../migrations/146_sale_agreement_history').up(pool);
        await require('../migrations/150_buyer_purchase_reserves').up(pool);
        await rows("ALTER TABLE publications ADD COLUMN title TEXT DEFAULT 'Venta'");
        const buyer='0x'+'1'.repeat(40),seller='0x'+'2'.repeat(40),config={fingerprint:id('local')};
        const deadline=Math.floor(Date.now()/1000)+3600;
        const policy=days=>({buyerFeeBps:days?700:500,sellerFeeBps:400,extraDays:days,termsText:'Condiciones',deadline,policyVersion:'1'});
        await rows("INSERT INTO users(id,username,web3_wallet_address,account_status) VALUES (1,'a',$1,'active'),(2,'b',$2,'active')",[buyer,seller]);
        for(const ref of [1,2,3]){
            const days=ref===3?30:0;
            await rows('INSERT INTO publications(id,author_id,sale_terms) VALUES($1,2,$2)',[ref,{
                ...policy(days),extensionDays:days,fingerprint:config.fingerprint,priceUnits:'100000000'}]);
            await rows("INSERT INTO publication_acceptances(id,publication_id,acceptor_username) VALUES($1,$1,'a')",[ref]);
        }
        // Isolate only chain calls and external notification modules. SQL, amounts and locks are real.
        const fake=(path,exports)=>{
            const file=require.resolve(path),previous=require.cache[file];
            require.cache[file]={exports,loaded:true};
            t.after(()=>{if(previous)require.cache[file]=previous;else delete require.cache[file];});
        };
        fake('../src/services/emailService',{});
        fake('../src/services/auditService',{});
        let seen,final=false,incorrect=false;
        fake('../src/services/termSaleV61',{createTermSaleAdapter:({loadLocked})=>{
            const quote=async ref=>{
                seen=await loadLocked(ref);
                return {digest:id(ref+':'+seen.deadline),request:{message:{buyer,seller,price:'100000000',deadline:seen.deadline}},amounts:{net:'96000000',publisherFee:'4000000',...(seen.extraDays?
                    {total:'107000000',payerFee:'7000000'}:
                    {total:'105000000',payerFee:'5000000',blueAmount:'20000000',redAmount:'85000000'})}};
            };
            return {quote,prepare:async ref=>({evidence:{...await quote(ref),message:{buyer,seller,price:'100000000',baseDuration:"2592000"},calldataHash:id('call')}}),
                confirm:async(evidence,txHash)=>final?{...evidence,txHash,
                    amortizations:[{user:incorrect?'0x'+'3'.repeat(40):seller,amount:'3000000'}]}:null};
        }});
        const {createTermSaleStore,getActiveTermReserveUnits}=require('../src/services/termSaleAcceptance');
        const store=createTermSaleStore({pool,config});
        const reserve=()=>getActiveTermReserveUnits(pool,{walletAddress:buyer});
        await assert.rejects(store.freeze(1,2,policy(0)));
        await assert.rejects(store.freeze(1,1,policy(30)));
        await rows("INSERT INTO chain_operations(kind,payload,state) VALUES('marketplace',$1,'prepared')",[{acceptanceId:1}]);
        await assert.rejects(store.freeze(1,1,policy(0)));
        await rows("UPDATE chain_operations SET state='abandoned'");
        // Verificar exclusión real de liquidaciones en marketplace_payment_settlements (CODEX-351)
        const settledOp=(await rows(
            "INSERT INTO chain_operations(kind,payload,state) VALUES('marketplace',$1,'pending') RETURNING id",
            [{payerWallet:buyer,amount:'20.0',authorization:{amount:'20000000',feeBps:'500',blueAmount:'0',redAmount:'21000000',deadline}}]
        ))[0];
        await rows('INSERT INTO marketplace_payment_settlements(operation_id) VALUES($1)',[settledOp.id]);
        const {getActiveBuyerReserveUnits}=require('../src/services/buyerCoverageService');
        assert.equal(await getActiveBuyerReserveUnits(pool,{walletAddress:buyer}),0n);
        const outcomes=await Promise.allSettled([1,2].map(ref=>store.freeze(ref,1,policy(0))));
        assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
        const ref=outcomes.findIndex(o=>o.status==='fulfilled')+1;
        assert.equal(await reserve(),105000000n);
        const first=await store.freeze(3,1,policy(30));
        assert.equal(seen.reservedBase,'105000000');
        assert.equal(seen.reservedTerm,'0');
        assert.equal(await reserve(),212000000n);
        await rows("INSERT INTO sale_approvals(digest,participant,user_id,signature) VALUES($1,'buyer',1,$2),($1,'seller',2,$3)",
            [first.digest,Buffer.alloc(65,1),Buffer.alloc(65,2)]);
        await store.withdraw(3,1,first.digest);
        const signatures={buyerSignature:'0x12',sellerSignature:'0x13'},digest=id(ref+':'+deadline);
        await store.prepare(ref,signatures,digest);
        await assert.rejects(store.withdraw(ref,1,digest));
        assert.equal((await store.prepare(ref,signatures,digest)).recovered,true);
        await assert.rejects(store.prepare(ref,{...signatures,buyerSignature:'0xab'},digest));
        const tx=id('tx');
        assert.equal(await store.recover(ref,tx),null);
        final=true;incorrect=true;
        await assert.rejects(store.recover(ref,tx));
        assert.equal((await rows('SELECT * FROM transactions')).length,0);
        assert.equal(await reserve(),105000000n);
        incorrect=false;
        await Promise.all(Array.from({length:15},()=>store.recover(ref,tx)));
        const mailed=await rows("SELECT event_type,payload FROM payment_notification_outbox WHERE channel='email' ORDER BY event_type");
        assert.equal(mailed.length,2);
        const [incoming,outgoing]=mailed.map(m=>m.payload);
        assert.equal(incoming.payer,'a');
        assert.equal(incoming.concept,'Venta');
        assert.ok(Date.parse(incoming.settledAt));
        assert.equal(incoming.netAmount,'96.0');
        assert.equal(incoming.amortizedBlue,'3.0');
        assert.equal(incoming.fee,'4.0');
        assert.equal(outgoing.recipient,'b');
        assert.equal(outgoing.amortizedBlue,'0.0');
        assert.equal(outgoing.total,'105.0');
        assert.equal(outgoing.amount,'100.0');
        assert.equal(outgoing.durationDays,30);
        assert.equal(outgoing.settledAt,incoming.settledAt);
        await assert.rejects(store.recover(ref,id('otro')));
        assert.equal(await reserve(),0n);
        await assert.rejects(store.freeze(ref,1,{...policy(0),deadline:deadline+3}));
        await assert.rejects(rows('DELETE FROM sale_retirements'));
        await assert.rejects(rows('DELETE FROM sale_approvals'));
        assert.deepEqual(await rows('SELECT user_id::int,blue_change::int,red_change::int FROM transactions ORDER BY id'),[
            {user_id:1,blue_change:-20,red_change:85},{user_id:2,blue_change:96,red_change:0},
            {user_id:2,blue_change:-3,red_change:-3}]);
        assert.equal((await rows('SELECT SUM(commission_amount_blue)::int AS fees FROM platform_commission_log'))[0].fees,9);
        await assert.rejects(rows("UPDATE term_sale_acceptances SET units=1 WHERE state='confirmed'"));
        const ref2=ref===1?2:1;
        const operator='0x'+'7'.repeat(40);
        const provider={call:async()=> '0x1626ba7e'+'0'.repeat(56)};
        Object.assign(config,{manifest:{saleOperator:operator},chainId:'11155420'});
        fake('../src/services/saleOffer',{checkout:()=>config});
        fake('../src/services/marketplaceDeployment',{provider:()=>provider});
        fake('../src/services/economicWriteGate',{assertOperational:async()=>{}});
        fake('../src/services/safeAccountPolicy',{configuration:()=>({}),validateAccount:async()=>{}});
        fake('../src/services/safeExecution',{account:async(_,actor)=>({address:actor==='1'?buyer:seller}),
            relayer:()=>({address:operator}),sponsoredStep:async()=>({hash:id('test-delivery')})});
        let op,submissions=0;
        await rows('ALTER TABLE chain_operations ADD COLUMN request_key TEXT');
        await assert.rejects(store.freeze(3,1,policy(30)));
        const second=await store.freeze(3,1,{...policy(30),deadline:deadline+1});
        await assert.rejects(store.withdraw(3,1,first.digest));
        assert.equal((await rows('SELECT 1 FROM sale_approvals WHERE digest=$1',[first.digest])).length,2);
        assert.equal((await rows('SELECT 1 FROM sale_approvals WHERE digest=$1',[second.digest])).length,0);
        await store.prepare(3,signatures,second.digest);
        const release=async (d,why)=>{
            const db=await pool.connect();
            try{
                await db.query('BEGIN');
                await store.releaseFailed(3,d,db,why);
                await db.query('COMMIT');
            }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
        };
        await assert.rejects(release(second.digest,'unsent_expired'));
        const failed=id('failed');
        await store.recordSubmitted(3,failed,second.digest);
        await assert.rejects(release(second.digest,'reverted'));
        await rows("INSERT INTO chain_operations(kind,payload,state,request_key,steps) VALUES ('sale',$1,'failed',$2,$3)",
            [{digest:second.digest},'sale:'+config.chainId+':'+second.digest,JSON.stringify([{hash:failed}])]);
        await release(second.digest,'reverted');
        assert.equal((await rows("SELECT evidence->>'tx_hash' AS hash FROM sale_retirements WHERE reason='reverted'"))[0].hash,failed);
        const third=await store.freeze(3,1,{...policy(30),deadline:deadline+2});
        await store.withdraw(3,1,third.digest);
        await assert.rejects(store.freeze(3,1,policy(30)));
        fake('../src/services/chainOperationStore',{error:(msg,status)=>Object.assign(Error(msg),{status}),
            ChainOperationStore:class {
                prepare(data){return op={...data,id:1,steps:[]};}
                async authorize(_,user,build){submissions++;op.steps=await build(op);}
                get(){return op;}
            }});
        const {handle}=require('../src/services/saleCheckout');
        const api=(action,user,body)=>handle(pool,action,user,ref2,body);
        await assert.rejects(api('review',3),{status:404});
        await assert.rejects(api('quote',2),{status:403});
        const agreement=await api('quote',1);
        const proof={signature:'0x'+'ab'.repeat(65),digest:agreement.quote.digest};
        await assert.rejects(api('sign',2,{...proof,digest:id('other')}),{status:409});
        provider.call=async()=> '0x'+'ff'.repeat(32);
        await assert.rejects(api('sign',1,proof),{status:409});
        provider.call=async()=> '0x1626ba7e'+'0'.repeat(56);
        assert.equal((await api('sign',1,proof)).buyerSigned,true);
        assert.equal((await api('sign',1,proof)).sellerSigned,false);
        assert.equal(submissions,0);
        assert.equal((await api('sign',2,proof)).state,'submitted');
        assert.equal((await api('resume',1)).state,'confirmed');
        assert.equal((await api('resume',2)).state,'confirmed');
        assert.equal(submissions,1);
        assert.equal((await rows('SELECT COUNT(*)::int n FROM sale_approvals WHERE digest=$1',[proof.digest]))[0].n,2);
    }finally{await pool.query('DROP SCHEMA '+schema+' CASCADE');}
});
