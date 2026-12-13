'use strict';
const {ChainOperationStore}=require('../src/services/chainOperationStore');
const hash=n=>'0x'+String(n).padStart(64,'0');
const step=n=>({hash:hash(n),blockHash:hash(n+10),confirmed:true,raw:'0x00'});
function fixture({steps=[step(1)],planLength=2,receipt,chainId=11155420n,cas=1}={}) {
    const row={id:'11111111-1111-1111-1111-111111111111',chain_id:'11155420',sender:'0xsender',
        kind:'marketplace',state:'conflict',error_code:'REORG_AFTER_CONFIRMATION',steps,payload:{planLength},projection:{}};
    const client={query:jest.fn(async sql=>{
        if(sql.startsWith('SELECT * FROM chain_operations WHERE id='))return {rows:[row],rowCount:1};
        if(sql.includes('pg_try_advisory_lock'))return {rows:[{acquired:true}]};
        return {rows:[],rowCount:sql.includes('RETURNING id')?cas:1};
    }),release:jest.fn()};
    const pool={connect:jest.fn(async()=>client),query:jest.fn(async()=>({rows:[row],rowCount:1}))};
    const provider={getNetwork:jest.fn(async()=>({chainId})),
        getBlock:jest.fn(async number=>number==='safe'||number===100?{number:100,hash:hash(100)}:{number,hash:hash(number+10)}),
        getTransactionReceipt:jest.fn(async txHash=>receipt===undefined?{status:1,blockNumber:Number(BigInt(txHash)),blockHash:hash(Number(BigInt(txHash))+10)}:receipt),
        broadcastTransaction:jest.fn(),getTransactionCount:jest.fn()};
    const store=new ChainOperationStore(pool,provider,{deployment:{configuration:()=>({chainId:'11155420',epoch:'V6_DEMO'})}});
    const advance=jest.spyOn(store,'advanceLocked');
    return {row,store,client,pool,provider,advance};
}
describe('read-only recovery of REORG_AFTER_CONFIRMATION',()=>{
    test.each([
        ['missing receipt',null],
        ['different block',{status:1,blockNumber:1,blockHash:hash(99)}],
        ['reverted receipt',{status:0,blockNumber:1,blockHash:hash(11)}]
    ])('%s remains conflict with no writes or broadcast',async(_,receipt)=>{
        const f=fixture({receipt});
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state:'conflict'});
        expect(f.pool.query).toHaveBeenCalledTimes(1);
        expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining('SELECT * FROM chain_operations WHERE id='),[f.row.id,null]);
        expect(f.client.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);
        expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
        expect(f.advance).not.toHaveBeenCalled();
    });
    test('no saved confirmed step cannot be released',async()=>{
        const f=fixture({steps:[{...step(1),confirmed:false}]});
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state:'conflict'});
        expect(f.provider.getTransactionReceipt).not.toHaveBeenCalled();
    });
    test('one valid receipt cannot release a second missing confirmed receipt',async()=>{
        const f=fixture({steps:[step(1),step(2)]});
        f.provider.getTransactionReceipt.mockImplementation(async txHash=>txHash===hash(1)?{status:1,blockNumber:1,blockHash:hash(11)}:null);
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state:'conflict'});
        expect(f.client.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);
    });
    test.each([
        [[step(1)],2,'prepared'],
        [[step(1)],1,'pending'],
        [[step(1),{...step(2),confirmed:false}],3,'pending']
    ])('canonical saved receipts recover to %s without delivery',async(steps,planLength,state)=>{
        const f=fixture({steps,planLength});
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state});
        const update=f.client.query.mock.calls.find(([sql])=>sql.startsWith('UPDATE'));
        expect(update[0]).toContain("state='conflict' AND error_code=$3 AND steps=$4::jsonb");
        expect(update[1].slice(0,4)).toEqual([f.row.id,state,'REORG_AFTER_CONFIRMATION',JSON.stringify(steps)]);
        const audit=f.client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO audit_log'));
        expect(audit[1][0]).toBe('CHAIN_OPERATION_REORG_REVALIDATED');
        expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
        expect(f.provider.getTransactionCount).not.toHaveBeenCalled();
        expect(f.advance).not.toHaveBeenCalled();
    });
    test.each(['non-demo','config-error'])('scope guard blocks %s',async mode=>{
        const f=fixture();
        f.store.deployment.configuration=()=>{if(mode==='config-error')throw new Error('config');return {chainId:'1',epoch:'V6_MAINNET'};};
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state:'conflict'});
        expect(f.provider.getNetwork).not.toHaveBeenCalled();
        expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
    });
    test('chain identity mismatch cannot release',async()=>{
        const f=fixture({chainId:1n});
        expect(await f.store.reconcile(f.row.id)).toMatchObject({state:'conflict'});
        expect(f.provider.getTransactionReceipt).not.toHaveBeenCalled();
    });
    test('CAS loss rolls back and never records recovery or broadcasts',async()=>{
        const f=fixture({cas:0});
        await expect(f.store.reconcile(f.row.id)).rejects.toThrow(/cambió/);
        expect(f.client.query).toHaveBeenCalledWith('ROLLBACK');
        expect(f.client.query.mock.calls.some(([sql])=>sql.includes('INSERT INTO audit_log'))).toBe(false);
        expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
    });
    test('sweep selects receipt recovery independently of quarantine release',async()=>{
        const f=fixture();
        f.pool.query.mockResolvedValueOnce({rows:[],rowCount:0});
        await f.store.sweep();
        expect(f.pool.query.mock.calls[0][0]).toContain("OR (state='conflict' AND error_code='REORG_AFTER_CONFIRMATION')");
    });
});


describe('incomplete historical RPC reads after confirmation',()=>{
 test('missing confirmed receipt stays pending without advancing or broadcasting',async()=>{
  const f=fixture({receipt:null});f.row.state='pending';f.row.error_code=null;
  const result=await f.store.advanceLocked(f.row,f.client);
  expect(result.state).toBe('pending');
  expect(f.client.query.mock.calls.some(([sql])=>sql.includes("state='conflict'"))).toBe(false);
  expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
 });
 test('a different receipt block remains a real conflict',async()=>{
  const f=fixture({receipt:{status:1,blockNumber:1,blockHash:hash(99)}});f.row.state='pending';
  expect(await f.store.advanceLocked(f.row,f.client)).toMatchObject({state:'conflict'});
  expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("error_code='REORG_AFTER_CONFIRMATION'"),[f.row.id]);
  expect(f.provider.broadcastTransaction).not.toHaveBeenCalled();
 });
});
