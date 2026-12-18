import {AbiCoder, TypedDataEncoder, getAddress, id, keccak256, ZeroAddress} from 'ethers';

const fields = [
  ['saleId','bytes32'],['buyer','address'],['seller','address'],['price','uint128'],
  ['buyerFeeBps','uint16'],['sellerFeeBps','uint16'],['extraDays','uint16'],
  ['baseDuration','uint48'],['deadline','uint256'],['agreementHash','bytes32'],['policyVersion','uint256']
].map(([name,type])=>({name,type}));
const check = ok=>{if(!ok)throw Error('Cambió la venta o no se pudieron comprobar sus condiciones.');};
const number = value=>{
  check(typeof value==='string' && /^(0|[1-9]\d{0,77})$/.test(value));
  return BigInt(value);
};

export function verifySale(data,ref,publication,context) {
  const {role,quote,termsText}=data;
  check(data.success===true && data.state==='frozen' && data.signed===false &&
    ['buyer','seller'].includes(role) && String(data.acceptanceId)===ref && String(data.publicationId)===publication &&
    typeof termsText==='string' && termsText.trim().length>0);
  const {request,digest,amounts:a}=quote;
  const {domain,message:m}=request;
  const contract=getAddress(context.configuration.saleContract);
  check(contract!==ZeroAddress && String(context.configuration.chainId)==='11155420' &&
    domain.name==='WintonTermSale' && domain.version==='6.1' && String(domain.chainId)==='11155420' &&
    getAddress(domain.verifyingContract)===contract && request.primaryType==='TermSale' &&
    context.account?.state==='active' && getAddress(context.account.address)===getAddress(m[role]));
  check(new Set([getAddress(m.buyer),getAddress(m.seller),contract,ZeroAddress]).size===4);
  const canonical={name:'WintonTermSale',version:'6.1',chainId:'11155420',verifyingContract:contract};
  const types={TermSale:fields};
  check(TypedDataEncoder.hash(canonical,types,m)===digest &&
    m.saleId===id('WintonTermSale:11155420:acceptance:'+ref) && number(m.policyVersion)>0n &&
    number(m.baseDuration)===2592000n && number(m.deadline)>BigInt(Math.floor(Date.now()/1000)));
  const days=number(m.extraDays),price=number(m.price),extra=number(a.extraBps),base=number(m.buyerFeeBps)-extra;
  const seller=number(m.sellerFeeBps),blue=number(a.blueAmount);
  check(days<=180n && days%30n===0n && price>0n && seller<=1000n && extra<=2000n && base>=0n && base<=1000n);
  const fee=price*extra/10000n, payerFee=price*base/10000n+fee;
  check(number(a.payerFee)===payerFee && number(a.extraFee)===fee && number(a.publisherFee)===price*seller/10000n &&
    number(a.net)+number(a.publisherFee)===price && number(a.total)===price+payerFee && number(a.redAmount)+blue===number(a.total));
  const termsHash=id(JSON.stringify(['WintonTermSale/6.1',publication,ref,id(termsText)]));
  if(days===0n){
    check(extra===0n && a.termsHash===termsHash && m.agreementHash===keccak256(AbiCoder.defaultAbiCoder().encode(
      ['bytes32','tuple(uint256,bytes32,bytes32)'],
      [id('SaleSplit(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)'),[blue,a.payerStateHash,termsHash]])));
  }else check(blue===0n && m.agreementHash===termsHash);
  return {domain:canonical,types,primaryType:'TermSale',message:m};
}
