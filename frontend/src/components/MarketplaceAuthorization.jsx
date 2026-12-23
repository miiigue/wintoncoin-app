import React,{useState,useRef,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {formatUnits,TypedDataEncoder} from 'ethers';
import {operationRequest} from '../modules/pinOperations.js';
import {signMarketplace} from '../modules/recoverableAccount.js';
import './OperationAuthorization.css';

// Sondeo progresivo acotado SOLO tras envío registrado (2s -> 3s -> 4s -> 6s -> 10s) con dispersión aleatoria.
const POLL_SCHEDULE_MS=[2000,3000,4000,6000,10000];
function nextPollDelay(attempt,retryAfterMs){
  if(Number.isFinite(retryAfterMs)&&retryAfterMs>0)return retryAfterMs;
  const base=POLL_SCHEDULE_MS[Math.min(attempt,POLL_SCHEDULE_MS.length-1)];
  const jitter=Math.round(base*(Math.random()*0.3-0.15));
  return Math.max(1000,base+jitter);
}

function Dialog({id,quote,onClose,recipient}) {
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
  useEffect(()=>{
    let cancelled=false;
    operationRequest('/sponsorship-quota')
      .then(data=>{if(!cancelled&&data?.success&&typeof data.limit==='number')setQuota(data);})
      .catch(()=>{/* Si no responde la cuota, no bloqueamos el resumen */});
    return ()=>{cancelled=true;};
  },[]);
  const [registered,setRegistered]=useState(false);
  const [executed,setExecuted]=useState(false);
  const terminal=result=>result.settled===true||result.state==='failed'||result.state==='conflict'||result.state==='abandoned'||(result.state==='expired'&&result.canRenew===true);
  function present(result){
    if(closed.current)return;
    if(terminal(result)){close(result);return;}
    const tracked=['pending','confirmed'].includes(result.state)&&/^0x[0-9a-f]{64}$/i.test(result.txHash);
    setRegistered(tracked);
    setExecuted(tracked&&result.state==='confirmed');
    setRetryAvailable(mayRetry(result));
    setPhase('pending');
    setMessage(result.authorization
      ? mayRetry(result)?'El servidor confirma que no hay un envío registrado. Puedes revisar el mismo pago o cerrar para solicitar la cancelación.':'Verificando si la autorización llegó al servidor. No vuelvas a firmar.'
      : 'Estamos comprobando el pago. Puedes cerrar esta ventana. No repitas el envío.');
  }
  useEffect(()=>{
    if(!checkOnly)return;
    let cancelled=false,timer,attempt=0;
    const schedule=(retryAfterMs=null)=>{
      clearTimeout(timer);
      if(cancelled||closed.current)return;
      timer=setTimeout(poll,registered?nextPollDelay(attempt,retryAfterMs):Math.max(10000,retryAfterMs||0));
    };
    const poll=async()=>{
      if(cancelled||closed.current)return;
      if(document.hidden){return;}
      let retryAfterMs=null;
      if(!inFlight.current){
        inFlight.current=true;setBusy(true);setPhase('checking');
        try{
          const result=await operationRequest('/marketplace/'+id);
          attempt++;
          if(!cancelled)present(result);
        }catch(err){
          attempt++;
          retryAfterMs=err?.retryAfterMs||null;
          if(!cancelled){setRetryAvailable(false);setMessage('No pudimos actualizar el estado. Conservamos el pago y volveremos a consultar.');}
        }finally{inFlight.current=false;if(!cancelled)setBusy(false);}
      }
      schedule(retryAfterMs);
    };
    const onVisibility=()=>{
      if(!document.hidden&&!cancelled&&!closed.current&&!inFlight.current){
        clearTimeout(timer);
        void poll();
      }
    };
    document.addEventListener('visibilitychange',onVisibility);
    schedule();
    return ()=>{cancelled=true;clearTimeout(timer);document.removeEventListener('visibilitychange',onVisibility);};
  },[checkOnly,id,registered]);
  async function confirm(){
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);
    let submitting=false;
    try {
      setPhase('checking');setMessage('Consultando el estado de este pago…');
      const fresh=await operationRequest('/marketplace/'+id);
      if(closed.current)return;
      if(terminal(fresh)){present(fresh);return;}
      if(checkOnly||!fresh.authorization||(reviewingRetry&&!mayRetry(fresh))){
        setCheckOnly(true);present(fresh);return;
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
      submitting=true;setCheckOnly(true);setRetryAvailable(false);setPhase('sending');
      setMessage('Autorización recibida. Enviando el pago y comprobando el resultado…');
      const result=await operationRequest('/marketplace/'+id+'/authorize',{signature});
      present(result);
    }catch(e){
      if(closed.current)return;
      if(submitting){setCheckOnly(true);setMessage((e.status?'El servidor respondió: '+e.message+' ':'No pudimos confirmar el resultado del envío. ')+'Consulta este mismo pago antes de repetirlo. Referencia: '+id);}
      else setMessage(e.message||'No se pudo completar la autorización.');
    }finally{inFlight.current=false;if(!closed.current){setBusy(false);setPhase('idle');}}
  }
  return <div className="operation-backdrop"><section className="operation-dialog" role="dialog" aria-modal="true" aria-labelledby="marketplace-sign-title" data-priority="signature">
    <div style={{display:'flex',alignItems:'center',gap:'10px',marginBottom:'12px'}}>
      <span style={{fontSize:'1.5rem'}}>{checkOnly?'⏳':'🔐'}</span>
      <h2 id="marketplace-sign-title" style={{margin:0,fontSize:'1.3rem'}}>{checkOnly?(executed?'Pago enviado · En verificación':'Comprobando el pago'):'Confirmar pago'}</h2>
    </div>
    {recipient&&<p>Destinatario: @{recipient}</p>}
    <ol aria-label="Etapas del pago" style={{fontSize:'0.9rem',lineHeight:1.6,paddingLeft:'22px'}}>
      <li>Revisa el importe y la comisión</li>
      <li aria-current={phase==='signing'?'step':undefined}>Autoriza con tu dispositivo</li>
      <li aria-current={checkOnly?'step':undefined}>Espera la confirmación del pago</li>
    </ol>
    {checkOnly&&<p role="status">Consultamos el estado automáticamente. Cerrar esta ventana no cancela ni reenvía el pago; te avisaremos al confirmarse. No repitas el pago.</p>}
    {a&&<div style={{background:'rgba(255,255,255,0.05)',padding:'12px 14px',borderRadius:'10px',marginBottom:'14px',border:'1px solid rgba(255,255,255,0.08)'}}>
      <p style={{margin:'4px 0'}}><strong>Importe:</strong> {formatUnits(a.amount,6)} BLUE</p>
      <p style={{margin:'4px 0'}}><strong>Comisión:</strong> {formatUnits(BigInt(a.amount)*BigInt(a.feeBps)/10000n,6)} BLUE</p>
      <p><strong>Total:</strong> {formatUnits(BigInt(a.amount)+BigInt(a.amount)*BigInt(a.feeBps)/10000n,6)} BLUE</p>
      {a.blueAmount!==undefined&&<>
        <p><strong>BLUE que utilizarás:</strong> {formatUnits(a.blueAmount,6)} BLUE, incluido parking elegible.</p>
        <p><strong>Compromiso RED nuevo:</strong> {formatUnits(a.redAmount,6)} RED</p>
        {BigInt(a.redAmount)>0n&&<p>Plazo del nuevo compromiso: {Number(a.duration)/86400} días desde la confirmación en la cadena.</p>}
        <p>El BLUE utilizado en esta compra no amortiza también compromisos anteriores. Los vencidos se atienden primero según las reglas del protocolo.</p>
      </>}
      <p style={{margin:'4px 0',fontSize:'0.85rem',color:'#94a3b8'}}><strong>Destino:</strong> <span className="operation-address" style={{color:'#38bdf8'}}>{a.payee}</span></p>
      {quota?.enabled&&<p role="status" style={{margin:'8px 0 0',fontSize:'0.86rem',color:(!quota.globalExhausted&&quota.remaining>0)?'#56efc0':'#fde68a',fontWeight:600}}>
        {(!quota.globalExhausted&&quota.remaining>0)?`Cupo de envíos con costo de red cubierto: ${quota.used} de ${quota.limit} utilizados.`:'Por ahora no podemos cubrir el costo de red.'}
      </p>}
    </div>}
    <p style={{fontSize:'0.85rem',color:'#94a3b8',marginBottom:'14px',lineHeight:'1.4'}}>
      El protocolo aplica tus saldos y las reglas de compromisos RED. Nunca compartas tu frase de recuperación.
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
    {checkOnly&&retryAvailable&&<button disabled={busy} onClick={()=>{
      if(inFlight.current)return;
      setReviewingRetry(true);setCheckOnly(false);setPhase('review');
      setMessage('Revisa el mismo importe y destinatario. Solo se pedirá otra firma si el servidor sigue sin registrar un envío.');
    }}>Revisar pago sin enviar</button>}
    <div style={{display:'flex',gap:'10px',justifyContent:'flex-end',flexWrap:'wrap'}}>
      <button disabled={busy&&!checkOnly&&phase!=='signing'} onClick={()=>close(null)} style={{background:'transparent',border:'1px solid #64748b',color:'#cbd5e1',minHeight:'44px',padding:'10px 18px',borderRadius:'8px',cursor:'pointer'}}>Cerrar</button>
      <button disabled={busy||(!a&&!checkOnly)} onClick={confirm} style={{minHeight:'44px',padding:'10px 18px',borderRadius:'8px',cursor:'pointer'}}>{busy?(phase==='signing'?'Esperando tu dispositivo…':phase==='sending'?'Enviando autorización…':'Consultando pago…'):checkOnly?'Consultar estado del pago':'Confirmar con mi dispositivo'}</button>
    </div>
  </section></div>;
}
export async function authorizeMarketplace(id,{recipient,quote:existingQuote}={}){
  const quote=existingQuote||await operationRequest('/marketplace/'+id);
  if(!quote.authorization)return quote;
  return new Promise(resolve=>{
    const container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container);
    root.render(<Dialog id={id} quote={quote} recipient={recipient} onClose={result=>{root.unmount();container.remove();resolve(result);}}/>);
  });
}
