'use strict';
const {EventEmitter}=require('events');
const {Interface,id}=require('ethers');
const {follow}=require('../src/services/paymentFollow');
const {createFeed}=require('../src/services/incomingPayments');
const {MarketplacePayments}=require('../src/services/marketplacePayments');

const addr=n=>'0x'+String(n).repeat(40);
const hashHex=n=>'0x'+String(n).repeat(64);
const config={
  chainId:'11155420',
  epoch:'V6_DEMO',
  fingerprint:hashHex('a'),
  contracts:{
    PaymentAuthorization:addr(1),
    PaymentEngine:addr(2),
    RiskRegistry:addr(6),
    ProtocolTreasuryV6:addr(7),
    SaleTermsV61:addr(8)
  }
};

afterEach(()=>jest.restoreAllMocks());

describe('paymentFollow: lectura compartida safe + concurrencia acotada + serialización por firmante',()=>{
  test('lee safe una sola vez, avanza solo <= safe y serializa bajo lock del firmante',async()=>{
    const rows=[
      {id:'00000000-0000-4000-8000-000000000001',sender:addr(3),created_at:new Date().toISOString(),hash:hashHex('1')},
      {id:'00000000-0000-4000-8000-000000000002',sender:addr(3),created_at:new Date().toISOString(),hash:hashHex('2')},
      {id:'00000000-0000-4000-8000-000000000003',sender:addr(3),created_at:new Date().toISOString(),hash:hashHex('3')}
    ];
    let activeLocks=0,maxActiveLocks=0;
    const lockClient={
      query:jest.fn(async sql=>{
        if(sql.includes('pg_try_advisory_lock')){
          activeLocks++;
          maxActiveLocks=Math.max(maxActiveLocks,activeLocks);
          return {rows:[{acquired:true}]};
        }
        if(sql.includes('pg_advisory_unlock')){
          activeLocks--;
          return {};
        }
        return {rows:[]};
      }),
      release:jest.fn()
    };
    const storePool={connect:async()=>lockClient};
    const pool={query:jest.fn(async()=>({rows}))};
    const rpc={
      getBlock:jest.fn(async tag=>tag==='safe'?{number:100}:null),
      getTransactionReceipt:jest.fn(async h=>{
        if(h===hashHex('1'))return {blockNumber:98};
        if(h===hashHex('2'))return {blockNumber:105}; // aún no es safe
        return {blockNumber:100};
      })
    };
    const advanced=[];
    const store={
      finality:'safe',
      pool:storePool,
      get:jest.fn(async opId=>{
        const r=rows.find(x=>x.id===opId);
        return {id:r.id,state:'pending',sender:r.sender,chain_id:'11155420',kind:'marketplace',payload:{fingerprint:config.fingerprint},steps:[{hash:r.hash}]};
      }),
      advanceLocked:jest.fn(async current=>{
        await new Promise(r=>setTimeout(r,10));
        advanced.push(current.id);
      })
    };
    jest.spyOn(console,'info').mockImplementation(()=>{});
    const page={};
    const count=await follow({pool,config,rpc,store},page);
    expect(count).toBe(2);
    expect(rpc.getBlock).toHaveBeenCalledTimes(1);
    expect(rpc.getTransactionReceipt).toHaveBeenCalledTimes(3);
    expect(maxActiveLocks).toBe(1);
    expect(advanced).toEqual([rows[0].id,rows[2].id]);
    expect(page.hasMore).toBe(false);
  });
});

describe('incomingPayments: prioridad receptor, payload enriquecido, reorg y aislamiento',()=>{
  const engineIface=new Interface([
    'event PaymentProcessed(address indexed payer,address indexed payee,uint256 amount,uint256 fee,uint256 blueUsed,uint256 redCreated,uint256 lotId)'
  ]);
  function makeMockRes(){
    const res=new EventEmitter();
    res.headers={};
    res.chunks=[];
    res.destroyed=false;
    res.writableEnded=false;
    res.writableNeedDrain=false;
    res.set=h=>Object.assign(res.headers,h);
    res.write=chunk=>{res.chunks.push(chunk);return true;};
    res.end=()=>{res.writableEnded=true;res.emit('close');};
    res.sendStatus=code=>{res.statusCode=code;res.end();};
    return res;
  }

  test('emite datos enriquecidos solo al receptor autenticado y retira si el bloque deja de ser canónico (reorg)',async()=>{
    const txHash=hashHex('c');
    const blockHash=hashHex('b');
    const paymentLog=engineIface.encodeEventLog(engineIface.getEvent('PaymentProcessed'),[addr(4),addr(5),2000000n,100000n,0n,2100000n,1n]);
    const receipt={
      status:1,
      hash:txHash,
      blockHash,
      blockNumber:500,
      logs:[
        {address:config.contracts.PaymentEngine,topics:paymentLog.topics,data:paymentLog.data}
      ]
    };
    const dbRow={
      cursor_time:'2026-12-22T15:00:00Z',
      id:'11111111-1111-4111-8111-111111111111',
      kind:'marketplace',
      publication_id:'77',
      hash:txHash,
      authorization:{payer:addr(4),payee:addr(5),amount:'2000000',feeBps:'500',blueAmount:'0',redAmount:'2100000',duration:'2592000',nonce:'0',deadline:9999999,agreementHash:id('k'),payerStateHash:id('s')},
      settled:false,
      recipient:8,
      wallet:addr(5),
      payer_username:'Test5',
      concept:'Lavar auto'
    };
    let canonicalBlockHash=blockHash;
    const pool={
      query:jest.fn(async(_sql,params)=>{
        const users=params[1];
        return {rows:users.includes('8')?[dbRow]:[]};
      })
    };
    const rpc={
      getNetwork:jest.fn(async()=>({chainId:11155420n})),
      getTransactionReceipt:jest.fn(async()=>receipt),
      getBlock:jest.fn(async()=>({hash:canonicalBlockHash}))
    };

    const feed=createFeed({pool,rpc,config});
    const res8=makeMockRes();
    const res9=makeMockRes();
    try{
      feed.subscribe(8,res8,60000);
      feed.subscribe(9,res9,60000);

      await new Promise(r=>setTimeout(r,80));
      const events8=res8.chunks.filter(c=>c.startsWith('data: ')).map(c=>JSON.parse(c.slice(6)));
      const events9=res9.chunks.filter(c=>c.startsWith('data: ')).map(c=>JSON.parse(c.slice(6)));
      expect(events8.at(-1)).toEqual([{
        id:dbRow.id,
        kind:'marketplace',
        publicationId:'77',
        amount:'2.0',
        payer:'Test5',
        concept:'Lavar auto',
        settled:false
      }]);
      // Aislamiento entre cuentas: usuario 9 nunca recibe el pago del usuario 8.
      expect(events9.flat()).toEqual([]);

      // Simular reorg: el bloque canónico cambia -> en el siguiente tick debe retirarse el aviso provisional.
      canonicalBlockHash=hashHex('f');
      await new Promise(r=>setTimeout(r,1700));
      const events8AfterReorg=res8.chunks.filter(c=>c.startsWith('data: ')).map(c=>JSON.parse(c.slice(6)));
      expect(events8AfterReorg.at(-1)).toEqual([]);
    }finally{
      res8.end();
      res9.end();
    }
  });
});

describe('marketplacePayments.status: comprobante real confirmado tras settled === true',()=>{
  test('devuelve objeto receipt con datos reales confirmados y amortización',async()=>{
    const row={
      id:'22222222-2222-4222-8222-222222222222',
      kind:'marketplace',
      chain_id:'11155420',
      sender:addr(3),
      state:'confirmed',
      steps:[{hash:hashHex('d')}],
      payload:{
        payerId:11,
        payeeId:8,
        payee:'Test8',
        category:'request',
        publicationId:'55',
        epoch:'V6_DEMO',
        fingerprint:config.fingerprint,
        amount:'2.0',
        authorization:{
          payer:addr(4),
          payee:addr(5),
          amount:'2000000',
          feeBps:'500',
          blueAmount:'500000',
          redAmount:'1600000',
          duration:'2592000',
          nonce:'0',
          deadline:9999999,
          agreementHash:id('k'),
          payerStateHash:id('s')
        }
      }
    };
    const db={
      query:jest.fn(async sql=>{
        if(sql.includes('SELECT * FROM chain_operations'))return {rows:[row]};
        if(sql.includes('SELECT 1 FROM marketplace_payment_settlements'))return {rowCount:1,rows:[{1:1}]};
        if(sql.includes('FROM marketplace_payment_settlements s'))return {
          rows:[{tx_hash:hashHex('d'),applied_at:'2026-12-22T15:05:00.000Z',title:'Lavar auto',amortized_blue:'0.500000'}]
        };
        throw Error('Unexpected SQL: '+sql);
      })
    };
    const svc=new MarketplacePayments(db,{},config,{journalPool:db,walletService:{},relayerKey:'0x'+'1'.repeat(64)});
    const status=await svc.status(11,row.id);
    expect(status.settled).toBe(true);
    expect(status.receipt).toEqual({
      reference:row.id,
      txHash:hashHex('d'),
      concept:'Lavar auto',
      recipient:'Test8',
      category:'request',
      amount:'2.0',
      fee:'0.1',
      total:'2.1',
      blueUsed:'0.5',
      redAssumed:'1.6',
      durationDays:30,
      amortizedBlue:'0.500000',
      settledAt:'2026-12-22T15:05:00.000Z'
    });
  });
});
