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
          ? 'Hay mucha demanda ahora. Intenta en unos minutos. '+retry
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
  const buyerLabel = data?.buyerUsername ? `@${data.buyerUsername}` : (m?.buyer ? `${String(m.buyer).slice(0,6)}…${String(m.buyer).slice(-4)}` : '');
  const sellerLabel = data?.sellerUsername ? `@${data.sellerUsername}` : (m?.seller ? `${String(m.seller).slice(0,6)}…${String(m.seller).slice(-4)}` : '');
  const shortRef = data?.txHash ? String(data.txHash).slice(0,8) : '';
  return <section className="sale-extension" style={{marginBlock:'1rem',padding:'1rem',border:'1px solid #426080',borderRadius:12}}>
    <h3>Venta #{saleId}</h3>
    {data?.state==='available' && (buyer?<button type="button" disabled={busy} onClick={()=>act('quote')} style={{minHeight:'44px',touchAction:'manipulation'}}>Ya recibí la compra · Revisar pago</button>:
      <p>Cuando el comprador confirme la recepción podrás revisar y firmar.</p>)}
    {signable && <>
      <p>{buyer?'Comprador':'Vendedor'} · Precio {fmt(m.price)} BLUE</p>
      <p>Comprador · Total {fmt(a.total)} BLUE (comisión base {fmt(BigInt(a.payerFee)-BigInt(a.extraFee))}{BigInt(a.extraFee)>0n?` y extra ${fmt(a.extraFee)}`:''} BLUE). Aporta {fmt(a.blueAmount)} BLUE y asume {fmt(a.redAmount)} RED.</p>
      <p>Vendedor · Comisión {fmt(a.publisherFee)} BLUE. Recibe {fmt(a.net)} BLUE netos.</p>
      {timed && <p>Estos BLUE quedarán bloqueados {m.extraDays} días. Mientras tanto, tus otros vencimientos se cubren con tu saldo BLUE disponible o en espera.</p>}
      <p>Plazo de espera: 30 días. Vencimiento total del compromiso RED: {Number(m.extraDays)+30} días desde la confirmación. Puedes cubrirlo antes manteniendo las comisiones pactadas.</p>
      {buyerLabel && <p>Comprador: {buyerLabel}</p>}
      {sellerLabel && <p>Vendedor: {sellerLabel}</p>}
      <p style={{whiteSpace:'pre-wrap'}}>{data.termsText}</p>
      <p>Resumen válido hasta {new Date(Number(m.deadline)*1000).toLocaleString('es')}.</p>
      <label style={{display:'flex',gap:'8px',alignItems:'flex-start',minHeight:'44px',cursor:'pointer'}}><input type="checkbox" checked={accepted} disabled={busy} onChange={e=>setAccepted(e.target.checked)}/>
        <span>{buyer?'Confirmo la recepción y autorizo el pago indicado.':'Acepto la comisión, el importe neto y las condiciones de disponibilidad.'}</span></label>
      <p>Con ambas firmas se ejecutará el pago.</p>
      <button type="button" disabled={!accepted||busy} onClick={()=>act('sign')} style={{minHeight:'44px',touchAction:'manipulation'}}>Firmar como {buyer?'comprador':'vendedor'}</button>
    </>}
    {data?.state==='frozen' && (expired(data)?<p>Este resumen venció. {buyer&&
      <button type="button" disabled={busy} onClick={()=>act('withdraw')} style={{minHeight:'44px',touchAction:'manipulation'}}>Actualizar resumen</button>}</p>:
      signed && <p>{data.buyerSigned && data.sellerSigned?'Ambas firmas están registradas.':'Tu firma está registrada. La venta espera la otra firma.'}</p>)}
    {data?.state==='prepared'&&<p>El pago está preparado. Aún falta verificar su envío. Puedes reanudar esta operación sin firmar de nuevo.</p>}
    {data?.state==='submitted'&&<p role="status">{includedNotice(data)||'El pago espera confirmación. Puedes consultar su estado sin repetir el envío ni la firma.'}</p>}
    {(data?.state==='prepared'||(data?.state==='frozen'&&data.buyerSigned&&data.sellerSigned&&!expired(data)))&&<button type="button" disabled={busy} onClick={()=>act('resume')} style={{minHeight:'44px',touchAction:'manipulation'}}>Reanudar sin otra firma</button>}
    {data?.state==='withdrawn'&&<><p>Este resumen venció. {buyer?'Actualiza el resumen para revisar las condiciones vigentes antes de autorizar.':'Espera a que el comprador actualice el resumen.'}</p>
      {buyer&&<button type="button" disabled={busy} onClick={()=>act('quote')} style={{minHeight:'44px',touchAction:'manipulation'}}>Actualizar resumen</button>}</>}
    {data?.state==='confirmed'&&data.receipt&&<p>Pago confirmado. Referencia {shortRef}</p>}
    <p role="status">{notice}</p>
    <button type="button" disabled={busy} onClick={()=>act(data?.state==='submitted'?'resume':'')} style={{minHeight:'44px',touchAction:'manipulation'}}>Consultar estado</button>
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
      retry.type='button';retry.textContent='Reintentar consulta de venta';retry.style.minHeight='44px';retry.style.touchAction='manipulation';retry.onclick=check;
      slot.replaceChildren(retry);
    }
  }
  void check();
  return ()=>{root?.unmount();slot.remove();};
}
