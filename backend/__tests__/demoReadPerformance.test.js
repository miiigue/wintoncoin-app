'use strict';
const deployment=require('../src/services/marketplaceDeployment');
const candidate=require('../src/services/v6CandidateStatus');
const {read}=require('../src/services/publicDeployment');
const {ChainRpcProvider}=require('../src/services/chainRpcProvider');
const safe=require('../src/services/safeAccountPolicy');
const {keccak256,zeroPadValue}=require('ethers');
const env=process.env;
const contracts={ExchangeRouter:'0x01', PaymentEngine:'0x02'};
const release={epoch:'V6_DEMO',chainId:'11155420',contracts,fingerprint:'0x'+'a'.repeat(64)};
const result={chainId:release.chainId,blockNumber:21,mode:'NORMAL',contracts};
beforeEach(()=>{
    process.env={...env,IS_DEMO_ENV:'true',WINTON_ENVIRONMENT_ID:'demo',WINTON_V6_MANIFEST_SHA256:'a'.repeat(64)};
    jest.spyOn(deployment,'configuration').mockReturnValue(release);
});
afterEach(()=>{process.env=env;jest.restoreAllMocks();});

test('1000 concurrent readers share one verification, next request detects freeze', async()=>{
    const pool={query:jest.fn().mockResolvedValue({rowCount:1,rows:[{setting_value:'false'}]})};
    const inspect=jest.spyOn(candidate,'inspect').mockResolvedValue({configured:true,...result});
    const responses=await Promise.all(Array.from({length:1000},()=>read(pool)));
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(responses.every(x=>x.operations.enabled && x.contracts.CoreProtocol===contracts.PaymentEngine)).toBe(true);
    inspect.mockResolvedValue({configured:true,...result,mode:'PRELAUNCH_FROZEN'});
    expect((await read(pool)).operations.enabled).toBe(false);
    expect(inspect).toHaveBeenCalledTimes(2);
});
test('prelaunch and failed reads never retain a prior response',async()=>{
    const pool={query:jest.fn().mockResolvedValue({rowCount:1,rows:[{setting_value:'true'}]})};
    const rpc={destroy:jest.fn()};
    jest.spyOn(deployment,'provider').mockReturnValue(rpc);
    jest.spyOn(deployment,'validate').mockRejectedValueOnce(Error('offline')).mockResolvedValue(result);
    await expect(read(pool)).rejects.toThrow('offline');
    expect((await read(pool)).operations.reason).toBe('PRELAUNCH_ACTIVE');
    expect(rpc.destroy).toHaveBeenCalledTimes(2);
});

test.each(['ok','reorg','guard','owner','guardian'])('Safe verification at a single block: %s',async scenario=>{
    const addr='0x'+'1'.repeat(40), other='0x'+'2'.repeat(40);
    const rpc=new ChainRpcProvider(['http://127.0.0.1:1'],11155420);
    const proto=ChainRpcProvider.prototype;
    const item={address:addr,codeHash:keccak256('0x12')};
    const config={chainId:'11155420',proxyCodeHash:item.codeHash,safeVersion:'1',
        contracts:{singleton:item,fallbackHandler:item,recoveryModule:item},recoveryDeploymentEvidence:true};
    jest.spyOn(proto,'getNetwork').mockResolvedValue({chainId:11155420n});
    jest.spyOn(proto,'getBlock').mockResolvedValueOnce({number:21,hash:'a'}).mockResolvedValue({number:21,hash:scenario==='reorg'?'b':'a'});
    const code=jest.spyOn(proto,'getCode').mockResolvedValue('0x12');
    const storage=jest.spyOn(proto,'getStorage').mockResolvedValueOnce(zeroPadValue(addr,32))
        .mockResolvedValueOnce(scenario==='guard'?'0x01':'0x00').mockResolvedValueOnce(zeroPadValue(addr,32));
    const {Interface}=require('ethers');
    const iface=new Interface([...safe.abi,...safe.recoveryAbi]);
    const responses={getOwners:[[scenario==='owner'?other:addr]],VERSION:['1'],getThreshold:[1n],
        getModulesPaginated:[[addr],safe.SENTINEL],getGuardians:[[scenario==='guardian'?other:addr]],threshold:[1n]};
    jest.spyOn(proto,'call').mockImplementation(async tx=>{
        expect(tx.blockTag).toBe(21);
        const name=iface.parseTransaction(tx).name;
        return iface.encodeFunctionResult(name,responses[name]);
    });
    try {
        const check=safe.validateAccount(rpc,config,{address:addr,passkey:{owner:addr},recovery_address:addr});
        if(scenario==='ok') expect((await check).runner).toBe(rpc);
        else await expect(check).rejects.toThrow(/bloque|extensiones|acceso|Respaldo/);
        expect(code.mock.calls.every(x=>x[1]===21)).toBe(true);
        expect(storage.mock.calls.every(x=>x[2]===21)).toBe(true);
    } finally {rpc.destroy();}
});
