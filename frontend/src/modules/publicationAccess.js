import {readDraft,isWalletReady,setupIntent} from './walletSetup.js';
import {operationRequest} from './pinOperations.js';
import {getApiUrl} from './config.js';
let cached=null,pending=null,identity=null,entryUsers=0,entryCleanup=null;
let prelaunchCached=null,prelaunchPending=null;
async function prelaunchStatus(){
 if(prelaunchCached&&Date.now()-prelaunchCached.at<15000)return prelaunchCached.value;
 if(prelaunchPending)return prelaunchPending;
 const request=fetch(`${getApiUrl()}/api/platform-settings`,{credentials:'include',cache:'no-store'})
  .then(async response=>{
   if(!response.ok)throw new Error('No se pudo comprobar el estado de Prelanzamiento.');
   const settings=await response.json();
   if(typeof settings?.pre_launch_mode_enabled!=='boolean')throw new Error('Estado de Prelanzamiento inválido.');
   const value={known:true,active:settings.pre_launch_mode_enabled};
   prelaunchCached={at:Date.now(),value};
   return value;
  })
  .catch(()=>({known:false,active:true}))
  .finally(()=>{if(prelaunchPending===request)prelaunchPending=null;});
 prelaunchPending=request;return request;
}
export async function publicationAccess(){
 const key=localStorage.getItem('token')+'|'+localStorage.getItem('username');
 if(identity!==key){identity=key;cached=null;pending=null;}
 if(cached&&Date.now()-cached.at<15000)return cached.value;
 if(pending)return pending;
 const request=operationRequest('/publication-access').then(value=>{
  if(identity!==key||key!==localStorage.getItem('token')+'|'+localStorage.getItem('username'))throw new Error('La sesión cambió. Vuelve a comprobar tu identidad.');
  cached={at:Date.now(),value};
  return value;
 }).finally(()=>{if(pending===request)pending=null;});
 pending=request;return request;
}
function notice(parent, options = {}) {
  const panel = document.createElement('section');
  panel.setAttribute('role', 'status');
  panel.style.cssText = [
    'width:100%',
    'max-width:440px',
    'padding:22px',
    'border:1px solid rgba(148,163,184,0.28)',
    'border-radius:18px',
    'background:linear-gradient(160deg,rgba(20,33,61,0.96),rgba(13,20,38,0.98))',
    'box-shadow:0 20px 50px rgba(0,0,0,0.55)',
    'backdrop-filter:blur(14px)',
    'color:#f1f5f9',
    'margin:auto',
    'max-height:calc(100dvh - 32px)',
    'overflow-y:auto',
    'box-sizing:border-box',
    'font-family:inherit'
  ].join(';');

  // Header
  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px';
  const titleWrap = document.createElement('div');
  titleWrap.style.cssText = 'display:flex;align-items:center;gap:10px';
  const icon = document.createElement('span');
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '🛡️';
  icon.style.cssText = 'font-size:1.35rem;line-height:1';
  const title = document.createElement('h3');
  title.textContent = 'Antes de continuar';
  title.style.cssText = 'margin:0;font-size:1.1rem;font-weight:700;color:#ffffff';
  titleWrap.append(icon, title);
  header.append(titleWrap);

  let closeIconBtn = null;
  if (options.onClose) {
    closeIconBtn = document.createElement('button');
    closeIconBtn.type = 'button';
    closeIconBtn.setAttribute('aria-label', 'Cerrar');
    closeIconBtn.textContent = '×';
    closeIconBtn.style.cssText = [
      'background:rgba(255,255,255,0.06)',
      'border:1px solid rgba(148,163,184,0.22)',
      'color:#cbd5e1',
      'width:44px',
      'height:44px',
      'border-radius:10px',
      'font-size:1.25rem',
      'line-height:1',
      'cursor:pointer',
      'touch-action:manipulation',
      'display:flex',
      'align-items:center',
      'justify-content:center'
    ].join(';');
    closeIconBtn.onclick = options.onClose;
    header.append(closeIconBtn);
  }
  panel.append(header);

  const text = document.createElement('p');
  text.style.cssText = 'margin:0 0 14px;font-size:0.92rem;line-height:1.45;color:#cbd5e1';
  panel.append(text);

  // 2-step checklist (Wallet -> KYC)
  const steps = document.createElement('div');
  steps.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-bottom:18px';
  steps.hidden = true;

  const makeStep = (num, label, desc) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:12px;border-radius:12px;border:1px solid rgba(148,163,184,0.2);background:rgba(255,255,255,0.04)';
    const left = document.createElement('div');
    left.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0';
    const heading = document.createElement('span');
    heading.textContent = `${num}. ${label}`;
    heading.style.cssText = 'font-size:0.9rem;font-weight:600;color:#f8fafc';
    const sub = document.createElement('span');
    sub.textContent = desc;
    sub.style.cssText = 'font-size:0.8rem;color:#94a3b8;line-height:1.35';
    left.append(heading, sub);
    const badge = document.createElement('span');
    badge.style.cssText = 'font-size:0.74rem;font-weight:600;padding:4px 8px;border-radius:999px;white-space:nowrap;flex-shrink:0';
    row.append(left, badge);
    return { row, badge };
  };

  const stepWallet = makeStep(1, 'Crea tu billetera', 'Necesaria para operar y proteger tus fondos.');
  const stepKyc = makeStep(2, 'Verifica tu identidad', 'Después de crear tu billetera, completa tu verificación.');
  steps.append(stepWallet.row, stepKyc.row);
  panel.append(steps);

  // Primary contextual CTA
  const wallet = document.createElement('a');
  wallet.href = '/wallet.html';
  wallet.textContent = 'Crear mi billetera';
  wallet.style.cssText = [
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'width:100%',
    'min-height:46px',
    'border-radius:12px',
    'background:linear-gradient(135deg,#2563eb,#4f46e5)',
    'color:#ffffff',
    'font-size:0.95rem',
    'font-weight:600',
    'text-decoration:none',
    'box-sizing:border-box',
    'margin-bottom:10px'
  ].join(';');
  panel.append(wallet);

  // Secondary actions row
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:10px;align-items:center;justify-content:stretch';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Volver a comprobar';
  retry.style.cssText = [
    'flex:1',
    'min-height:44px',
    'border-radius:10px',
    'border:1px solid rgba(148,163,184,0.32)',
    'background:rgba(255,255,255,0.06)',
    'color:#e2e8f0',
    'font-size:0.86rem',
    'font-weight:500',
    'cursor:pointer',
    'touch-action:manipulation'
  ].join(';');
  actions.append(retry);

  let closeBtn = null;
  if (options.onClose) {
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Cerrar';
    closeBtn.style.cssText = [
      'flex:1',
      'min-height:44px',
      'border-radius:10px',
      'border:1px solid rgba(148,163,184,0.2)',
      'background:transparent',
      'color:#cbd5e1',
      'font-size:0.86rem',
      'font-weight:500',
      'cursor:pointer',
      'touch-action:manipulation'
    ].join(';');
    closeBtn.onclick = options.onClose;
    actions.append(closeBtn);
  }
  panel.append(actions);
  parent.append(panel);
  return { panel, text, steps, stepWallet, stepKyc, wallet, retry, closeBtn, closeIconBtn };
}

function setBadge(el, ok, okText, pendingText) {
  el.textContent = ok ? okText : pendingText;
  el.style.background = ok ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)';
  el.style.color = ok ? '#34d399' : '#fbbf24';
  el.style.border = ok ? '1px solid rgba(16,185,129,0.35)' : '1px solid rgba(245,158,11,0.35)';
}

async function setupLink(link, text, target, retry, description) {
  link.hidden=true;
  link.style.display='none';
  text.textContent='Comprobando tu billetera…';
  retry.disabled=true;
  try {
    const {accountRequest}=await import('./recoverableAccount.js');
    const c=await accountRequest('/status');
    if(!link.isConnected)return;
    if(!c?.userId || !c.configuration?.chainId)throw Error();
    const active=isWalletReady(c);
    const resume=Boolean(c.activationId || c.account || readDraft(c));
    text.textContent=active?'Tu billetera está activa. Revisa el estado de tu identidad.':
      resume?'Puedes continuar donde te quedaste. Conserva el respaldo que ya guardaste.':description;
    link.href=active?'/wallet.html':target;
    link.textContent=active?'Ver mi billetera':resume?'Continuar activación':'Crear mi billetera';
    link.onclick=()=>{if(!resume)setupIntent(c);};
    link.hidden=false;
    link.style.display='flex';
    return true;
  } catch {
    text.textContent='No pudimos comprobar tu billetera. Revisa tu conexión y vuelve a intentarlo.';
    return false;
  } finally { retry.disabled=false; }
}

async function checkView(view) {
  view.text.textContent = 'Comprobando tu billetera y verificación de identidad…';
  view.retry.disabled = true;
  view.wallet.hidden = true;
  view.steps.hidden = true;
  try {
    const result = await publicationAccess();
    const approved = result.approved === true;
    const hasWallet = result.hasWallet === true;
    document.querySelectorAll('[data-publication-kyc]').forEach(badge => {
      badge.textContent = approved ? '' : ' 🔒';
      if (badge.parentElement) {
        badge.parentElement.title = approved
          ? ''
          : hasWallet
            ? 'Verifica tu identidad para publicar u operar'
            : 'Crea tu billetera y verifica tu identidad para publicar u operar';
      }
    });
    if (approved) return true;

    view.steps.hidden = false;
    setBadge(view.stepWallet.badge, hasWallet, '✓ Lista', 'Pendiente');
    setBadge(view.stepKyc.badge, false, '✓ Aprobada', 'Pendiente');
    if (!hasWallet) {
      await setupLink(view.wallet,view.text,'/wallet.html?mode=setup',view.retry,
        'Para publicar, primero crea tu billetera. Después podrás verificar tu identidad.');
      return false;
    } else {
      view.text.textContent = 'Tu billetera ya está lista. Solo te falta completar tu verificación de identidad para publicar o realizar operaciones.';
      view.wallet.href='/wallet.html';
      view.wallet.onclick=null;
      view.wallet.style.display='flex';
      view.wallet.textContent = 'Verificar mi identidad';
    }
    view.wallet.hidden = false;
  } catch {
    view.text.textContent = 'No pudimos comprobar tu cuenta ahora. Intenta de nuevo en un momento.';
  } finally {
    view.retry.disabled = false;
  }
  return false;
}
export function protectPublicationForm(form){
 const previousDisplay=form.style.display;form.hidden=true;form.inert=true;form.style.display='none';
 const host=document.createElement('div');form.before(host);const view=notice(host);
 return new Promise(resolve=>{
  const check=async()=>{if(await checkView(view)){host.remove();form.hidden=false;form.inert=false;form.style.display=previousDisplay;resolve();}};
  view.retry.onclick=()=>{cached=null;check();};check();
 });
}
export function installPublicationEntryGuards(){
 entryUsers++;
 if(entryCleanup)return ()=>{if(--entryUsers===0){entryCleanup();entryCleanup=null;}};
 const selector='#openPublicationModalBtn,#openQuickSaleModalBtn,a[href*="publish.html"]';
 let dialog=null;
 const permitted=new WeakSet();
 const listener=async event=>{
  const button=event.target.closest?.(selector);if(!button)return;
  if(permitted.has(button)){permitted.delete(button);return;}
  event.preventDefault();event.stopImmediatePropagation();
  const prelaunch=await prelaunchStatus();
  const prelaunchModal=document.getElementById('createPostPrelaunchModal');
  if(prelaunch.active){
   if(!prelaunchModal)return;
   prelaunchModal.dataset.settingsVerified=String(prelaunch.known);
   prelaunchModal.style.display='flex';
   return;
  }
  if(dialog)return;
  dialog=document.createElement('div');dialog.className='modal';dialog.style.cssText='display:flex;position:fixed;inset:0;z-index:10000;background:rgba(2,6,23,0.78);backdrop-filter:blur(6px);align-items:flex-start;justify-content:center;overflow-y:auto;padding:16px;box-sizing:border-box';
  dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-label','Requisitos para continuar');
  const current=dialog;
  const onKeyDown=e=>{if(e.key==='Escape')dismiss();};
  const dismiss=()=>{document.removeEventListener('keydown',onKeyDown);current.remove();if(dialog===current)dialog=null;button.focus();};
  const view=notice(dialog,{onClose:dismiss});
  dialog.addEventListener('click',e=>{if(e.target===current)dismiss();});
  document.addEventListener('keydown',onKeyDown);
  document.body.append(dialog);(view.closeIconBtn||view.closeBtn||view.retry).focus();
  const check=async()=>{if(await checkView(view)&&dialog===current){dismiss();permitted.add(button);button.click();}};
  view.retry.onclick=()=>{cached=null;check();};check();
 };
 document.addEventListener('click',listener,true);
 // One short read shared by all entry buttons; final creation is always rechecked server-side.
 const decorate=state=>document.querySelectorAll(selector).forEach(button=>{
  let badge=button.querySelector('[data-publication-kyc]');
  if(!badge){badge=document.createElement('span');badge.dataset.publicationKyc='true';button.append(badge);}
  badge.textContent=state==='approved'?'':state==='denied'?' 🔒':' …';
  button.title=state==='denied'?'Verifica tu identidad para publicar':state==='approved'?'':'Comprobar identidad antes de publicar';
 });
 decorate('loading');
 publicationAccess().then(result=>decorate(result.approved===true?'approved':'denied')).catch(()=>decorate('unknown'));
 entryCleanup=()=>{document.removeEventListener('click',listener,true);dialog?.remove();};
 return ()=>{if(--entryUsers===0){entryCleanup();entryCleanup=null;}};
}

/**
 * Modal claro y amigable antes de llevar al usuario a crear o activar su billetera (CODEX-322).
 * Nunca reproduce automáticamente una compra, aceptación, pago o firma al regresar.
 */
export function showWalletRequiredModal({ reason = 'task', pubId = null } = {}) {
  const existing = document.getElementById('winton-wallet-required-modal');
  if (existing?.open) return;

  const copy = {
    buy: {
      title: 'Para comprar necesitas tu billetera',
      message: 'Te sirve para confirmar el pago desde tu teléfono. Podrás volver a esta publicación antes de pagar.'
    },
    publish: {
      title: 'Para publicar necesitas tu billetera',
      message: 'Te sirve para proteger tus operaciones y confirmar pagos desde tu teléfono.'
    },
    task: {
      title: 'Necesitas tu billetera',
      message: 'Necesitas tu billetera para recibir los BLUE de esta tarea.'
    }
  }[reason] || {
    title: 'Necesitas tu billetera',
    message: 'Te sirve para proteger tus operaciones y confirmar pagos desde tu teléfono.'
  };

  const validPubId = typeof pubId === 'string' && /^[0-9]+$/.test(pubId) ? pubId : null;
  const targetUrl = validPubId
    ? `/wallet.html?mode=setup&pub=${encodeURIComponent(validPubId)}`
    : '/wallet.html?mode=setup';

  const origin=document.activeElement;
  const dialog = document.createElement('dialog');
  dialog.id = 'winton-wallet-required-modal';
  dialog.style.cssText='position:fixed;inset:0;margin:auto;width:min(440px,calc(100% - 32px));max-height:calc(100dvh - 32px);padding:0;border:0;border-radius:18px;background:transparent;color:white;overflow:auto';
  dialog.setAttribute('aria-label',copy.title);
  const dismiss=()=>dialog.close();
  dialog.addEventListener('close',()=>{
    dialog.remove();
    if(origin?.isConnected)origin.focus({preventScroll:true});
  },{once:true});
  dialog.addEventListener('click',e=>{if(e.target===dialog)dismiss();});
  dialog.addEventListener('keydown',e=>{
    if(e.key!=='Tab')return;
    const items=[...dialog.querySelectorAll('a[href],button')].filter(el=>!el.hidden&&!el.disabled);
    const index=items.indexOf(document.activeElement);
    e.preventDefault();
    items[(index+(e.shiftKey?-1:1)+items.length)%items.length]?.focus();
  });

  const panel = document.createElement('section');
  panel.style.cssText = 'width:100%;max-width:440px;padding:22px;border:1px solid rgba(148,163,184,0.28);border-radius:18px;background:linear-gradient(160deg,rgba(20,33,61,0.96),rgba(13,20,38,0.98));box-shadow:0 20px 50px rgba(0,0,0,0.55);color:#f1f5f9;margin:auto;max-height:calc(100dvh - 32px);overflow-y:auto;box-sizing:border-box;font-family:inherit';

  const title = document.createElement('h3');
  title.textContent = copy.title;
  title.style.cssText = 'margin:0 0 10px;font-size:1.1rem;font-weight:700;color:#ffffff';

  const text = document.createElement('p');
  text.textContent = copy.message;
  text.style.cssText = 'margin:0 0 18px;font-size:0.94rem;line-height:1.5;color:#cbd5e1';

  const cta = document.createElement('a');
  cta.href = targetUrl;
  cta.textContent = 'Crear mi billetera';
  cta.style.cssText = 'display:flex;align-items:center;justify-content:center;width:100%;min-height:46px;border-radius:12px;background:linear-gradient(135deg,#2563eb,#4f46e5);color:#ffffff;font-size:0.95rem;font-weight:600;text-decoration:none;box-sizing:border-box;margin-bottom:10px';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Ahora no';
  cancel.style.cssText = 'display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;border-radius:10px;border:1px solid rgba(148,163,184,0.25);background:transparent;color:#cbd5e1;font-size:0.88rem;font-weight:500;cursor:pointer;touch-action:manipulation';
  cancel.onclick = dismiss;

  const retry=document.createElement('button');
  retry.type='button';
  retry.style.cssText=cta.style.cssText;
  retry.textContent='Volver a intentar';
  async function check(){
    retry.hidden=true;
    retry.style.display='none';
    if(!await setupLink(cta,text,targetUrl,retry,copy.message)){
      retry.hidden=false;
      retry.style.display='flex';
    }
  }
  retry.onclick=check;
  panel.append(title,text,cta,retry,cancel);
  dialog.append(panel);
  document.body.append(dialog);
  void check();
  dialog.showModal();
  cancel.focus();
}
