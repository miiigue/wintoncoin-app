'use strict';
// Loopback only. Exercises actual HTTP stream clients, not blockchain throughput.
const http=require('node:http');
const assert=require('node:assert/strict');
const {createFeed}=require('../src/services/incomingPayments');
const {iface}=require('../src/services/marketplacePaymentV6');
async function run(n){
    const payer='0x'+'11'.repeat(20),payee='0x'+'22'.repeat(20);
    const address='0x'+'33'.repeat(20),blockHash='0x'+'44'.repeat(32);
    const log={address,...iface.encodeEventLog('PaymentProcessed',[payer,payee,2000000,100000,0,2100000,1])};
    let start,sql=0,blocks=0,receipts=0;
    const times=[],clients=[],active=new Set();
    const feed=createFeed({
        config:{contracts:{PaymentEngine:address},fingerprint:'test'},
        pool:{query:async(_,args)=>{
            sql++;
            const rows=start?args[1].sort((a,b)=>Number(a)-Number(b)).slice(args[3]?Number(args[3]):0,(args[3]?Number(args[3]):0)+128).map(id=>({id,recipient:id,wallet:payee,kind:'marketplace',
                hash:'0x'+Number(id).toString(16).padStart(64,'0'),
                authorization:{payer,payee,amount:2000000,feeBps:500,blueAmount:0,redAmount:2100000}})):[];
            return {rows};
        }},
        rpc:{getNetwork:async()=>({chainId:11155420}),
            getTransactionReceipt:async hash=>{receipts++;if(process.argv.includes('--slow'))await new Promise(resolve=>setTimeout(resolve,100));return {status:1,hash,blockNumber:10,blockHash,logs:[log]};},
            getBlock:async()=>{blocks++;return {hash:blockHash};}}
    });
    const deadline=setTimeout(()=>{for(const c of clients)c.destroy(Error('benchmark deadline'));},60000);
    const server=http.createServer((req,res)=>{
        res.set=headers=>{for(const [k,v] of Object.entries(headers))res.setHeader(k,v);};
        feed.subscribe(req.url.slice(1),res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',2048,resolve));
    try{
        await Promise.all(Array.from({length:n},(_,i)=>new Promise((resolve,reject)=>{
            const id=String(i+1);
            setTimeout(()=>{
            if(!server.listening)return;
            const req=http.get({host:'127.0.0.1',port:server.address().port,path:'/'+id,agent:false},res=>{
                let buffer='';
                res.on('end',()=>reject(Error('stream closed before complete')));
                res.on('data',chunk=>{
                    buffer+=chunk;
                    const frames=buffer.split('\n\n');buffer=frames.pop();
                    for(const frame of frames){
                        if(frame.startsWith(': open')){
                            active.add(id);
                            if(active.size===n)start=performance.now();
                        }
                        if(!frame.startsWith('data: ')||frame==='data: []')continue;
                        try{
                            const data=JSON.parse(frame.slice(6));
                            assert.deepEqual(data,[{id,kind:'marketplace',publicationId:null,payer:null,concept:null,amount:'2.0',settled:false}]);
                            times.push(performance.now()-start);
                            resolve();
                        }catch(e){reject(e);}
                    }
                });
            });
            req.on('error',err=>reject(Error(err.message+' active='+active.size)));
            req.setTimeout(30000,()=>req.destroy(Error('timeout')));
            clients.push(req);
            },i*4);
        })));
        assert.equal(times.length,n);
        console.log(JSON.stringify({connections:n,sql,blocks,receipts,firstMs:Math.round(times[0]),p95ms:Math.round(times[Math.ceil(.95*n)-1]),maxMs:Math.round(times[n-1])}));
    }finally{clearTimeout(deadline);clients.forEach(c=>c.destroy());server.closeAllConnections();server.close();}
}
run(1001).catch(e=>{console.error(e.message);process.exitCode=1;});
