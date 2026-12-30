import {draftKey,readDraft,isWalletReady,setupIntent} from '../modules/walletSetup.js';
import React,{useEffect,useState,useRef} from 'react';
import {startRegistration} from '@simplewebauthn/browser';
import {accountRequest,createBackup,restoreBackup,backupPositions,verifyBackupWords,proveBackup,signAccountTransaction} from '../modules/recoverableAccount.js';
import './AccountSecurity.css';
import PersonalRecovery from './PersonalRecovery.jsx';

export default function AccountSecurity({onActivated, hideWhenActive = false, setupComplete = null}) {
  const [context,setContext]=useState(null),[message,setMessage]=useState('Consultando la seguridad de tu cuenta…'),[busy,setBusy]=useState(false);
  const [backup,setBackup]=useState(null),[positions,setPositions]=useState([]),[answers,setAnswers]=useState(['','','']),[stage,setStage]=useState('start');
  const [operation,setOperation]=useState(null);
  const [showAnswers,setShowAnswers]=useState(false),[answerErrors,setAnswerErrors]=useState([]);
  const [draft,setDraft]=useState(null),[resumeWords,setResumeWords]=useState(''),[challenge,setChallenge]=useState(null);
  function clearDraft(c){const key=draftKey(c);if(key)try{localStorage.removeItem(key);}catch{}}
  const [sessionExpired,setSessionExpired]=useState(false);
  const [activationState,setActivationState]=useState('unknown');
  // A reviewed quote is consumed once, on an explicit click. Never persist signatures.
  const [activationQuote,setActivationQuote]=useState(null);
  const groupedActivation=Boolean(activationQuote&&activationQuote.id===operation?.operationId);
  const [migrating,setMigrating]=useState(false);
  const [copiedOpId,setCopiedOpId]=useState(false);
  const inFlight=useRef(false),mounted=useRef(true);
  function startAction(){if(inFlight.current)return false;inFlight.current=true;setBusy(true);return true;}
  function endAction(){inFlight.current=false;if(mounted.current)setBusy(false);}

  async function copyOperationCode(code){
    if(!code)return;
    try{
      if(navigator.clipboard?.writeText){
        await navigator.clipboard.writeText(String(code));
      }else{
        const ta=document.createElement('textarea');
        ta.value=String(code);
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      if(mounted.current){
        setCopiedOpId(true);
        setTimeout(()=>{if(mounted.current)setCopiedOpId(false);},2000);
      }
    }catch{/* noop */}
  }

  function reportError(e){if(!mounted.current)return;if(e.status===401)setSessionExpired(true);const msg=e.code==='SIGNER_QUEUE_BLOCKED'?'Otra operación de la red necesita conciliación antes de continuar. Tu cuenta está segura; contacta con soporte y compártenos este código.':e.message?.includes('Origen no autorizado')?'No se pudo autorizar esta página. Abre la dirección oficial de WintonCoin; si el problema continúa, contacta con soporte.':e.message||'Estamos haciendo un ajuste técnico. Por favor, intenta de nuevo en unos minutos.';setMessage(msg);}
  const refresh=async()=>{
    try {
      const c=await accountRequest('/status');if(!mounted.current)return null;
      setContext(c);setSessionExpired(false);
      setMessage(c.account?.state==='active'?'Acceso y respaldo activados.':'Configura tu acceso y guarda un respaldo antes de operar.');
      setOperation(c.activationId?{operationId:c.activationId}:null);
      if(c.activationId||c.account){clearDraft(c);setBackup(null);setResumeWords('');setStage('activation');}
      else {const d=readDraft(c);if(d){setDraft(d);setStage('resume');setMessage('Tu respaldo quedó pendiente. Retoma las mismas palabras que guardaste; todavía no está activado.');}}
      return c;
    }catch(e){reportError(e);return null;}
  };
  useEffect(()=>{
    let cancelled=false;
    mounted.current=true;
    refresh().then(c=>{
      if(cancelled || !setupComplete || !c || !setupIntent(c,true))return;
      if(!c.account && !c.activationId && !readDraft(c))void configureBackup(c);
    });
    return ()=>{cancelled=true;mounted.current=false;};
  },[]);
  function begin(c){
    if(!draftKey(c))throw new Error('Estamos haciendo un ajuste técnico. Por favor, intenta de nuevo en unos minutos.');
    const b=createBackup();const d={address:b.address};
    localStorage.setItem(draftKey(c),JSON.stringify(d));setDraft(d);
    setBackup(b);setPositions(backupPositions());setAnswers(['','','']);setStage('show');
  }
  function resumeBackup(){try{const b=restoreBackup(resumeWords,draft.address);setBackup(b);setResumeWords('');setPositions(backupPositions());setAnswers(['','','']);setStage('check');setMessage('Retomaste el mismo respaldo. Confirma tu copia para continuar.');}catch(e){reportError(e);}}
  async function configureBackup(verifiedContext){
    if(!startAction())return;
    try {
      const current=verifiedContext || await accountRequest('/status');
      setContext(current);
      if(current.activationId){setOperation({operationId:current.activationId});setMessage('Estamos comprobando tu activación.');}
      else if(!current.account){const existing=readDraft(current);if(existing){setDraft(existing);setStage('resume');setMessage('Retoma las palabras que ya guardaste.');return;}const readiness=await accountRequest('/activation-readiness');if(readiness.ready!==true)throw new Error('La activación todavía no está disponible.');if(!mounted.current)return;
        const saved=readDraft(current);
        if(saved){setDraft(saved);setStage('resume');setMessage('Retoma tu respaldo para continuar.');return;}
        begin(current);setMessage(readiness.replacingLegacy?'Tu billetera anterior puede actualizarse. Tendrá una nueva dirección más segura en reemplazo de la anterior; conservarás tu usuario y tu saldo.':'Primero guarda tu respaldo; después registrarás tu dispositivo.');}
      else {setMessage(current.account.state==='active'?'Tu respaldo ya está activado. Conserva las palabras que guardaste al crear la cuenta.':'Tu cuenta necesita completar su activación. Vuelve a comprobar su estado.');}
    } catch(e) {
      reportError(e);
    } finally {endAction();}
  }
  async function register(){
    if(!backup||!verifyBackupWords(backup.phrase,positions,answers)){const words=backup?.phrase.split(/\s+/)||[];const incorrect=positions.filter((n,i)=>answers[i]?.trim().toLowerCase()!==words[n]);setAnswerErrors(incorrect);setMessage('Alguna palabra no coincide. Fíjate en el número de cada casilla (por ejemplo, Palabra 5 es la quinta de tu lista).');return;}
    setAnswerErrors([]);setShowAnswers(false);
    if(!startAction())return;
    setMessage('Palabras confirmadas. Preparando el registro de tu dispositivo…');
    try {
      const current=await accountRequest('/status');
      if(draftKey(current)!==draftKey(context))throw new Error('La sesión cambió. Recarga la página para continuar con tu cuenta.');
      if(current.activationId||current.account){await refresh();return;}
      const next=await accountRequest('/registration/options',{});
      setChallenge(next);setStage('device');setAnswers(['','','']);
      setMessage('Tu copia está comprobada. Pulsa Registrar mi dispositivo y completa la confirmación que muestre tu teléfono.');
    }catch(e){reportError(e);}finally{endAction();}
  }
  async function registerDevice(){
    if(!challenge||!backup||!startAction())return;
    setMessage('Esperando la confirmación de tu teléfono. Puedes usar la opción de seguridad que te ofrezca.');
    try {
      // Called directly from a click, before any network await.
      const response=await startRegistration({...challenge.options,timeout:60000});
      setMessage('Dispositivo confirmado. Registrando tu respaldo…');
      const proof=await proveBackup(backup.phrase,challenge.backupMessage);
      const result=await accountRequest('/registration/verify',{id:challenge.id,response,...proof});
      setOperation(result);clearDraft(context);setBackup(null);setAnswers(['','','']);setStage('activation');setChallenge(null);
      setContext(await accountRequest('/status'));setMessage('Respaldo comprobado. Continúa para activar tu cuenta.');
    }catch(e){
      // A lost response is not proof of a failed registration. Reconcile first.
      try{const current=await accountRequest('/status');if(current.activationId||current.account){await refresh();return;}}catch{}
      setChallenge(null);setStage('check');setPositions(backupPositions());setAnswers(['','','']);
      if(e.name==='NotAllowedError')setMessage('No se completó la confirmación del dispositivo. Tu respaldo sigue siendo el mismo. Confirma tu copia para reintentarlo.');else reportError(e);
    }finally{endAction();}
  }
  async function checkActivation(userInitiated=false){
    if(!operation||sessionExpired)return { skipped: true };
    if(!startAction())return { skippedInFlight: true };
    try {
      const reviewed=userInitiated&&groupedActivation&&Date.now()-activationQuote.at<30000;
      let result=reviewed?activationQuote.result:await accountRequest('/activation/'+operation.operationId);
      if(!mounted.current)return;
      setActivationQuote(null);
      setMigrating(Boolean(result.migration));
      if(result.success){
        const current=await refresh();
        if(current?.account?.state==='active'){
          setActivationState('confirmed');
          if (!setupComplete && current?.configuration?.chainId && current.account.address) {
            try {
              localStorage.setItem('winton_activation_celebrate:'+current.configuration.chainId+':'+current.account.address.toLowerCase(), 'true');
            } catch {}
          }
          onActivated?.();
        }
        return;
      }
      if(['failed','conflict','abandoned'].includes(result.state)){
        setActivationState('stopped');setMessage(result.message||'La activación necesita revisión. Consulta su estado antes de continuar.');return;
      }
      if(result.requiresSignature){
        setActivationState('authorization');
        if(!reviewed&&result.authorization?.transaction?.operation===1){
          setActivationQuote({id:operation.operationId,at:Date.now(),result});
          setMessage('Tu billetera está preparada. Confirma para terminar.');
          return;
        }
        if(!userInitiated){setMessage(result.migration?result.message:'Falta tu confirmación para continuar. Pulsa Confirmar siguiente paso.');return;}
        const authorization=result.authorization?await signAccountTransaction(result.authorization,context,{activation:true}):{};
        if(!mounted.current)return;
        setActivationState('waiting');
        setMessage('Confirmación recibida. Estamos comprobando la activación.');
        result=await accountRequest('/activation/'+operation.operationId,authorization);
        if(!mounted.current)return;
      }
      setActivationState(['failed','conflict','abandoned'].includes(result.state)?'stopped':result.requiresSignature?'authorization':'waiting');
      setMessage(result.message||'Operación en proceso. Comprobaremos su confirmación.');
      return { busy: Boolean(result.busy), deferred: Boolean(result.deferred), retryAfterMs: result.retryAfterMs };
    }catch(e){
      if(e.name==='NotAllowedError'){
        setMessage('No se completó la confirmación. Puedes volver a intentarlo con el mismo respaldo.');
        return;
      }
      reportError(e);
      // A deterministic conflict must not look like an activation still progressing.
      // Keep the same operation for review; never create or sign a replacement here.
      if(e.status===409 && ['SIGNER_QUEUE_BLOCKED','ACTIVATION_AUTO_STEP_CONFLICT'].includes(e.code)){
        setActivationState('stopped');
        return {stopped:true};
      }
      return { error: true };
    }finally{endAction();}
  }
  useEffect(() => {
    if (!operation||sessionExpired||['authorization','stopped','confirmed'].includes(activationState))return;
    // Consultas rápidas al iniciar y tras una firma. Después se respeta el
    // presupuesto compartido de 120 solicitudes/15 min con espera progresiva.
    let cancelled=false;
    let timer=null;
    let delayMs=1500;
    const scheduleNext=(nextDelay)=>{
      if(cancelled)return;
      timer=setTimeout(async()=>{
        if(cancelled)return;
        timer=null;
        let outcome;
        if(document.visibilityState==='visible'){
          outcome=await checkActivation(false);
          if(outcome?.skippedInFlight){
            // Una consulta o firma manual ya está en vuelo; reprogramar sin alterar el backoff.
          }else if(outcome?.busy||outcome?.deferred){
            delayMs=Math.min(30000,Math.max(15000,Number(outcome.retryAfterMs)||0,Math.round(delayMs*1.5)));
          }else if(outcome?.error){
            delayMs=Math.min(30000,Math.max(15000,Math.round(delayMs*1.5)));
          }else{
            delayMs=Math.min(12000,delayMs*2);
          }
        }
        if(!outcome?.stopped)scheduleNext(delayMs);
      },nextDelay);
    };
    const onVisibility=()=>{
      if(document.visibilityState==='visible' && timer!==null){
        clearTimeout(timer);
        scheduleNext(250);
      }
    };
    document.addEventListener('visibilitychange',onVisibility);
    scheduleNext(delayMs);
    return ()=>{
      cancelled=true;
      document.removeEventListener('visibilitychange',onVisibility);
      if(timer)clearTimeout(timer);
    };
  }, [operation?.operationId,sessionExpired,activationState]);

  const isActive=context?.account?.state==='active';
  const accountAddress = context?.account?.address?.toLowerCase();
  const chainId = context?.configuration?.chainId;
  const successKey=isActive&&chainId&&accountAddress
    ? 'winton_activation_success_dismissed:'+chainId+':'+accountAddress:null;
  const celebrateKey=isActive&&chainId&&accountAddress
    ? 'winton_activation_celebrate:'+chainId+':'+accountAddress:null;

  const [dismissedKey,setDismissedKey]=useState(null);
  const [isCelebrateStored,setIsCelebrateStored]=useState(false);

  useEffect(()=>{
    try{
      setDismissedKey(successKey&&localStorage.getItem(successKey)==='true'?successKey:null);
      setIsCelebrateStored(Boolean(celebrateKey&&localStorage.getItem(celebrateKey)==='true'));
    }catch{
      setDismissedKey(null);
      setIsCelebrateStored(false);
    }
  },[successKey,celebrateKey]);

  const dismissedSuccess=successKey&&dismissedKey===successKey;
  // La celebración de activación está pendiente si acaba de confirmarse en vivo o si quedó registrada en localStorage sin ser descartada
  const isCelebrationPending = Boolean(!dismissedSuccess && (activationState === 'confirmed' || isCelebrateStored));
  const currentStep = isActive ? 4 : operation ? 4 : stage === 'device' ? 3 : (stage === 'check' || stage === 'resume' || stage === 'discard') ? 2 : 1;

  // Callback auditado para descartar la tarjeta de activación exitosa y persistir en localStorage
  function handleDismissSuccess() {
    if (successKey) {
      setDismissedKey(successKey);
      try {
        localStorage.setItem(successKey, 'true');
        if (celebrateKey) {
          localStorage.removeItem(celebrateKey);
          setIsCelebrateStored(false);
        }
      } catch (err) {
        console.warn('[AccountSecurity] No se pudo guardar preferencia en localStorage:', err);
      }
    }
  }

  // Subcomponente puro y modular: Tarjeta de Felicitación de Activación Exitosa (Principio DRY)
  function renderSuccessCard() {
    return (
      <div className="activation-success-card" role="status" aria-live="polite">
        <div className="activation-success-content">
          <span className="activation-success-icon" aria-hidden="true">🎉</span>
          <div>
            <strong>¡Felicidades! Tu billetera está activa</strong>
            <p>Tu billetera está activa con respaldo configurado.</p>
          </div>
        </div>
        <button
          type="button"
          className="activation-dismiss-btn"
          onClick={handleDismissSuccess}
        >
          Entendido
        </button>
      </div>
    );
  }

  // Si la cuenta está activa y hideWhenActive está activado (como en la Billetera):
  // Solo mostramos la tarjeta si hay una celebración de activación pendiente de confirmar por el usuario.
  if (setupComplete && isActive) {
    return <>
      {isWalletReady(context) ? setupComplete : <section className="account-security">
        <p role="status">Falta confirmar tu respaldo. No necesitas crear otra billetera.</p>
        <button onClick={refresh}>Comprobar de nuevo</button>
      </section>}
      <PersonalRecovery context={context} onRecovered={refresh} alertsOnly />
    </>;
  }
  if (isActive && hideWhenActive) {
    if (isCelebrationPending) {
      return (
        <section id="account-security" className="account-security account-security-active" aria-labelledby="account-security-title">
          {renderSuccessCard()}
          <PersonalRecovery context={context} onRecovered={refresh} alertsOnly />
        </section>
      );
    }
    return <PersonalRecovery context={context} onRecovered={refresh} alertsOnly />;
  }

  return <section id="account-security" className={`account-security ${isActive ? 'account-security-active' : ''}`} aria-labelledby="account-security-title">
    <h2 id="account-security-title">Seguridad y recuperación</h2>
    <p role="status" aria-live="polite">{message}</p>
    {!isActive && !sessionExpired && (stage !== 'start' || operation) && (
      <div className="security-steps-tracker" aria-label="Progreso de configuración de 4 pasos">
        <div className={`security-step-item ${currentStep === 1 ? 'active' : currentStep > 1 ? 'completed' : ''}`} aria-current={currentStep === 1 ? 'step' : undefined}>
          <span className="security-step-bubble">{currentStep > 1 ? '✓' : '1'}</span>
          <span className="security-step-label">Llave maestra</span>
        </div>
        <div className={`security-step-line ${currentStep > 1 ? 'completed' : ''}`} />
        <div className={`security-step-item ${currentStep === 2 ? 'active' : currentStep > 2 ? 'completed' : ''}`} aria-current={currentStep === 2 ? 'step' : undefined}>
          <span className="security-step-bubble">{currentStep > 2 ? '✓' : '2'}</span>
          <span className="security-step-label">Comprobación</span>
        </div>
        <div className={`security-step-line ${currentStep > 2 ? 'completed' : ''}`} />
        <div className={`security-step-item ${currentStep === 3 ? 'active' : currentStep > 3 ? 'completed' : ''}`} aria-current={currentStep === 3 ? 'step' : undefined}>
          <span className="security-step-bubble">{currentStep > 3 ? '✓' : '3'}</span>
          <span className="security-step-label">Tu dispositivo</span>
        </div>
        <div className={`security-step-line ${currentStep > 3 ? 'completed' : ''}`} />
        <div className={`security-step-item ${currentStep === 4 ? 'active' : ''}`} aria-current={currentStep === 4 ? 'step' : undefined}>
          <span className="security-step-bubble">4</span>
          <span className="security-step-label">Activación</span>
        </div>
      </div>
    )}
    {setupComplete && !sessionExpired && context?.account && !isActive && !operation &&
      <button onClick={refresh}>Comprobar activación</button>}
    {sessionExpired&&<a href={'/login?returnTo='+encodeURIComponent('/wallet.html'+window.location.search)}>Iniciar sesión para continuar</a>}
    {!sessionExpired&&stage==='start'&&!operation&&!isActive&&<button onClick={()=>configureBackup()} disabled={busy}>{busy?'Comprobando disponibilidad…':'Crear billetera'}</button>}
    {stage==='resume'&&!operation&&!isActive&&<form autoComplete="off" data-form-type="other" onSubmit={e=>{e.preventDefault();resumeBackup();}}>
      <div className="security-current-step-badge"><span className="step-badge-pill">Paso 2 de 4</span><strong>Retoma tus 12 palabras guardadas</strong></div>
      <p>Se actualizó la pantalla mientras configurabas tu llave de seguridad. Si ya habías anotado tus 12 palabras, puedes escribirlas aquí para continuar sin perder nada.</p>
      <label>Palabras del respaldo pendiente<textarea value={resumeWords} onChange={e=>setResumeWords(e.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-form-type="other" data-lpignore="true" data-1p-ignore="true"/></label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' }}>
        <button type="submit" disabled={busy} style={{ width: '100%', minHeight: '46px', borderRadius: '12px', border: '1px solid rgba(56, 189, 248, 0.72)', background: 'linear-gradient(135deg, #0284c7 0%, #0ea5e9 100%)', color: '#ffffff', fontWeight: 700, boxShadow: '0 6px 18px rgba(14, 165, 233, 0.28)' }}>Retomar mi respaldo</button>
        <button type="button" disabled={busy} onClick={()=>setStage('discard')} style={{ width: '100%', minHeight: '44px', borderRadius: '12px', border: '1px solid rgba(148, 163, 184, 0.35)', background: 'rgba(15, 23, 42, 0.65)', color: '#cbd5e1', fontWeight: 600 }}>No guardé esas palabras</button>
      </div>
    </form>}
    {stage==='discard'&&!operation&&!isActive&&<div>
      <div className="security-current-step-badge"><span className="step-badge-pill">Nueva Llave</span><strong>Crear un nuevo respaldo</strong></div>
      <p>Si no alcanzaste a guardar las 12 palabras anteriores, no te preocupes. Puedes generar una nueva llave limpia para proteger tu cuenta.</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' }}>
        <button disabled={busy} style={{ width: '100%', minHeight: '46px', borderRadius: '12px', border: '1px solid rgba(56, 189, 248, 0.72)', background: 'linear-gradient(135deg, #0284c7 0%, #0ea5e9 100%)', color: '#ffffff', fontWeight: 700, boxShadow: '0 6px 18px rgba(14, 165, 233, 0.28)' }} onClick={async()=>{if(!startAction())return;try{const c=await accountRequest('/status');setContext(c);if(c.account||c.activationId){await refresh();return;}const r=await accountRequest('/activation-readiness');if(!r.ready)throw new Error('No se pudo comprobar la activación.');begin(c);setMessage('Guarda este nuevo respaldo. El anterior pendiente queda descartado.');}catch(e){reportError(e);}finally{endAction();}}}>Confirmar creación de otro respaldo</button>
        <button type="button" onClick={()=>setStage('resume')} disabled={busy} style={{ width: '100%', minHeight: '44px', borderRadius: '12px', border: '1px solid rgba(148, 163, 184, 0.35)', background: 'rgba(15, 23, 42, 0.65)', color: '#cbd5e1', fontWeight: 600 }}>Volver</button>
      </div>
    </div>}
    {stage==='device'&&backup&&<div>
      <div className="security-current-step-badge"><span className="step-badge-pill">Paso 3 de 4</span><strong>Registra tu dispositivo</strong></div>
      <p>Protege tus operaciones diarias con la huella digital o el reconocimiento facial de tu teléfono (como cuando desbloqueas tu celular). Así podrás entrar y autorizar pagos fácilmente sin recordar contraseñas difíciles.</p>
      <button disabled={busy} onClick={registerDevice}>{busy?'Esperando confirmación…':'Registrar mi dispositivo'}</button>
    </div>}
    {backup&&stage==='show'&&<>
      <div className="security-current-step-badge"><span className="step-badge-pill">Paso 1 de 4</span><strong>Anota tus 12 palabras de respaldo</strong></div>
      <p>Son la única forma de recuperar tu cuenta si cambias o pierdes tu teléfono: WintonCoin no guarda estas 12 palabras. Anótalas en un papel y guárdalas en un lugar seguro.</p>
      <ol className="recovery-words">{backup.phrase.split(' ').map((word,i)=><li key={i}>{word}</li>)}</ol>
      <p className="recovery-note">⚠️ Importante: Nadie de nuestro equipo te pedirá estas palabras jamás. No se comparten por internet.</p>
      <button onClick={()=>setStage('check')}>Ya guardé mi respaldo</button>
    </>}
    {backup&&stage==='check'&&<form autoComplete="off" data-form-type="other" onSubmit={e=>{e.preventDefault();register();}}>
      <div className="security-current-step-badge"><span className="step-badge-pill">Paso 2 de 4</span><strong>Confirma 3 palabras de seguridad</strong></div>
      <p>Para asegurarnos de que las anotaste bien, escribe solo las 3 palabras que te pedimos abajo según su número en tu lista (ejemplo: «Palabra 5» pide la quinta palabra que anotaste).</p>
      {positions.map((position,i)=><label key={position}>Palabra {position+1}<input type={showAnswers?"text":"password"} name={`winton-verify-pos-${position+1}`} aria-invalid={answerErrors.includes(position)} aria-describedby={answerErrors.includes(position)?`backup-error-${position}`:undefined} autoComplete="one-time-code" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-form-type="other" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" value={answers[i]} disabled={busy} onChange={e=>setAnswers(old=>old.map((v,n)=>n===i?e.target.value:v))}/>{answerErrors.includes(position)&&<span id={`backup-error-${position}`} role="alert">Revisa la palabra en la posición {position+1}.</span>}</label>)}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' }}>
        <button type="submit" disabled={busy} style={{ width: '100%', minHeight: '46px', borderRadius: '12px', border: '1px solid rgba(56, 189, 248, 0.72)', background: 'linear-gradient(135deg, #0284c7 0%, #0ea5e9 100%)', color: '#ffffff', fontWeight: 700, boxShadow: '0 6px 18px rgba(14, 165, 233, 0.28)' }}>{busy?'Preparando registro…':'Confirmar palabras y continuar'}</button>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
          <button type="button" disabled={busy} aria-pressed={showAnswers} onClick={()=>setShowAnswers(v=>!v)} style={{ minHeight: '44px', borderRadius: '12px', border: '1px solid rgba(56, 189, 248, 0.38)', background: 'rgba(14, 116, 194, 0.14)', color: '#bae6fd', fontWeight: 600, fontSize: '0.88rem' }}>{showAnswers?'Ocultar lo escrito':'Mostrar lo escrito'}</button>
          <button type="button" disabled={busy} onClick={()=>setStage('show')} style={{ minHeight: '44px', borderRadius: '12px', border: '1px solid rgba(148, 163, 184, 0.35)', background: 'rgba(15, 23, 42, 0.65)', color: '#cbd5e1', fontWeight: 600, fontSize: '0.88rem' }}>Revisar palabras</button>
        </div>
      </div>
    </form>}
    {operation&&!isActive&&(
      <div className="activation-pending-banner">
        <div className="security-current-step-badge"><span className="step-badge-pill">Paso 4 de 4</span><strong>{activationState==='stopped'?'Activación detenida':activationState==='authorization'?(migrating?'Autoriza la actualización de tu billetera':'Autoriza la activación de tu billetera'):(migrating?'Actualizando tu billetera':'Activando tu billetera')}</strong></div>
        <p className="activation-pending-title">{activationState==='authorization'?'Falta tu confirmación':activationState==='stopped'?'Necesitamos ayudarte a terminar este paso':'Activando tu billetera'}</p>

        {/* Barra animada de progreso: visible únicamente mientras la red está trabajando */}
        {activationState==='waiting'&&<div className="blockchain-progress-track" aria-hidden="true">
          <div className="blockchain-progress-bar"></div>
        </div>}

        <p className="activation-pending-desc">
          {activationState==='authorization'?(groupedActivation?'Con una sola confirmación de tu dispositivo habilitas la recuperación de tu billetera y registras tu respaldo. No se moverán fondos.':'Confirma este paso con la opción de seguridad de tu dispositivo.'):activationState==='stopped'?'Tu cuenta está segura. Solo necesitamos revisar un detalle técnico por ti. No inicies otra billetera ni repitas una firma. Contacta con soporte y compártenos este código.':'Configurando tu billetera. Espera unos momentos…'}
        </p>

        {activationState==='stopped'&&(
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'flex-start' }}>
            <p className="activation-pending-desc" style={{ margin: 0 }}>Referencia de operación: <code>{operation.operationId}</code></p>
            <button
              type="button"
              onClick={() => copyOperationCode(operation.operationId)}
              style={{ minHeight: '44px', padding: '8px 14px', borderRadius: '10px', border: '1px solid rgba(56, 189, 248, 0.45)', background: 'rgba(14, 116, 194, 0.2)', color: '#e0f2fe', fontWeight: 600, cursor: 'pointer', touchAction: 'manipulation' }}
            >
              {copiedOpId ? '✓ Código copiado' : 'Copiar código'}
            </button>
          </div>
        )}

        {activationState!=='stopped'&&<button className={activationState==='authorization'?'btn-action-highlight':''} disabled={busy||sessionExpired} onClick={()=>checkActivation(true)}>
          {busy?'Comprobando…':activationState==='authorization'?(migrating?'Actualizar billetera y conservar saldo':groupedActivation?'Activar mi billetera':'Confirmar siguiente paso'):'Consultar o continuar activación'}
        </button>}
      </div>
    )}
    {/* Tarjeta de Felicitación de Activación Exitosa: visible hasta que el usuario la descarte explícitamente */}
    {isActive && !dismissedSuccess && renderSuccessCard()}
    {isActive&&(
      <div className="security-active-clean-wrapper">
        <PersonalRecovery context={context} onRecovered={refresh}/>
      </div>
    )}
    {!isActive&&<p className="recovery-note">La recuperación asistida aún no está disponible y no genera ningún cobro.</p>}
  </section>;
}
