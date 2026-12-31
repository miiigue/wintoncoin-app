import React,{useState,useRef,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {formatUnits,TypedDataEncoder} from 'ethers';
import {operationRequest} from '../modules/pinOperations.js';
import {signMarketplace} from '../modules/recoverableAccount.js';
import './OperationAuthorization.css';

import {observePayment, isTrackedPayment, includedNotice} from '../modules/paymentProgress.js';

function SponsorshipInfo({onDismiss}) {
  const dialog=useRef(null);
  const dismissButton=useRef(null);
  React.useLayoutEffect(()=>{
    const node=dialog.current;
    const trigger=document.activeElement;
    const heading=node.closest('section')?.querySelector('h2');
    node.showModal();
    dismissButton.current.focus({preventScroll:true});
    return ()=>{
      node.close();
      if(trigger?.isConnected&&trigger!==document.body&&!trigger.disabled){
        trigger.focus({preventScroll:true});
      }else if(heading?.isConnected){
        heading.tabIndex=-1;
        heading.focus();
      }
    };
  },[]);
  return <dialog ref={dialog} className="operation-dialog" aria-modal="true"
    aria-labelledby="sponsor-info-title" aria-describedby="sponsor-info-description"
    style={{width:'min(420px, calc(100vw - 32px))',margin:'auto',overscrollBehavior:'contain'}}
    onCancel={event=>{event.preventDefault();onDismiss();}}
    onKeyDown={event=>{
      // Entendido es el único control. El pago permanece inactivo detrás del diálogo.
      if(event.key==='Tab'){event.preventDefault();dismissButton.current.focus();}
      if(event.key==='Escape')event.stopPropagation();
    }}>
    <h3 id="sponsor-info-title" style={{margin:'0 0 10px',fontSize:'1.12rem'}}>¿Qué son los envíos gratis?</h3>
    <div id="sponsor-info-description" style={{fontSize:'0.92rem',color:'#e2e8f0'}}>
      <p>WintonCoin cubre el costo de red cuando hay cupo disponible. La comisión de la plataforma se cobra por separado.</p>
      <p>Hay un límite diario por persona y un cupo compartido. Si se agota, podrás volver a intentarlo cuando haya disponibilidad.</p>
    </div>
    <div className="operation-actions">
      <button ref={dismissButton} type="button" onClick={onDismiss} style={{minHeight:'44px',fontWeight:700,touchAction:'manipulation'}}>Entendido</button>
    </div>
  </dialog>;
}

// El servidor vuelve a reservar y verificar el presupuesto al recibir la firma.
// No asumir disponibilidad a partir de respuestas parciales o contradictorias.
async function readQuota(){
  try {
    const data=await operationRequest('/sponsorship-quota');
    if(data?.success!==true||typeof data.enabled!=='boolean')return null;
    if(!data.enabled)return {enabled:false};
    const {limit,used,remaining,globalExhausted}=data;
    if(typeof globalExhausted!=='boolean'||![limit,used,remaining].every(Number.isSafeInteger)
      ||limit<1||used<0||remaining!==(globalExhausted?0:Math.max(0,limit-used)))return null;
    return data;
  }catch{return null;}
}
function hasQuota(data){
  return data?.enabled===true&&!data.globalExhausted&&data.remaining>0;
}

// No usar etiquetas del navegador para identificar al destinatario.
function verifyPaymentContext(id, result, expected) {
  const ctx=result?.paymentContext;
  if(result?.operationId!==id || !ctx || !expected ||
     !ctx.publicationId || ctx.publicationId!==expected.publicationId ||
     typeof ctx.recipient!=='string'|| !ctx.recipient.trim() || ctx.recipient!==expected.recipient ||
     typeof ctx.address!=='string' || !/^0x[0-9a-f]{40}$/i.test(ctx.address) ||
     ctx.address.toLowerCase()!==expected.address?.toLowerCase() ||
     (result.authorization && (result.authorization.message?.payee?.toLowerCase()!==ctx.address.toLowerCase() ||
       ctx.concept!==expected.concept))) {
    throw new Error('No pudimos verificar este pago. Cierra el resumen y consulta tu historial antes de continuar.');
  }
}
function Dialog({id,quote,onClose}) {
  const {recipient,concept}=quote.paymentContext;
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(()=>sessionStorage.getItem('winton-marketplace-submitted:'+id)==='true'?'Estamos comprobando el estado sin repetir el envío.':'Revisa el pago antes de confirmarlo en tu dispositivo.');
  const a=quote.authorization?.message;
  const inFlight=useRef(false);
  const closed=useRef(false);
  const close=result=>{if(!closed.current){closed.current=true;onClose(result);}};
  const submittedKey='winton-marketplace-submitted:'+id;
  const [checkOnly,setCheckOnly]=useState(()=>sessionStorage.getItem(submittedKey)==='true');
  const mayRetry=result=>result.state==='prepared'&&result.canRetryAuthorization===true&&Boolean(result.authorization);
  const [retryAvailable,setRetryAvailable]=useState(()=>checkOnly&&mayRetry(quote));
  const [reviewingRetry,setReviewingRetry]=useState(false);
  const [phase,setPhase]=useState(()=>sessionStorage.getItem(submittedKey)==='true'?'pending':'review');
  const [quota,setQuota]=useState(null);
  const [showSponsorInfo,setShowSponsorInfo]=useState(false);
  const [loadingQuota,setLoadingQuota]=useState(!checkOnly);
  const quotaInFlight=useRef(false);
  async function refreshQuota(){
    if(checkOnly||closed.current||inFlight.current||quotaInFlight.current||document.hidden)return;
    quotaInFlight.current=true;
    setLoadingQuota(true);
    const data=await readQuota();
    quotaInFlight.current=false;
    if(!closed.current){
      setQuota(data);
      setLoadingQuota(false);
    }
  }
  useEffect(()=>{
    if(checkOnly)return;
    void refreshQuota();
    const timer=setInterval(refreshQuota,30000);
    document.addEventListener('visibilitychange',refreshQuota);
    return ()=>{
      clearInterval(timer);
      document.removeEventListener('visibilitychange',refreshQuota);
    };
  },[checkOnly]);
  const [registered,setRegistered]=useState(false);
  const [included,setIncluded]=useState(false);
  const terminal=result=>result.settled===true||result.state==='failed'||result.state==='conflict'||result.state==='abandoned'||(result.state==='expired'&&result.canRenew===true);
  function present(result){
    if(closed.current)return;
    verifyPaymentContext(id,result,quote.paymentContext);
    if(terminal(result)){
      try{localStorage.removeItem('winton-pending-payment-watch');}catch{/* noop */}
      if(result?.settled===true){
        window.dispatchEvent(new CustomEvent('winton:outgoing-payment-settled'));
      }
      close(result);
      return;
    }
    const notice=includedNotice(result);
    setRegistered(isTrackedPayment(result));
    setIncluded(Boolean(notice));
    setRetryAvailable(mayRetry(result));
    setPhase('pending');
    setMessage(notice || (result.authorization
      ? mayRetry(result)?'El servidor confirma que no hay un envío registrado. Puedes revisar el mismo pago o cerrar para solicitar la cancelación.':'Verificando si la autorización llegó al servidor. No vuelvas a firmar.'
      : 'Puedes cerrar esta ventana. Te avisaremos al confirmarse.'));
  }
  useEffect(()=>{
    if(!checkOnly)return;
    return observePayment({
      lock:inFlight, tracked:registered,
      read:()=>operationRequest('/marketplace/'+id),
      onResult:result=>{present(result);return !closed.current;},
      onError:()=>{setIncluded(false);setRetryAvailable(false);setMessage('No pudimos actualizar el estado. Conservamos el pago. Consulta este mismo pago antes de continuar.');},
      onBusy:value=>{setBusy(value);if(value)setPhase('checking');}
    });
  },[checkOnly,id,registered]);
  async function confirm(){
    if(inFlight.current||showSponsorInfo||noSponsorship||(!checkOnly&&quotaInFlight.current))return;
    inFlight.current=true;setBusy(true);
    let submitting=false;
    try {
      setPhase('checking');setIncluded(false);setMessage('Consultando el estado de este pago…');
      const [fresh,available]=await Promise.all([
        operationRequest('/marketplace/'+id),
        checkOnly?null:readQuota()
      ]);
      if(closed.current)return;
      verifyPaymentContext(id,fresh,quote.paymentContext);
      if(terminal(fresh)){present(fresh);return;}
      if(checkOnly||!fresh.authorization||(reviewingRetry&&!mayRetry(fresh))){
        setCheckOnly(true);present(fresh);return;
      }
      setQuota(available);
      if(!hasQuota(available)||document.hidden){
        setMessage('No se solicitó tu firma. Revisa el cupo antes de confirmar.');
        return;
      }
      const digest=x=>TypedDataEncoder.hash(x.domain,x.types,x.message);
      if(digest(fresh.authorization)!==digest(quote.authorization))throw new Error('El pago cambió. Cierra y abre nuevamente el resumen.');
      setPhase('signing');setMessage('Confirma el pago con la seguridad de tu dispositivo…');
      let timer;
      let signature;
      try {
        signature=await Promise.race([signMarketplace(fresh.authorization),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('No se completó la firma a tiempo. No enviamos este intento de pago. Cierra la ventana de seguridad del dispositivo antes de reintentar.')),90000);})]);
      } finally {clearTimeout(timer);}
      if(closed.current)return;
      sessionStorage.setItem(submittedKey,'true');
      try{localStorage.setItem('winton-pending-payment-watch',String(Date.now()));}catch{/* noop */}
      window.dispatchEvent(new CustomEvent('winton:outgoing-payment-started'));
      submitting=true;setCheckOnly(true);setRetryAvailable(false);
      setPhase('sending');
      setMessage('Enviando pago…');
      const result=await operationRequest('/marketplace/'+id+'/authorize',{signature});
      present(result);
    }catch(e){
      if(closed.current)return;
      if(submitting){setCheckOnly(true);setMessage('No pudimos confirmar el pago. Revisa su estado antes de repetirlo. Ref. '+String(id).slice(0,8));}
      else setMessage(e.message||'No se pudo completar la autorización.');
    }finally{inFlight.current=false;if(!closed.current){setBusy(false);setPhase('idle');}}
  }
  const noSponsorship=!checkOnly&&(loadingQuota||!hasQuota(quota));
  return <div className="operation-backdrop"><section className="operation-dialog" role="dialog" aria-modal="true" aria-labelledby="marketplace-sign-title" data-priority="signature">
    <div style={{display:'flex',alignItems:'center',gap:'10px',marginBottom:'12px'}}>
      <span style={{fontSize:'1.5rem'}}>{checkOnly?(included?'🟢':'⏳'):'🔐'}</span>
      <h2 id="marketplace-sign-title" style={{margin:0,fontSize:'1.3rem'}}>{checkOnly?(included?'Pago enviado':'Pago en proceso'):'Confirmar pago'}</h2>
    </div>
    {a&&<div style={{background:'rgba(255,255,255,0.05)',padding:'12px 14px',borderRadius:'10px',marginBottom:'14px',border:'1px solid rgba(255,255,255,0.08)'}}>
      {concept&&<p style={{margin:'4px 0',overflowWrap:'anywhere'}}><strong>Concepto:</strong> {concept}</p>}
      <p style={{margin:'4px 0',overflowWrap:'anywhere'}}><strong>Destinatario:</strong> {recipient?`@${recipient}`:<span className="operation-address" style={{color:'#38bdf8',fontSize:'0.85rem'}}>{a.payee}</span>}</p>
      <p style={{margin:'4px 0'}}><strong>Importe:</strong> {formatUnits(a.amount,6)} BLUE</p>
      <p style={{margin:'4px 0'}}><strong>Comisión:</strong> {formatUnits(BigInt(a.amount)*BigInt(a.feeBps)/10000n,6)} BLUE</p>
      <p><strong>Total:</strong> {formatUnits(BigInt(a.amount)+BigInt(a.amount)*BigInt(a.feeBps)/10000n,6)} BLUE</p>
      {a.blueAmount!==undefined&&<>
        <p><strong>BLUE que utilizarás:</strong> {formatUnits(a.blueAmount,6)} BLUE, incluido saldo en espera disponible.</p>
        <p><strong>Compromiso RED nuevo:</strong> {formatUnits(a.redAmount,6)} RED</p>
        {BigInt(a.redAmount)>0n&&<p><strong>Plazo del nuevo compromiso:</strong> {Number(a.duration)/86400} días desde que se confirme el pago.</p>}
      </>}
      {!checkOnly&&<>
        <p role="status" style={{margin:'8px 0',color:'#fde68a'}}>
          {loadingQuota?'Comprobando tu cupo…'
            :!quota?'No pudimos comprobar tu cupo.'
            :!quota.enabled?'Patrocinio no disponible en este momento.'
            :quota.globalExhausted?'Se agotó el cupo general.'
            :quota.remaining===0?'Agotaste tu cupo diario.':null}
        </p>
        {!loadingQuota&&!hasQuota(quota)&&<button type="button" disabled={busy}
          style={{minHeight:'44px',padding:'8px 12px',touchAction:'manipulation'}} onClick={refreshQuota}>Actualizar cupo</button>}
      </>}
      {!checkOnly&&quota?.enabled&&<button
        type="button"
        disabled={busy}
        aria-haspopup="dialog"
        onClick={event=>{event.currentTarget.focus();setShowSponsorInfo(true);}}
        style={{
          margin:'8px 0 0',
          padding:'8px 12px',
          minHeight:'44px',
          width:'100%',
          textAlign:'left',
          borderRadius:'8px',
          border:(!quota.globalExhausted&&quota.remaining>0)?'1px solid rgba(86,239,192,0.35)':'1px solid rgba(253,230,138,0.35)',
          background:(!quota.globalExhausted&&quota.remaining>0)?'rgba(86,239,192,0.08)':'rgba(253,230,138,0.08)',
          color:(!quota.globalExhausted&&quota.remaining>0)?'#56efc0':'#fde68a',
          fontSize:'0.86rem',
          fontWeight:600,
          cursor:'pointer',
          touchAction:'manipulation'
        }}
      >
        {(!quota.globalExhausted&&quota.remaining>0)?`Has usado: ${quota.used} de ${quota.limit} envíos gratis de hoy ⓘ`:'Sin envíos gratis disponibles ahora. Ver detalles ⓘ'}
      </button>}
    </div>}
    <p style={{fontSize:'0.85rem',color:'#94a3b8',marginBottom:'14px',lineHeight:'1.4'}}>
      Nunca compartas tu frase de recuperación.
    </p>
    <div style={{
      background: checkOnly ? 'rgba(56, 189, 248, 0.12)' : 'rgba(255, 255, 255, 0.05)',
      border: checkOnly ? '1px solid rgba(56, 189, 248, 0.3)' : '1px solid rgba(255, 255, 255, 0.1)',
      borderRadius: '10px',
      padding: '12px 14px',
      marginBottom: '16px',
      display: 'flex',
      alignItems: 'center',
      gap: '12px'
    }}>
      {busy && <span className="spinner" style={{display:'inline-block',width:'18px',height:'18px',border:'2px solid #38bdf8',borderTopColor:'transparent',borderRadius:'50%',animation:'spin 1s linear infinite',flexShrink:0}}></span>}
      <p role="status" style={{margin:0,fontSize:'0.9rem',color:checkOnly?'#38bdf8':'#f1f5f9',lineHeight:'1.4'}}>{message}</p>
    </div>
    {checkOnly&&retryAvailable&&<button disabled={busy} style={{minHeight:'44px',padding:'10px 18px',borderRadius:'8px',marginBottom:'10px',width:'100%',cursor:'pointer',touchAction:'manipulation'}} onClick={()=>{
      if(inFlight.current)return;
      setQuota(null);setLoadingQuota(true);setReviewingRetry(true);setCheckOnly(false);setPhase('review');
      setMessage('Revisa el mismo importe y destinatario. Solo se pedirá otra firma si el servidor sigue sin registrar un envío.');
    }}>Revisar pago sin enviar</button>}
    <div style={{display:'flex',gap:'10px',justifyContent:'flex-end',flexWrap:'wrap'}}>
      <button disabled={busy&&!checkOnly&&phase==='sending'} onClick={()=>close(null)} style={{background:'transparent',border:'1px solid #64748b',color:'#cbd5e1',minHeight:'44px',padding:'10px 18px',borderRadius:'8px',cursor:'pointer',touchAction:'manipulation'}}>Cerrar</button>
      <button disabled={busy||(!a&&!checkOnly)||noSponsorship} onClick={confirm} style={{minHeight:'44px',padding:'10px 18px',borderRadius:'8px',cursor:noSponsorship?'not-allowed':'pointer',opacity:noSponsorship?0.55:1,touchAction:'manipulation'}}>{busy?(phase==='signing'?'Esperando tu dispositivo…':phase==='sending'?'Enviando autorización…':'Consultando pago…'):checkOnly?'Consultar estado del pago':'Confirmar con mi dispositivo'}</button>
    </div>
    {showSponsorInfo&&<SponsorshipInfo onDismiss={()=>setShowSponsorInfo(false)}/>}
  </section></div>;
}
export async function authorizeMarketplace(id,{quote:existingQuote}={}){
  const quote=existingQuote||await operationRequest('/marketplace/'+id);
  verifyPaymentContext(id,quote,quote.paymentContext);
  if(!quote.authorization)return quote;
  return new Promise(resolve=>{
    const container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container);
    root.render(<Dialog id={id} quote={quote} onClose={result=>{root.unmount();container.remove();resolve(result);}}/>);
  });
}
