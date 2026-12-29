import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {formatUnits} from 'ethers';
import {accountRequest,signSale} from '../modules/recoverableAccount.js';
import {operationRequest} from '../modules/pinOperations.js';
import {includedNotice,observePayment} from '../modules/paymentProgress.js';
import {verifySale} from '../modules/saleConsent.js';
import './SaleExtensionPreview.css';

const fmt=n=>formatUnits(n,6).replace('.',',');
function Review({saleId,publication,autoLoad}) {
  const [data,setData]=useState(null),[notice,setNotice]=useState(''),[accepted,setAccepted]=useState(false);
  const [busy,setBusy]=useState(false),lock=useRef(false),alive=useRef(false);
  const path='/sales/'+saleId;
  async function load(){
    const row=await operationRequest(path);
    if(row.success!==true || String(row.publicationId)!==publication || String(row.acceptanceId)!==saleId ||
      !['buyer','seller'].includes(row.role))throw Error();
    if(row.state==='frozen' && row.signed===false && !expired(row))
      verifySale(row,saleId,publication,await accountRequest('/status'));
    return row;
  }
  const expired=row=>Number(row?.quote?.request?.message?.deadline)*1000<=Date.now();
  async function act(action=''){
    if(lock.current)return;
    lock.current=true;setBusy(true);setAccepted(false);setNotice('Consultando la venta…');
    try{
      let fresh=await load();
      if(!alive.current)return;
      if(action && fresh.role===data.role && fresh.state===data.state && fresh.quote?.digest===data.quote?.digest){
        if(action==='sign'){
          if(!accepted || fresh.signed!==false || expired(fresh))throw Error();
          setNotice('Confirma en tu dispositivo. La firma requiere tu autorización.');
          const signature=await signSale(fresh,saleId,publication);
          if(!alive.current || expired(fresh))throw Error();
          setNotice('Comprobando el registro de tu firma…');
          await operationRequest(path+'/sign',{digest:fresh.quote.digest,signature});
        }else await operationRequest(path+'/'+action,action==='withdraw'?{digest:fresh.quote.digest}:{});
        fresh=await load();
      }
      if(alive.current){setData(fresh);setNotice('');}
    }catch(error){
      const sending=action==='sign'||action==='resume';
      const retry='Consulta el estado de esta venta antes de volver a firmar.';
      setData(null);
      if(action==='quote' && error?.message && [400,402,403,409].includes(Number(error?.status))) {
        setNotice(error.message);
      } else {
        setNotice(sending && [429,503].includes(error?.status)
          ? 'No pudimos confirmar el envío. El servicio o la cuota de patrocinio de red podrían estar temporalmente limitados. Espera unos minutos. '+retry
          : 'No pudimos confirmar el estado. '+retry);
      }
    }finally{lock.current=false;setBusy(false);}
  }
  useEffect(()=>{alive.current=true;if(autoLoad)void act();return ()=>{alive.current=false;};},[]);
  // A submitted sale only needs a read. Never repeat a signature or POST from a timer.
  useEffect(()=>{
    if(data?.state!=='submitted'||busy)return;
    return observePayment({
      lock, read:load,
      onResult:fresh=>{
        if(fresh.role!==data.role||fresh.txHash!==data.txHash||!['submitted','confirmed'].includes(fresh.state)){
          setData(null);setNotice('El estado cambió. Consulta la venta antes de continuar.');return false;
        }
        setData(fresh);setNotice('');
        return fresh.state==='submitted';
      },
      onError:()=>{
        setData(prev=>prev&&({...prev,included:false}));
        setNotice('No se pudo comprobar el pago. No repitas la firma.');
      }
    });
  },[data?.state,data?.role,data?.txHash,busy]);
  const row=data?.quote, m=row?.request?.message, a=row?.amounts;
  const buyer=data?.role==='buyer', timed=Number(m?.extraDays)>0;
  const signed=data?.signed===true;
  const signable=data?.state==='frozen' && data.signed===false && !expired(data);
  return <section className="sale-extension" style={{marginBlock:'1rem',padding:'1rem',border:'1px solid #426080',borderRadius:12}}>
    <h3>Venta #{saleId}</h3>
    {data?.state==='available' && (buyer?<button type="button" disabled={busy} onClick={()=>act('quote')}>Ya recibí la compra · Revisar pago</button>:
      <p>Cuando el comprador confirme la recepción podrás revisar y firmar.</p>)}
    {signable && <>
      <p>{buyer?'Comprador':'Vendedor'} · Precio {fmt(m.price)} BLUE</p>
      <p>Comprador · Comisión ordinaria {fmt(BigInt(a.payerFee)-BigInt(a.extraFee))} y adicional {fmt(a.extraFee)} BLUE.
        Total {fmt(a.total)} BLUE. Aporta {fmt(a.blueAmount)} BLUE y asume {fmt(a.redAmount)} RED.</p>
      <p>Vendedor · Comisión {fmt(a.publisherFee)} BLUE. Recibe {fmt(a.net)} BLUE netos.</p>
      {timed && <p>Los BLUE recibidos quedan bloqueados {m.extraDays} días. Deberás cubrir esos compromisos con otros BLUE en parking (no bloqueados por plazos de compromiso).</p>}
      <p>El parking ordinario dura 30 días. Vencimiento único {Number(m.extraDays)+30} días después de la confirmación.
        Puedes amortizar antes. Las comisiones pactadas se mantienen.</p>
      <p>Comprador · {m.buyer}</p><p>Vendedor · {m.seller}</p>
      <p style={{whiteSpace:'pre-wrap'}}>{data.termsText}</p>
      <p>Firma válida hasta {new Date(Number(m.deadline)*1000).toLocaleString('es')}.</p>
      <label><input type="checkbox" checked={accepted} disabled={busy} onChange={e=>setAccepted(e.target.checked)}/>
        {buyer?'Confirmo la recepción y autorizo el pago indicado.':'Acepto la comisión, el importe neto y las condiciones de disponibilidad.'}</label>
      <p>Con ambas firmas se podrá ejecutar el pago.</p>
      <button type="button" disabled={!accepted||busy} onClick={()=>act('sign')}>Firmar como {buyer?'comprador':'vendedor'}</button>
    </>}
    {data?.state==='frozen' && (expired(data)?<p>La autorización venció. {buyer&&
      <button type="button" disabled={busy} onClick={()=>act('withdraw')}>Retirar cotización vencida</button>}</p>:
      signed && <p>{data.buyerSigned && data.sellerSigned?'Ambas firmas están registradas.':'Tu firma está registrada. La venta espera la otra firma.'}</p>)}
    {data?.state==='prepared'&&<p>El pago está preparado. Aún falta verificar su envío. Puedes reanudar esta operación sin firmar de nuevo.</p>}
    {data?.state==='submitted'&&<p role="status">{includedNotice(data)||'El pago espera confirmación de la red. Puedes consultar su estado sin repetir el envío ni la firma.'}</p>}
    {(data?.state==='prepared'||(data?.state==='frozen'&&data.buyerSigned&&data.sellerSigned&&!expired(data)))&&<button type="button" disabled={busy} onClick={()=>act('resume')}>Reanudar sin otra firma</button>}
    {data?.state==='withdrawn'&&<><p>La cotización se retiró. {buyer?'Revisa las nuevas condiciones antes de autorizar.':'Espera a que el comprador solicite otra cotización.'}</p>
      {buyer&&<button type="button" disabled={busy} onClick={()=>act('quote')}>Solicitar nueva cotización</button>}</>}
    {data?.state==='confirmed'&&data.receipt&&<p>Pago confirmado. Referencia {data.txHash}</p>}
    <p role="status">{notice}</p>
    <button type="button" disabled={busy} onClick={()=>act(data?.state==='submitted'?'resume':'')}>Consultar estado</button>
  </section>;
}

export function mountSaleReviews(host,publication) {
  const slot=document.createElement('div');
  host.prepend(slot);
  const buttons=[...host.querySelectorAll('button[data-sale-payment],button[data-action="confirm-payment"]')].filter(b=>!b.disabled);
  buttons.forEach(b=>{b.disabled=true;});
  let root;
  async function check(){
    slot.textContent='Comprobando las condiciones de venta…';
    try{
      const result=await operationRequest('/sales?publicationId='+publication);
      if(!slot.isConnected)return;
      const ids=result.saleReviewIds;
      if(!result.success||typeof result.saleCheckoutEnabled!=='boolean'||!Array.isArray(ids)||
         ids.some(x=>!/^[1-9]\d{0,18}$/.test(x)))throw Error();
      if(!result.saleCheckoutEnabled)throw Error();
      if(!ids.length && buttons.length)throw Error();
      if(!ids.length){slot.remove();return;}
      buttons.forEach(b=>{b.hidden=true;});
      root=createRoot(slot);
      root.render([...new Set(ids)].map((saleId,i)=><Review key={saleId} autoLoad={i===0} saleId={String(saleId)} publication={publication}/>));
    }catch{
      const retry=document.createElement('button');
      retry.type='button';retry.textContent='Reintentar consulta de venta';retry.onclick=check;
      slot.replaceChildren(retry);
    }
  }
  void check();
  return ()=>{root?.unmount();slot.remove();};
}
