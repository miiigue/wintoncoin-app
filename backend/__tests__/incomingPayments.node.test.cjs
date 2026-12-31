'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {amountFor,createFeed}=require('../src/services/incomingPayments');
const {follow}=require('../src/services/paymentFollow');
const {ChainOperationStore}=require('../src/services/chainOperationStore');
const {MarketplacePayments}=require('../src/services/marketplacePayments');
const {iface}=require('../src/services/marketplacePaymentV6');
const {abi}=require('../src/services/termSaleV61');
const payer='0x'+'11'.repeat(20),payee='0x'+'22'.repeat(20);
const hash='0x'+'33'.repeat(32),blockHash='0x'+'44'.repeat(32);
const contracts={PaymentEngine:'0x'+'55'.repeat(20),SaleTermsV61:'0x'+'66'.repeat(20)};
const config={contracts,epoch:'V6_DEMO',fingerprint:hash,chainId:'11155420'};
const row={hash,kind:'marketplace',id:'one',recipient:1,wallet:payee,
    authorization:{payer,payee,amount:2000000,feeBps:500,blueAmount:0,redAmount:2100000}};
const log={address:contracts.PaymentEngine,...iface.encodeEventLog('PaymentProcessed',[payer,payee,2000000,100000,0,2100000,1])};
const receipt={status:1,blockNumber:100,hash,blockHash,logs:[log]};
test('marketplace: amount excludes payer fee, invalid recipient, hash and revert rejected',()=>{
    assert.equal(amountFor(row,receipt,contracts),'2.0');
    assert.equal(amountFor({...row,wallet:payer},receipt,contracts),null);
    assert.equal(amountFor(row,{...receipt,hash:blockHash},contracts),null);
    assert.equal(amountFor(row,{...receipt,status:0},contracts),null);
    assert.throws(()=>amountFor(row,{...receipt,logs:[log,log]},contracts));
});
for(const extraDays of [0,30])test('sale net after seller fee, extra days '+extraDays,()=>{
    const sale={...row,kind:'sale',digest:hash,quote:{request:{message:{buyer:payer,seller:payee,saleId:blockHash,price:'2000000',extraDays}},amounts:{total:'2100000',net:'1920000'}}};
    const data=[blockHash,payer,payee,1,2100000,1920000,100000,80000,...(extraDays?[100,200]:[0]),hash];
    const saleLog={address:contracts.SaleTermsV61,...abi.encodeEventLog(extraDays?'TermSaleSettled':'SaleSettled',data)};
    const r={...receipt,logs:[saleLog]};
    assert.equal(amountFor(sale,r,contracts),'1.92');
    assert.equal(amountFor({...sale,digest:blockHash},r,contracts),null);
    assert.equal(amountFor({...sale,wallet:payer},r,contracts),null);
});
test('receipt-only reconciliation never broadcasts when receipt disappears',async()=>{
    const result=await ChainOperationStore.prototype.advanceLocked.call({provider:{
        getNetwork:async()=>({chainId:11155420}),getTransactionReceipt:async()=>null,
        broadcastTransaction:()=>assert.fail('broadcast')}},
        {id:'1',chain_id:'11155420',state:'pending',steps:[{hash}]},{query:async()=>{}},{receiptOnly:true});
    assert.equal(result.pending,true);
});
test('unsecured block cannot advance',async()=>{
    assert.equal(await follow({pool:{query:async()=>({rows:[row]})},rpc:{getBlock:async()=>({number:99}),getTransactionReceipt:async()=>receipt},
        config,store:{finality:'safe'}}),0);
});
test('settlement queue bounded to two concurrent operations',async()=>{
    let active=0,high=0;
    const seen=new Set();
    const total=await MarketplacePayments.prototype.sweep.call({pool:{query:async()=>({rows:Array.from({length:20},(_,id)=>({id}))})},
        settle:async id=>{seen.add(id);high=Math.max(high,++active);await new Promise(setImmediate);active--;return true;}},20,2);
    assert.deepEqual([total,seen.size,high],[20,20,2]);
});
test('1000 simulated subscriptions share reads, no disclosure across accounts, orphan removed',async()=>{
    const responses=[],frames=[],seen=[];
    let reads=0,canonical=blockHash;
    const feed=createFeed({config,pool:{query:async()=>({rows:[row]})},rpc:{
        getNetwork:async()=>({chainId:11155420}),getTransactionReceipt:async()=>{reads++;return receipt;},
        getBlock:async()=>({hash:canonical})}});
    try{
        for(let i=1;i<=1000;i++){
            const res=new EventEmitter();
            res.set=()=>{};
            res.write=s=>{if(s.startsWith('data: ')){frames.push([i,s]);if(s.includes('one'))seen.push(i);}};
            responses.push(res);
            feed.subscribe(i,res);
        }
        await new Promise(setImmediate);
        assert.deepEqual(seen,[1]);
        assert.equal(frames.length,1);
        assert.equal(reads,1);
        canonical=hash;
        await new Promise(r=>setTimeout(r,2200));
        assert.deepEqual(frames.filter(([id])=>id===1).at(-1),[1,'data: []\n\n']);
    }finally{responses.forEach(r=>r.emit('close'));}
});
test('PostgreSQL real aislado: filtra el destinatario y excluye pagos ya conciliados',
 {skip:process.env.WINTON_QUEUE_PG_TEST!=='1'},async()=>{
    const db=new (require('pg').Client)({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false});
    await db.connect();
    try{
        assert.match((await db.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\','/'),/\/pg-queue-136$/);
        await db.query(`CREATE TEMP TABLE users(id int,account_status text,web3_wallet_address text,username text);
            CREATE TEMP TABLE publications(id bigint,title text);
            CREATE TEMP TABLE chain_operations(id uuid,chain_id text,kind text,state text,steps jsonb,payload jsonb,created_at timestamptz);
            CREATE TEMP TABLE term_sale_acceptances(acceptance_id bigint,seller_id bigint,buyer_id bigint,publication_id bigint,digest text,state text,agreement jsonb,closed_at timestamptz,tx_hash text);
            CREATE TEMP TABLE marketplace_payment_settlements(operation_id uuid,applied_at timestamptz,tx_hash text);`);
        await require('../migrations/147_incoming_payments').up(db);
        await db.query("INSERT INTO users VALUES (1,'active',$1,'seller'),(2,'active',$2,'buyer')",[payee,payer]);
        await db.query("INSERT INTO publications VALUES (7,'Car wash')");
        await db.query(`INSERT INTO chain_operations SELECT gen_random_uuid(),'11155420','marketplace','pending',$1,$2,now() FROM generate_series(1,1000)`,
            [JSON.stringify([{hash}]),{payeeId:1,payerId:2,publicationId:7,fingerprint:hash,authorization:row.authorization}]);
        const {query}=require('../src/services/incomingPayments');
        const read=async id=>{
            const all=[];
            for(;;){
                const last=all.at(-1);
                const {rows}=await db.query(query,[hash,[id],last?.cursor_time||null,last?.id||null]);
                all.push(...rows);
                if(rows.length<128)return all;
            }
        };
        assert.equal((await read(2)).length,0);
        const pending=await read(1);
        assert.equal(pending.length,1000);
        assert.equal(new Set(pending.map(p=>p.id)).size,1000);
        assert.ok(pending.every(p=>p.payer_username==='buyer'&&p.concept==='Car wash'&&p.settled===false));
        await db.query('INSERT INTO marketplace_payment_settlements SELECT id, now(), $1 FROM chain_operations',[hash]);
        assert.equal((await read(1))[0].settled,true);
        await db.query("UPDATE marketplace_payment_settlements SET applied_at=now()-interval '1 minute'");
        assert.equal((await read(1)).length,0);
        await db.query("INSERT INTO term_sale_acceptances VALUES (10,1,2,7,$1,'submitted','{}',null,null)",[hash]);
        await db.query("INSERT INTO chain_operations VALUES (gen_random_uuid(),'11155420','sale','pending',$1,$2,now())",
            [JSON.stringify([{hash}]),{acceptanceId:10,digest:hash,fingerprint:hash}]);
        const [sale]=await read(1);
        assert.equal(sale.publication_id,'7');
        assert.equal(sale.concept,'Car wash');
        assert.equal(sale.payer_username,'buyer');
        assert.equal(sale.settled,false);
        assert.equal((await read(2)).length,0);
        await db.query("UPDATE term_sale_acceptances SET state='confirmed',closed_at=now(),tx_hash=$1",[hash]);
        assert.equal((await read(1))[0].settled,true);
    }finally{await db.end();}
});
test('canal RPC de avisos agrupa lecturas y rechaza escrituras sin transporte',async()=>{
    const {ChainRpcProvider}=require('../src/services/chainRpcProvider');
    const provider=new ChainRpcProvider(['http://127.0.0.1:1'],11155420,5000,true,true);
    const calls=[];
    provider.transport=async(_,payload)=>{
        calls.push(payload);
        if(!Array.isArray(payload))return {id:payload.id,jsonrpc:'2.0',result:'0xaa37dc'};
        return payload.map(q=>({id:q.id,jsonrpc:'2.0',result:null}));
    };
    try{
        await assert.rejects(provider._send({method:'eth_sendRawTransaction',params:[],id:1}),/solo admite/);
        assert.equal(calls.length,0);
        const result=await provider._send([1,2].map(id=>({method:'eth_getTransactionReceipt',params:[hash],id,jsonrpc:'2.0'})));
        assert.equal(result.length,2);
        assert.equal(calls.filter(Array.isArray).length,1);
    }finally{provider.destroy();}
});

test('CODEX-371/372/373: separa validacion, BAD_DATA y errores desconocidos de indisponibilidad RPC comprobada (ambos ordenes, getBlock y politicas)',async()=>{
    const makeErr=(msg,code)=>{const e=new Error(msg);if(code)e.code=code;return e;};
    const delay=(ms,fn)=>new Promise((resolve,reject)=>setTimeout(()=>{Promise.resolve().then(fn).then(resolve,reject);},ms));
    const runTick=async({testRow,rpcBehavior,deliveryNodes=null,waitMs=60,customConfig=config})=>{
        const frames=[];
        const res=new EventEmitter();
        res.set=()=>{};
        res.write=s=>{if(s.startsWith('data: '))frames.push(JSON.parse(s.slice(6)));};
        const pool={
            query:async(sql)=>{
                const text=String(sql);
                if(text.includes('rapid_delivery_policies')){
                    return {rows:[{version:1,settings:{enabled:true,allowUnfunded:true,requireDualRpc:true,rapidLimit:'50',safeLimit:'100',buyerLimit:'50',globalLimit:'500'}}]};
                }
                if(text.includes("d.state='claim'"))return {rows:[]};
                return {rows:[testRow]};
            }
        };
        const feed=createFeed({
            config:customConfig,
            pool,
            rpc:rpcBehavior,
            deliveryNodes
        });
        try{
            feed.subscribe(1,res);
            await new Promise(r=>setTimeout(r,waitMs));
        }finally{res.emit('close');}
        return frames.at(-1)||[];
    };

    const settledRow={...row,settled:true};
    const rpcValid={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcTimeout={
        getNetwork:async()=>{throw makeErr('RPC timeout','TIMEOUT');},
        getTransactionReceipt:async()=>{throw makeErr('RPC timeout','TIMEOUT');},
        getBlock:async()=>{throw makeErr('RPC timeout','TIMEOUT');}
    };
    const rpcReceiptTimeoutValidNet={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw makeErr('RPC timeout','TIMEOUT');},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcBlockTimeout={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>{throw makeErr('Block timeout','TIMEOUT');}
    };
    const rpcRealDeadline={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:()=>new Promise(()=>{}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcBlockRealDeadline={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:()=>new Promise(()=>{})
    };
    // BAD_DATA y excepciones desconocidas (sin code reconocido) NUNCA deben clasificarse como indisponibilidad.
    const rpcBadDataReceipt={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw makeErr('invalid receipt payload','BAD_DATA');},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcBadDataNet={
        getNetwork:async()=>{throw makeErr('invalid chainId payload','BAD_DATA');},
        getTransactionReceipt:async()=>{throw makeErr('RPC timeout','TIMEOUT');},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcBadDataBlock={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>{throw makeErr('invalid block payload','BAD_DATA');}
    };
    const rpcUnknownReceiptErr={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw new Error('Unexpected parser failure');},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcUnknownBlockErr={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>{throw new Error('Unexpected block error');}
    };
    // Red discordante (chainId 1) combinada con TIMEOUT en getTransactionReceipt en AMBOS órdenes temporales:
    const rpcWrongChainFirstReceiptTimeoutLater={
        getNetwork:()=>delay(2,()=>({chainId:1})),
        getTransactionReceipt:()=>delay(20,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcReceiptTimeoutFirstWrongChainLater={
        getNetwork:()=>delay(20,()=>({chainId:1})),
        getTransactionReceipt:()=>delay(2,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    // Contradicción de recibo (status 0 / logs=[]) combinada con TIMEOUT en getNetwork en AMBOS órdenes temporales:
    const rpcNetTimeoutFirstBadReceiptLater={
        getNetwork:()=>delay(2,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getTransactionReceipt:()=>delay(20,()=>({...receipt,status:0})),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcBadReceiptFirstNetTimeoutLater={
        getNetwork:()=>delay(20,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getTransactionReceipt:()=>delay(2,()=>({...receipt,logs:[]})),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    // Contradicción de getBlock combinada con TIMEOUT en getNetwork (ambos órdenes) y red discordante con TIMEOUT en getBlock:
    const rpcNetTimeoutValidReceiptWrongBlock={
        getNetwork:()=>delay(15,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getTransactionReceipt:async()=>receipt,
        getBlock:()=>delay(2,()=>({hash:hash,number:100}))
    };
    const rpcNetTimeoutFirstWrongBlockLater={
        getNetwork:()=>delay(2,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getTransactionReceipt:async()=>receipt,
        getBlock:()=>delay(15,()=>({hash:hash,number:100}))
    };
    const rpcWrongChainSlowBlockTimeoutFast={
        getNetwork:()=>delay(20,()=>({chainId:1})),
        getTransactionReceipt:async()=>receipt,
        getBlock:()=>delay(2,()=>{throw makeErr('Block timeout','TIMEOUT');})
    };
    const rpcNetworkMismatchCode={
        getNetwork:async()=>{throw makeErr('wrong chain','NETWORK_MISMATCH');},
        getTransactionReceipt:async()=>{throw makeErr('RPC timeout','TIMEOUT');},
        getBlock:async()=>({hash:blockHash,number:100})
    };

    const rpcStatusZero={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>({...receipt,status:0}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcEmptyLogs={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>({...receipt,logs:[]}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcDupLogs={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>({...receipt,logs:[log,log]}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const wrongAmtLog={address:contracts.PaymentEngine,...iface.encodeEventLog('PaymentProcessed',[payer,payee,1000000,50000,0,1050000,1])};
    const rpcWrongAmount={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>({...receipt,logs:[wrongAmtLog]}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const rpcWrongBlock={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>({hash:hash,number:100})
    };
    const rpcWrongChain={
        getNetwork:async()=>({chainId:1}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>({hash:blockHash,number:100})
    };

    // 1. Control válido emite 2.0 BLUE confirmado.
    const validControl=await runTick({testRow:settledRow,rpcBehavior:rpcValid});
    assert.equal(validControl.length,1);
    assert.equal(validControl[0].amount,'2.0');
    assert.equal(validControl[0].settled,true);

    // 2. Indisponibilidad RPC comprobada (TIMEOUT en recibo/red/getBlock y deadline real 2000ms) con evidencia persistida coherente.
    const okMarketplace=await runTick({testRow:settledRow,rpcBehavior:rpcTimeout});
    assert.equal(okMarketplace.length,1);
    assert.equal(okMarketplace[0].amount,'2.0');
    assert.equal(okMarketplace[0].settled,true);

    const okReceiptTimeout=await runTick({testRow:settledRow,rpcBehavior:rpcReceiptTimeoutValidNet});
    assert.equal(okReceiptTimeout.length,1);
    assert.equal(okReceiptTimeout[0].amount,'2.0');

    const okBlockTimeout=await runTick({testRow:settledRow,rpcBehavior:rpcBlockTimeout});
    assert.equal(okBlockTimeout.length,1);
    assert.equal(okBlockTimeout[0].amount,'2.0');
    assert.equal(okBlockTimeout[0].settled,true);

    const okRealTimeout=await runTick({testRow:settledRow,rpcBehavior:rpcRealDeadline,waitMs:2150});
    assert.equal(okRealTimeout.length,1);
    assert.equal(okRealTimeout[0].amount,'2.0');
    assert.equal(okRealTimeout[0].settled,true);

    const okBlockRealTimeout=await runTick({testRow:settledRow,rpcBehavior:rpcBlockRealDeadline,waitMs:2150});
    assert.equal(okBlockRealTimeout.length,1);
    assert.equal(okBlockRealTimeout[0].amount,'2.0');
    assert.equal(okBlockRealTimeout[0].settled,true);

    const saleSettledRow={
        ...row,id:'sale-1',kind:'sale',settled:true,digest:hash,
        quote:{request:{message:{buyer:payer,seller:payee,saleId:blockHash,price:'2000000',extraDays:0}},amounts:{total:'2100000',net:'1920000'}}
    };
    const okSale=await runTick({testRow:saleSettledRow,rpcBehavior:rpcTimeout});
    assert.equal(okSale.length,1);
    assert.equal(okSale[0].amount,'1.92');
    assert.equal(okSale[0].settled,true);

    // 3. BAD_DATA, excepciones desconocidas, red discordante + TIMEOUT (ambos órdenes) y evidencia persistida incoherente NUNCA confirman.
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcBadDataReceipt}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcBadDataNet}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcBadDataBlock}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcUnknownReceiptErr}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcUnknownBlockErr}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcWrongChainFirstReceiptTimeoutLater,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcReceiptTimeoutFirstWrongChainLater,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcNetTimeoutFirstBadReceiptLater,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcBadReceiptFirstNetTimeoutLater,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcNetTimeoutValidReceiptWrongBlock,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcNetTimeoutFirstWrongBlockLater,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcWrongChainSlowBlockTimeoutFast,waitMs:80}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcNetworkMismatchCode}),[]);

    // Evidencia persistida incoherente o red distinta durante TIMEOUT tampoco usa respaldo:
    assert.deepEqual(await runTick({testRow:{...settledRow,wallet:payer},rpcBehavior:rpcTimeout}),[]);
    assert.deepEqual(await runTick({testRow:{...settledRow,chain_id:'1'},rpcBehavior:rpcTimeout}),[]);
    assert.deepEqual(await runTick({testRow:{...settledRow,authorization:{...settledRow.authorization,redAmount:1000000}},rpcBehavior:rpcTimeout}),[]);
    assert.deepEqual(await runTick({testRow:{...saleSettledRow,wallet:payer},rpcBehavior:rpcTimeout}),[]);
    assert.deepEqual(await runTick({testRow:{...saleSettledRow,digest:'invalid'},rpcBehavior:rpcTimeout}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcTimeout,customConfig:{...config,chainId:'1'}}),[]);

    // Contradicciones directas de validación:
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcEmptyLogs}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcDupLogs}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcWrongAmount}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcStatusZero}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcWrongBlock}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:rpcWrongChain}),[]);
    assert.deepEqual(await runTick({testRow:{...settledRow,wallet:payer},rpcBehavior:rpcValid}),[]);

    // 4. Con política activa (deliveryNodes): control válido, TIMEOUT genuino (incl. getBlock), ambos órdenes con chainId=1, BAD_DATA, excepciones desconocidas y hash incoherente.
    const prevDemoEnv=process.env.IS_DEMO_ENV;
    const prevEnvId=process.env.WINTON_ENVIRONMENT_ID;
    process.env.IS_DEMO_ENV='true';
    process.env.WINTON_ENVIRONMENT_ID='demo';
    try{
        const validPolicyControl=await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash,delivery_block:blockHash},
            rpcBehavior:rpcValid,
            deliveryNodes:[rpcValid,rpcValid]
        });
        assert.equal(validPolicyControl.length,1);
        assert.equal(validPolicyControl[0].deliveryState,'confirmed');
        assert.equal(validPolicyControl[0].amount,'2.0');

        const waitingPolicy=await runTick({
            testRow:{...settledRow,delivery_state:'waiting',delivery_hash:hash},
            rpcBehavior:rpcTimeout,
            deliveryNodes:[rpcTimeout,rpcTimeout]
        });
        assert.equal(waitingPolicy.length,1);
        assert.equal(waitingPolicy[0].deliveryState,'waiting');

        const authorizedPolicy=await runTick({
            testRow:{...settledRow,delivery_state:'authorized',delivery_hash:hash},
            rpcBehavior:rpcTimeout,
            deliveryNodes:[rpcTimeout,rpcTimeout]
        });
        assert.equal(authorizedPolicy.length,1);
        assert.equal(authorizedPolicy[0].deliveryState,'authorized');

        const settledPolicy=await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcTimeout,
            deliveryNodes:[rpcTimeout,rpcTimeout]
        });
        assert.equal(settledPolicy.length,1);
        assert.equal(settledPolicy[0].deliveryState,'confirmed');

        const settledBlockTimeoutPolicy=await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcBlockTimeout,
            deliveryNodes:[rpcBlockTimeout,rpcBlockTimeout]
        });
        assert.equal(settledBlockTimeoutPolicy.length,1);
        assert.equal(settledBlockTimeoutPolicy[0].deliveryState,'confirmed');

        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcEmptyLogs,
            deliveryNodes:[rpcEmptyLogs,rpcEmptyLogs]
        }),[]);
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcBadDataReceipt,
            deliveryNodes:[rpcBadDataReceipt,rpcBadDataReceipt]
        }),[]);
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcBadDataBlock,
            deliveryNodes:[rpcBadDataBlock,rpcBadDataBlock]
        }),[]);
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcUnknownReceiptErr,
            deliveryNodes:[rpcUnknownReceiptErr,rpcUnknownReceiptErr]
        }),[]);
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcWrongChainFirstReceiptTimeoutLater,
            deliveryNodes:[rpcWrongChainFirstReceiptTimeoutLater,rpcWrongChainFirstReceiptTimeoutLater],
            waitMs:80
        }),[]);
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:hash},
            rpcBehavior:rpcReceiptTimeoutFirstWrongChainLater,
            deliveryNodes:[rpcReceiptTimeoutFirstWrongChainLater,rpcReceiptTimeoutFirstWrongChainLater],
            waitMs:80
        }),[]);
        // delivery_hash contradictorio frente a row.hash nunca emite respaldo:
        assert.deepEqual(await runTick({
            testRow:{...settledRow,delivery_state:'settled',delivery_hash:blockHash},
            rpcBehavior:rpcTimeout,
            deliveryNodes:[rpcTimeout,rpcTimeout]
        }),[]);
    }finally{
        if(prevDemoEnv===undefined)delete process.env.IS_DEMO_ENV; else process.env.IS_DEMO_ENV=prevDemoEnv;
        if(prevEnvId===undefined)delete process.env.WINTON_ENVIRONMENT_ID; else process.env.WINTON_ENVIRONMENT_ID=prevEnvId;
    }
});

test('CODEX-374: NETWORK_ERROR real de ethers (event changed) y NETWORK_ERROR generico bloquean respaldo en las 3 lecturas, ambos ordenes, politicas y recuperacion',async()=>{
    const {AbstractProvider,Network}=require('ethers');
    class MismatchedEthersProvider extends AbstractProvider{
        constructor(){super(11155420);}
        async _detectNetwork(){return Network.from(1);}
    }
    const mismatchedProvider=new MismatchedEthersProvider();
    let realNetworkChangedErr=null;
    try{await mismatchedProvider.getNetwork();}catch(err){realNetworkChangedErr=err;}
    finally{mismatchedProvider.destroy();}
    assert.ok(realNetworkChangedErr,'AbstractProvider debe lanzar error real al cambiar red');
    assert.equal(realNetworkChangedErr.code,'NETWORK_ERROR');
    assert.equal(realNetworkChangedErr.event,'changed');

    const makeErr=(msg,code,extra={})=>Object.assign(new Error(msg),{code,...extra});
    const delay=(ms,fn)=>new Promise((resolve,reject)=>setTimeout(()=>{Promise.resolve().then(fn).then(resolve,reject);},ms));
    const settledRow={...row,settled:true};
    const runTick=async({testRow,rpcBehavior,deliveryNodes=null,waitMs=80})=>{
        const frames=[];
        const res=new EventEmitter();
        res.set=()=>{};
        res.write=s=>{if(s.startsWith('data: '))frames.push(JSON.parse(s.slice(6)));};
        const pool={
            query:async(sql)=>{
                const text=String(sql);
                if(text.includes('rapid_delivery_policies')){
                    return {rows:[{version:1,settings:{enabled:true,allowUnfunded:true,requireDualRpc:true,rapidLimit:'50',safeLimit:'100',buyerLimit:'50',globalLimit:'500'}}]};
                }
                if(text.includes("d.state='claim'"))return {rows:[]};
                return {rows:[testRow]};
            }
        };
        const feed=createFeed({config,pool,rpc:rpcBehavior,deliveryNodes});
        try{
            feed.subscribe(1,res);
            await new Promise(r=>setTimeout(r,waitMs));
        }finally{res.emit('close');}
        return frames.at(-1)||[];
    };

    // 1. Error real de ethers en getNetwork + TIMEOUT en getTransactionReceipt (ambos órdenes):
    const netChangedFirst={
        getNetwork:()=>delay(2,()=>{throw realNetworkChangedErr;}),
        getTransactionReceipt:()=>delay(20,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const timeoutFirstNetChangedLater={
        getNetwork:()=>delay(20,()=>{throw realNetworkChangedErr;}),
        getTransactionReceipt:()=>delay(2,()=>{throw makeErr('RPC timeout','TIMEOUT');}),
        getBlock:async()=>({hash:blockHash,number:100})
    };
    // 2. Error real de ethers en getTransactionReceipt y en getBlock:
    const receiptNetChanged={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw realNetworkChangedErr;},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const blockNetChanged={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>receipt,
        getBlock:async()=>{throw realNetworkChangedErr;}
    };
    // 3. NETWORK_ERROR genérico (sin event:'noNetwork') NO es transporte comprobado; con event:'noNetwork' sí lo es:
    const genericNetworkError={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw makeErr('generic network error','NETWORK_ERROR');},
        getBlock:async()=>({hash:blockHash,number:100})
    };
    const explicitNoNetworkError={
        getNetwork:async()=>({chainId:11155420}),
        getTransactionReceipt:async()=>{throw makeErr('offline','NETWORK_ERROR',{event:'noNetwork'});},
        getBlock:async()=>({hash:blockHash,number:100})
    };

    // Sin política:
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:netChangedFirst}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:timeoutFirstNetChangedLater}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:receiptNetChanged}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:blockNetChanged}),[]);
    assert.deepEqual(await runTick({testRow:settledRow,rpcBehavior:genericNetworkError}),[]);
    const okNoNet=await runTick({testRow:settledRow,rpcBehavior:explicitNoNetworkError});
    assert.equal(okNoNet.length,1);
    assert.equal(okNoNet[0].amount,'2.0');

    // Con política activa (delivery_state='settled' coincidente):
    const prevDemoEnv=process.env.IS_DEMO_ENV;
    const prevEnvId=process.env.WINTON_ENVIRONMENT_ID;
    process.env.IS_DEMO_ENV='true';
    process.env.WINTON_ENVIRONMENT_ID='demo';
    try{
        const settledPolicyRow={...settledRow,delivery_state:'settled',delivery_hash:hash};
        assert.deepEqual(await runTick({testRow:settledPolicyRow,rpcBehavior:netChangedFirst,deliveryNodes:[netChangedFirst,netChangedFirst]}),[]);
        assert.deepEqual(await runTick({testRow:settledPolicyRow,rpcBehavior:timeoutFirstNetChangedLater,deliveryNodes:[timeoutFirstNetChangedLater,timeoutFirstNetChangedLater]}),[]);
        assert.deepEqual(await runTick({testRow:settledPolicyRow,rpcBehavior:receiptNetChanged,deliveryNodes:[receiptNetChanged,receiptNetChanged]}),[]);
        assert.deepEqual(await runTick({testRow:settledPolicyRow,rpcBehavior:blockNetChanged,deliveryNodes:[blockNetChanged,blockNetChanged]}),[]);
        assert.deepEqual(await runTick({testRow:settledPolicyRow,rpcBehavior:genericNetworkError,deliveryNodes:[genericNetworkError,genericNetworkError]}),[]);

        // Control positivo de recuperación tras cambio de red en el MISMO feed:
        // Tick 1: network changed -> bloquea e invalida identidad;
        // Tick 2: TIMEOUT mientras sigue invalidada -> bloquea respaldo;
        // Tick 3: vuelve a 11155420 válido -> recupera y confirma 2.0 BLUE.
        let phase=1;
        const recoveringRpc={
            getNetwork:async()=>{
                if(phase===1)throw realNetworkChangedErr;
                if(phase===2)throw makeErr('RPC timeout','TIMEOUT');
                return {chainId:11155420};
            },
            getTransactionReceipt:async()=>{
                if(phase<=2)throw makeErr('RPC timeout','TIMEOUT');
                return receipt;
            },
            getBlock:async()=>({hash:blockHash,number:100})
        };
        const frames=[];
        const res=new EventEmitter();
        res.set=()=>{};
        res.write=s=>{if(s.startsWith('data: '))frames.push(JSON.parse(s.slice(6)));};
        const feed=createFeed({
            config,
            pool:{
                query:async(sql)=>{
                    const text=String(sql);
                    if(text.includes('rapid_delivery_policies')){
                        return {rows:[{version:1,settings:{enabled:true,allowUnfunded:true,requireDualRpc:true,rapidLimit:'50',safeLimit:'100',buyerLimit:'50',globalLimit:'500'}}]};
                    }
                    if(text.includes("d.state='claim'"))return {rows:[]};
                    return {rows:[settledPolicyRow]};
                }
            },
            rpc:recoveringRpc,
            deliveryNodes:[recoveringRpc,recoveringRpc]
        });
        try{
            feed.subscribe(1,res);
            await new Promise(r=>setTimeout(r,80));
            assert.deepEqual(frames.at(-1),[],'Tick 1 con network changed debe emitir []');
            phase=2;
            await new Promise(r=>setTimeout(r,2650));
            assert.deepEqual(frames.at(-1),[],'Tick 2 con TIMEOUT tras mismatch debe seguir bloqueando respaldo');
            phase=3;
            await new Promise(r=>setTimeout(r,2650));
            const recovered=frames.at(-1)||[];
            assert.equal(recovered.length,1);
            assert.equal(recovered[0].amount,'2.0');
            assert.equal(recovered[0].deliveryState,'confirmed');
        }finally{res.emit('close');}
    }finally{
        if(prevDemoEnv===undefined)delete process.env.IS_DEMO_ENV; else process.env.IS_DEMO_ENV=prevDemoEnv;
        if(prevEnvId===undefined)delete process.env.WINTON_ENVIRONMENT_ID; else process.env.WINTON_ENVIRONMENT_ID=prevEnvId;
    }
});
