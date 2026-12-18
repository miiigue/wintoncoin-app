import assert from 'node:assert/strict';
import {id,TypedDataEncoder,AbiCoder,keccak256} from 'ethers';
import {verifySale} from '../src/modules/saleConsent.js';

const fields='bytes32 saleId,address buyer,address seller,uint128 price,uint16 buyerFeeBps,uint16 sellerFeeBps,uint16 extraDays,uint48 baseDuration,uint256 deadline,bytes32 agreementHash,uint256 policyVersion'
  .split(',').map(pair=>{const [type,name]=pair.split(' ');return {type,name};});
const contract='0x'+'1'.repeat(40),buyer='0x'+'2'.repeat(40),seller='0x'+'3'.repeat(40);
const termsText='Zapatos', termsHash=id(JSON.stringify(['WintonTermSale/6.1','13','21',id(termsText)]));
const domain={name:'WintonTermSale',version:'6.1',chainId:'11155420',verifyingContract:contract};
const types={TermSale:fields};
const payerStateHash=id('fixture');
for(const timed of [true,false])for(const role of ['seller','buyer']){
  const blueAmount=timed?'0':'20000000';
  const agreementHash=timed?termsHash:keccak256(AbiCoder.defaultAbiCoder().encode(
    ['bytes32','uint256','bytes32','bytes32'],[id('SaleSplit(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)'),blueAmount,payerStateHash,termsHash]));
  const message={buyer,seller,saleId:id('WintonTermSale:11155420:acceptance:21'),price:'100000000',
    buyerFeeBps:timed?'700':'500',sellerFeeBps:'400',extraDays:timed?'30':'0',baseDuration:'2592000',
    deadline:String(Math.ceil(Date.now()/1000)+900),agreementHash,policyVersion:'1'};
  const data={role,termsText,publicationId:'13',acceptanceId:'21',state:'frozen',success:true,signed:false,
    quote:{request:{message,domain,types,primaryType:'TermSale'},digest:TypedDataEncoder.hash(domain,types,message),amounts:{
      total:timed?'107000000':'105000000',publisherFee:'4000000',payerFee:timed?'7000000':'5000000',
      net:'96000000',extraBps:timed?'200':'0',extraFee:timed?'2000000':'0',blueAmount,
      redAmount:timed?'107000000':'85000000',termsHash,payerStateHash}}};
  const context={configuration:{chainId:11155420,saleContract:contract},account:{state:'active',address:message[role]}};
  assert.deepEqual(verifySale(data,'21','13',context),data.quote.request);
  for(const mutate of [d=>d.signed=true,d=>d.termsText+='!',d=>d.publicationId='14',d=>d.role=role==='buyer'?'seller':'buyer',
    d=>d.quote.request.domain.verifyingContract=seller,d=>d.quote.request.message.price='99',
    d=>d.quote.amounts.redAmount='0',d=>d.quote.amounts.publisherFee='100',d=>d.quote.amounts.extraBps='1']){
    const changed=structuredClone(data); mutate(changed);
    assert.throws(()=>verifySale(changed,'21','13',context));
  }
}
console.log('PASS: cuatro revisiones, 36 rechazos, sin firmar ni enviar');
