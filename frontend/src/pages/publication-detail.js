/**
 * Publication Detail Page Module
 * Handles viewing and interacting with a single publication
 */

import {publicationKycWarning} from '../modules/publicationKyc.js';
import {web3OnChainService} from '../modules/web3OnChainService.js';
import {operationRequest} from '../modules/pinOperations.js';
import {nextPollDelay, isTrackedPayment, includedNotice} from '../modules/paymentProgress.js';
import {authorizeMarketplace} from '../components/MarketplaceAuthorization.jsx';
import IncomingPayments from '../components/IncomingPayments.jsx';
import PendingRatingModal from '../components/PendingRatingModal.jsx';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {mountSaleReviews} from '../components/SaleReview.jsx';
import { getApiUrl, showCustomAlert, showCustomConfirm, linkify, escapeHtml, escapeAttr, fetchAndStoreAppSettings, appSettings, silentRefreshIfNeeded, handleSessionExpired } from '../modules/index.js';

document.addEventListener('DOMContentLoaded', () => {
    // --- Configuration and State ---
    const API_URL = getApiUrl();

    const storedUsername = localStorage.getItem('username');
    const storedToken = localStorage.getItem('token');
    const urlParams = new URLSearchParams(window.location.search);
    const publicationId = urlParams.get('id');
    let unmountSaleReviews;

    const recoveryKey='winton-publication-payment:'+storedUsername+':'+publicationId;
    const isPaymentId=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    function matchesPayment(result,id,expectedRecipient){
        const ctx=result?.paymentContext;
        if(result?.operationId!==id || !ctx || String(ctx.publicationId)!==String(publicationId)
            || typeof ctx.recipient!=='string' || !ctx.recipient.trim() || (expectedRecipient && ctx.recipient!==expectedRecipient)
            || typeof ctx.address!=='string' || !/^0x[0-9a-f]{40}$/i.test(ctx.address))return false;
        if(result.authorization && (result.state!=='prepared' || result.settled===true ||
            result.authorization.message?.payee?.toLowerCase()!==ctx.address.toLowerCase()))return false;
        return result.settled!==true || (result.state==='confirmed' && result.receipt?.reference===id && result.receipt.recipient===ctx.recipient);
    }
    function stopForReview(manual){
        clearTimeout(recoveryTimer);
        recoveryNotice='No pudimos verificar los datos de este pago. Consulta tu historial antes de continuar.';
        if(manual)showCustomAlert(recoveryNotice);
        return false;
    }
    const donationKey=recoveryKey+':donation';
    let recoveringPayment=false;
    let preparingPayment=false;
    let cancellingPurchase=false;
    let recoveryNotice='';
    let recoveryTimer=null;
    let recoveryAttempt=0, trackedPaymentId=null;
    const recipientKey=recoveryKey+':recipient';
    function nextRecoveryDelay(retryAfterMs){
        const id=sessionStorage.getItem(recoveryKey);
        return nextPollDelay(recoveryAttempt,retryAfterMs,Boolean(id&&trackedPaymentId===id));
    }
    function scheduleRecovery(retryAfterMs=null){
        clearTimeout(recoveryTimer);
        recoveryTimer=setTimeout(()=>{
            if(typeof document!=='undefined'&&document.hidden){scheduleRecovery();return;}
            recoverPayment(false);
        },nextRecoveryDelay(retryAfterMs));
    }
    if(typeof document!=='undefined'){
        document.addEventListener('visibilitychange',()=>{
            if(!document.hidden&&sessionStorage.getItem(recoveryKey)&&!recoveringPayment){
                clearTimeout(recoveryTimer);
                recoverPayment(false);
            }
        });
    }
    function showPaymentReceiptModal(result,fallbackRecipient,opId){
        if(typeof document==='undefined'||!document.body){
            showCustomAlert(result?.message||'Pago confirmado y registrado con éxito.');
            return;
        }
        const receipt=result?.receipt||{};
        const refId=String(receipt.reference||opId||'');
        const shownKey=refId?'winton-receipt-shown:'+refId:null;
        if(shownKey&&sessionStorage.getItem(shownKey)==='1')return;
        if(shownKey)sessionStorage.setItem(shownKey,'1');
        // Remover cualquier comprobante previo para evitar apilamiento duplicado.
        document.querySelectorAll('[data-modal="payment-receipt"]').forEach(el=>el.remove());

        const backdrop=document.createElement('div');
        backdrop.className='operation-backdrop';
        backdrop.setAttribute('data-modal','payment-receipt');

        const dialog=document.createElement('section');
        dialog.className='operation-dialog';
        dialog.setAttribute('role','dialog');
        dialog.setAttribute('aria-modal','true');
        dialog.setAttribute('aria-labelledby','payment-receipt-modal-title');

        const header=document.createElement('div');
        header.style.cssText='display:flex;align-items:center;gap:12px;margin-bottom:14px;';
        const icon=document.createElement('span');
        icon.setAttribute('aria-hidden','true');
        icon.style.cssText='font-size:1.75rem;line-height:1;';
        icon.textContent='✅';
        const title=document.createElement('h2');
        title.id='payment-receipt-modal-title';
        title.style.cssText='margin:0;font-size:1.25rem;line-height:1.3;';
        title.textContent='¡Pago confirmado!';
        header.appendChild(icon);
        header.appendChild(title);
        dialog.appendChild(header);

        const card=document.createElement('div');
        card.style.cssText='background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.35);border-radius:12px;padding:14px 16px;margin-bottom:14px;';

        const addRow=(label,value,highlight=false)=>{
            if(value===null||value===undefined||value==='')return;
            const p=document.createElement('p');
            p.style.cssText='margin:4px 0;font-size:0.93rem;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;';
            const s=document.createElement('strong');
            s.textContent=label;
            const v=document.createElement('span');
            if(highlight)v.style.cssText='color:#56efc0;font-weight:700;';
            v.textContent=String(value);
            p.appendChild(s);
            p.appendChild(v);
            card.appendChild(p);
        };

        const recipient=receipt.recipient||fallbackRecipient||null;
        const concept=receipt.concept||window.currentPublication?.title||null;
        const amount=receipt.amount||(window.currentPublication?.blue_cost!=null?String(window.currentPublication.blue_cost):null);
        addRow('Concepto:',concept);
        if(recipient)addRow('Destinatario:','@'+recipient);
        if(amount)addRow('Importe enviado:',amount+' BLUE',true);
        if(receipt.fee&&Number(receipt.fee)>0)addRow('Comisión de plataforma:',receipt.fee+' BLUE');
        if(receipt.total)addRow('Total de la operación:',receipt.total+' BLUE');
        if(receipt.blueUsed&&Number(receipt.blueUsed)>0)addRow('BLUE utilizado:',receipt.blueUsed+' BLUE');
        if(receipt.redAssumed&&Number(receipt.redAssumed)>0){
            addRow('Compromiso RED nuevo:',receipt.redAssumed+' RED');
            if(Number.isFinite(Number(receipt.durationDays))&&Number(receipt.durationDays)>0){
                addRow('Plazo del compromiso:',receipt.durationDays+' días desde confirmación');
            }
        }
        if(receipt.amortizedBlue&&Number(receipt.amortizedBlue)>0){
            addRow('Amortización aplicada:',receipt.amortizedBlue+' BLUE');
        }
        if(refId)addRow('Referencia:',refId.slice(0,8));
        dialog.appendChild(card);

        const actions=document.createElement('div');
        actions.className='operation-actions';

        // Guardar el elemento que tenía foco antes de abrir el modal para restaurarlo al cerrar (a11y P2).
        const previousFocus=document.activeElement;
        const restoreFocus=()=>{
            if(previousFocus&&previousFocus.isConnected&&typeof previousFocus.focus==='function'){
                try{previousFocus.focus();}catch{/* noop */}
            }
        };

        const pubCategory=window.currentPublication?.category;
        const isRatable=(pubCategory==='request'||pubCategory==='sell'||Boolean(window.currentPublication?.is_sell_post))&&Boolean(recipient);

        if(isRatable){
            // Calificación necesaria antes de cerrar: mensaje breve y amable (sin "obligatorio").
            const rateNote=document.createElement('p');
            rateNote.style.cssText='margin:0 0 12px;font-size:0.86rem;color:#fde68a;line-height:1.4;';
            rateNote.textContent='⭐ Cuéntanos cómo te fue para continuar.';
            dialog.appendChild(rateNote);

            const rateBtn=document.createElement('button');
            rateBtn.type='button';
            rateBtn.style.cssText='min-height:44px;font-weight:700;';
            rateBtn.textContent='⭐ Calificar a @'+recipient;
            rateBtn.addEventListener('click',()=>{
                backdrop.remove();
                if(typeof createRoot==='function'&&typeof React!=='undefined'&&typeof PendingRatingModal==='function'){
                    const ratingHost=document.createElement('div');
                    ratingHost.setAttribute('data-unified-rating-host','true');
                    document.body.appendChild(ratingHost);
                    const ratingRoot=createRoot(ratingHost);
                    const closeUnified=()=>{
                        try{ratingRoot.unmount();}catch{/* noop */}
                        ratingHost.remove();
                        restoreFocus();
                    };
                    ratingRoot.render(React.createElement(PendingRatingModal,{
                        standalone:true,
                        initialStep:'rate',
                        initialItem:{
                            id:refId||`${publicationId}:${recipient}`,
                            publicationId,
                            role:'payer',
                            counterpartyUsername:recipient,
                            concept:window.currentPublication?.title||null,
                            amount:receipt.amount||null,
                            fee:receipt.fee||null,
                            total:receipt.total||null,
                            blueUsed:receipt.blueUsed||null,
                            redAssumed:receipt.redAssumed||null,
                            durationDays:receipt.durationDays||null,
                            amortizedBlue:receipt.amortizedBlue||null,
                            reference:refId||null
                        },
                        onRated:closeUnified
                    }));
                    return;
                }
                if(typeof openRatingModal==='function'){
                    openRatingModal(publicationId,storedUsername,recipient,true,previousFocus);
                }
            });
            actions.appendChild(rateBtn);
            dialog.appendChild(actions);
            backdrop.appendChild(dialog);
            document.body.appendChild(backdrop);
            rateBtn.focus();
            return;
        }

        const doneBtn=document.createElement('button');
        doneBtn.type='button';
        doneBtn.style.cssText='min-height:44px;font-weight:700;';
        doneBtn.textContent='Listo';
        doneBtn.addEventListener('click',()=>{backdrop.remove();restoreFocus();});
        actions.appendChild(doneBtn);

        dialog.appendChild(actions);
        backdrop.appendChild(dialog);
        document.body.appendChild(backdrop);
        doneBtn.focus();
    }
    function clearRecovery(){
        clearTimeout(recoveryTimer);
        recoveryAttempt=0;
        const id=sessionStorage.getItem(recoveryKey);
        if(id)sessionStorage.removeItem('winton-marketplace-submitted:'+id);
        recoveryNotice='';
        sessionStorage.removeItem(recoveryKey);
        sessionStorage.removeItem(recipientKey);
        sessionStorage.removeItem(recoveryKey+':concept');
        sessionStorage.removeItem(donationKey);
    }
    function updatePendingPaymentUI(){
        if(typeof document==='undefined')return;
        const id=sessionStorage.getItem(recoveryKey);
        const activeRecipient=(sessionStorage.getItem(recipientKey)||'').trim().toLowerCase();
        document.querySelectorAll('button[data-action="confirm-payment"], button[data-sale-payment]').forEach(button=>{
            const buttonUser=(button.dataset.user||button.dataset.username||'').trim().toLowerCase();
            const isOtherParticipant=Boolean(id&&activeRecipient&&buttonUser&&buttonUser!==activeRecipient);
            button.disabled=recoveringPayment||preparingPayment||cancellingPurchase||isOtherParticipant;
            button.setAttribute('aria-busy',String(Boolean((recoveringPayment||preparingPayment||cancellingPurchase)&&!isOtherParticipant)));
            button.textContent=isOtherParticipant
                ?'Espera el otro pago'
                :recoveringPayment?'Consultando pago…'
                :preparingPayment?'Preparando pago…'
                :id?'Consultar pago pendiente'
                :button.hasAttribute('data-sale-payment')?'Realizar pago'
                :'Confirmar Pago';
            button.title=isOtherParticipant
                ?'Hay un pago en curso para otro participante. Espera a que finalice antes de continuar.'
                :id?'Hay un pago anterior pendiente. Consulta su estado antes de iniciar otro.':'';
            button.classList.toggle('confirming-state',Boolean(id&&!isOtherParticipant));
        });
        document.querySelectorAll('[data-sale-payment-status]').forEach(note=>{
            note.textContent=cancellingPurchase?'Comprobando si la compra se puede cancelar…':recoveringPayment?'Estamos consultando tu pago. No necesitas volver a autorizarlo.':preparingPayment?'Estamos preparando el resumen para que revises el importe antes de autorizar.':id?(recoveryNotice||'Tu compra tiene un pago pendiente. Consulta su estado antes de volver a autorizar.'):'Compra aprobada. Cuando la recibas, confirma el pago.';
        });
        if(window.currentPublication?.is_sell_post)document.querySelectorAll('button[data-action="desist"]').forEach(button=>{
            button.disabled=cancellingPurchase||preparingPayment;
            button.setAttribute('aria-busy',String(cancellingPurchase));
            button.title=id?'Se comprobará si aún puedes cancelar esta compra.':'';
        });
    }
    async function recoverPayment(manual=false,expectedRecipient=null){
        if(cancellingPurchase)return false;
        const id=sessionStorage.getItem(recoveryKey);
        if(!id){updatePendingPaymentUI();return true;}
        if(!isPaymentId(id)){
            clearRecovery();
            if(manual)showCustomAlert('La referencia guardada no es válida. Consulta tu historial antes de repetir el pago.');
            return false;
        }
        if(recoveringPayment){
            if(manual)showCustomAlert('Estamos comprobando el pago anterior. Espera a que termine la consulta.');
            return false;
        }
        clearTimeout(recoveryTimer);
        recoveringPayment=true;updatePendingPaymentUI();
        try{
            let result=await operationRequest('/marketplace/'+id);
            if(cancellingPurchase||sessionStorage.getItem(recoveryKey)!==id)return false;
            const remembered=sessionStorage.getItem(recipientKey);
            if(!matchesPayment(result,id,expectedRecipient||remembered) || (remembered&&remembered!==result.paymentContext.recipient))return stopForReview(manual);
            trackedPaymentId=isTrackedPayment(result)?id:null;
            const savedRecipient=result.paymentContext.recipient;
            const savedConcept=result.paymentContext.concept||null;
            if(result.authorization){
                const submitted=sessionStorage.getItem('winton-marketplace-submitted:'+id)==='true';
                recoveryNotice=submitted&&!result.canRetryAuthorization?'Estamos verificando el envío anterior. Conservamos la referencia del pago. No vuelvas a firmar.':'Puedes revisar el resumen del pago o solicitar la cancelación de la compra.';
                if(!manual){if(submitted){recoveryAttempt++;scheduleRecovery();}return false;} // No background signature prompts.
                result=await authorizeMarketplace(id,{recipient:savedRecipient,concept:savedConcept,quote:result});
                if(!result){
                    if(sessionStorage.getItem('winton-marketplace-submitted:'+id)){
                        recoveryNotice='Comprobando el envío anterior. No vuelvas a firmar.';
                        recoveryAttempt=0;
                        scheduleRecovery();
                    }
                    return false;
                }
            }
            if(cancellingPurchase||sessionStorage.getItem(recoveryKey)!==id)return false;
            if(!matchesPayment(result,id,savedRecipient))return stopForReview(manual);
            if(result.settled===true){
                clearRecovery();
                showPaymentReceiptModal(result,savedRecipient,id);
                await initializePage();
                return false; // A completed payment must never open a new payment summary.
            }
            if(result.state==='expired'&&result.canRenew===true){
                clearRecovery();
                if(result.cancelled){await initializePage();if(manual)showCustomAlert('La compra se canceló sin enviar el pago.');return false;}
                if(manual)showCustomAlert(result.message||'El resumen venció sin enviarse. Puedes preparar uno nuevo.');
                return true;
            }
            if(result.state==='failed'){
                clearRecovery();
                showCustomAlert((result.message||'El pago no se completó.')+' Referencia: '+id);
                return false;
            }
            if(result.state==='conflict'||result.state==='abandoned'){
                recoveryNotice='El pago requiere revisión. Conserva la referencia '+id+'.';
                if(manual)showCustomAlert((result.message||'El pago requiere revisión.')+' Referencia: '+id);
                return false;
            }
            recoveryNotice=includedNotice(result)||result.message||'El pago anterior sigue pendiente de confirmación.';
            if(manual)showCustomAlert(recoveryNotice+' Referencia: '+id);
            recoveryAttempt++;
            scheduleRecovery();return false;
        }catch(error){
            if(cancellingPurchase||sessionStorage.getItem(recoveryKey)!==id)return false;
            recoveryNotice='No pudimos consultar el estado del pago. Conservamos tu referencia y volveremos a consultar.';
            if(manual)showCustomAlert((error.message||'No se pudo consultar el pago.')+' Conservamos su referencia. Puedes volver a consultar; no necesitas enviarlo otra vez.');
            recoveryAttempt++;
            scheduleRecovery(error?.retryAfterMs||null);return false;
        }finally{recoveringPayment=false;updatePendingPaymentUI();}
    }
    if(sessionStorage.getItem(recoveryKey))recoveryTimer=setTimeout(()=>recoverPayment(false),800);
    function isVirtualPayment(){return window.currentPublication?.is_booster_task===true || [true,'true'].includes(window.currentPlatformSettings?.pre_launch_mode_enabled);}
    async function payWithConsent(endpoint,body,amount,payee){
        if(preparingPayment||cancellingPurchase)return;
        if(isVirtualPayment())return fetchFromServer(endpoint,'POST',body);
        if(sessionStorage.getItem(recoveryKey)&&await recoverPayment(true,payee)!==true)return;
        preparingPayment=true;updatePendingPaymentUI();
        try{return await prepareMarketplacePayment(publicationId,payee,{endpoint,body,amount});}catch(error){showCustomAlert(error.message||'No se pudo consultar el resumen del pago. Intenta nuevamente más tarde.');}
        finally{preparingPayment=false;updatePendingPaymentUI();}
    }
    let modalDismissed = false; // Flag para evitar que el modal reaparezca al refrescar con acciones

    const elements = {
        container: document.getElementById('publication-detail-container'),
        content: document.getElementById('publication-content'),
        ratingModal: document.getElementById('ratingModal'),
        ratingForm: document.getElementById('ratingForm'),
        ratingModalTitle: document.getElementById('ratingModalTitle'),
        ratingPublicationId: document.getElementById('ratingPublicationId'),
        ratingRaterUsername: document.getElementById('ratingRaterUsername'),
        ratingRateeUsername: document.getElementById('ratingRateeUsername'),
        preflightModal: document.getElementById('preflightModal'),
        preflightTitle: document.getElementById('preflightTitle'),
        preflightMessage: document.getElementById('preflightMessage'),
        preflightContinueBtn: document.getElementById('preflightContinueBtn'),
        completeTaskModal: document.getElementById('completeTaskModal'),
        completeTaskConfirmBtn: document.getElementById('completeTaskConfirmBtn'),
        evidenceDropzone: document.getElementById('evidenceDropzone'),
        evidenceFileInput: document.getElementById('evidenceFileInput'),
        evidencePreviewContainer: document.getElementById('evidencePreviewContainer'),
        evidenceRequiredMessage: document.getElementById('evidenceRequiredMessage'),
        evidenceLimitMessage: document.getElementById('evidence-limit-message'),
        // Modal de Configuración Inicial de PIN de Seguridad (Autocustodia)
        setupPinModal: document.getElementById('setupPinModal'),
        closeSetupPinModalBtn: document.getElementById('closeSetupPinModalBtn'),
        setupPinCancelBtn: document.getElementById('setupPinCancelBtn'),
        setupPinForm: document.getElementById('setupPinForm'),
        newPinInput: document.getElementById('newPinInput'),
        confirmPinInput: document.getElementById('confirmPinInput'),
        setupPinStatusNotice: document.getElementById('setupPinStatusNotice'),
        setupPinSubmitBtn: document.getElementById('setupPinSubmitBtn')
    };

    // Montar canal SSE de pagos entrantes (prioridad receptor) en detalle de publicación.
    if (storedUsername && elements.container) {
        const incomingHost = document.createElement('div');
        incomingHost.id = 'incoming-payments-host';
        elements.container.insertBefore(incomingHost, elements.container.firstChild);
        createRoot(incomingHost).render(
            React.createElement(IncomingPayments, { onChange: () => { void initializePage(); } })
        );
    }

    let uploadedEvidenceUrls = [];
    let activePreviewObjectUrls = [];
    let eventListenersInitialized = false;
    let isUploadingEvidence = false;
    let isSubmittingCompletion = false;
    let ratingSubmitting = false;
    let ratingModalMandatory = false;
    let ratingPreviousFocus = null;

    /**
     * Libera de memoria todos los Object URLs activos y limpia el contenedor de previews.
     */
    function clearEvidencePreviews() {
        activePreviewObjectUrls.forEach((objUrl) => {
            try { URL.revokeObjectURL(objUrl); } catch { /* noop */ }
        });
        activePreviewObjectUrls = [];
        uploadedEvidenceUrls = [];
        if (elements.evidencePreviewContainer) {
            elements.evidencePreviewContainer.textContent = '';
        }
    }

    /**
     * Valida que una URL de imagen/evidencia use únicamente esquemas seguros
     * (https:// sin credenciales o ruta relativa /uploads/ sin traversal ni control chars).
     */
    function isSafeEvidenceUrl(url) {
        if (typeof url !== 'string') return false;
        const trimmed = url.trim();
        if (!trimmed || trimmed.length > 2048) return false;
        if (/[\u0000-\u001F\u007F\\]/.test(trimmed)) return false;
        if (trimmed.startsWith('/uploads/')) {
            const lower = trimmed.toLowerCase();
            if (lower.includes('..') || lower.includes('//') || lower.includes('%2e') || lower.includes('%5c')) {
                return false;
            }
            return /^\/uploads\/[a-zA-Z0-9._/-]+$/.test(trimmed);
        }
        try {
            const parsed = new URL(trimmed);
            return (
                (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.hostname === 'localhost')) &&
                !parsed.username &&
                !parsed.password
            );
        } catch {
            return false;
        }
    }

    // --- Initialization ---
    if (!publicationId) {
        showCustomAlert('No se ha especificado una publicación.', () => { window.location.href = '/dashboard'; });
        return;
    }

    async function initializePage() {
        try {
            // [SEGURIDAD FINTECH] Refrescar silenciosamente el token si expiró antes de validar la sesión
            await silentRefreshIfNeeded();

            // Recargar valores de localStorage tras la posible renovación del token
            const activeToken = localStorage.getItem('token');
            const activeUsername = localStorage.getItem('username');

            const settingsPromise = fetchAndStoreAppSettings();
            const platformSettingsPromise = fetch(`${API_URL}/api/platform-settings`).then(async (response) => {
                if (!response.ok) return {};
                return response.json();
            });

            const userParam = activeUsername ? `?user=${encodeURIComponent(activeUsername)}` : '';
            const publicationPromise = fetch(`${API_URL}/api/publications/${publicationId}${userParam}`, {
                credentials: 'include',
                headers: activeToken ? { 'Authorization': `Bearer ${activeToken}` } : {}
            });

            const [_, platformSettings, publicationResponse] = await Promise.all([settingsPromise, platformSettingsPromise, publicationPromise]);

            if (!publicationResponse.ok) {
                const errorData = await publicationResponse.json();
                throw new Error(errorData.message || 'Error al cargar la publicación.');
            }

            const publication = await publicationResponse.json();

            // --- REDIRECCIÓN DE ONBOARDING PARA INVITADOS ---
            // Si el visitante es un invitado (no autenticado), procedemos de la siguiente manera:
            if (!activeUsername || !activeToken) {
                const currentPath = 'publication-detail.html' + window.location.search;
                if (publication.category === 'donation') {
                    // Campaña de Donación: Redirigir al registro inyectando el código de referido del beneficiario
                    const refParam = publication.beneficiary_referral_code ? `&ref=${encodeURIComponent(publication.beneficiary_referral_code)}` : '';
                    window.location.href = `register.html?returnTo=${encodeURIComponent(currentPath)}${refParam}`;
                    return;
                } else {
                    // Otra publicación: Redirigir al registro estándar
                    window.location.href = `register.html?returnTo=${encodeURIComponent(currentPath)}`;
                    return;
                }
            }

            // --- NUEVO: Mostrar Modal Intersticial si es necesario ---
            if (publication.preflight_modal && !modalDismissed) {
                showPreflightModal(publication.preflight_modal);
            }

            window.currentPlatformSettings = platformSettings;
            unmountSaleReviews?.();
            renderPublication(publication, platformSettings);
            setupEventListeners();
            if(['demo.wintoncoin.com','www.demo.wintoncoin.com'].includes(window.location.hostname) &&
               (publication.has_sale_terms===true || publication.sale_terms!=null) &&
               publication.category==='sell' && !publication.is_quick_sale && !isVirtualPayment() &&
               !sessionStorage.getItem(recoveryKey) && /^[1-9]\d{0,18}$/.test(publicationId)){
                unmountSaleReviews=mountSaleReviews(elements.content,publicationId);
            }
            // The publication requires KYC; the warning depends on this viewer.
            if(publication.requires_kyc_to_accept){
                const badge=elements.container.querySelector('.kyc-notice-badge');
                if(badge)void (async()=>{
                    try {
                        const show=await publicationKycWarning(web3OnChainService);
                        if(badge.isConnected)badge.hidden=show!==true;
                    }catch{}
                })();
            }

            // [AUTOCUSTODIA PRE-FLIGHT] Consultar de forma anticipada el estado del PIN del usuario
            if (activeToken) {
                fetch(`${API_URL}/api/me/pin-status`, {
                    headers: { 'Authorization': `Bearer ${activeToken}` }
                })
                .then(r => r.ok ? r.json() : null)
                .then(d => {
                    if (d) window.currentUserHasPin = d.hasPin === true;
                })
                .catch(err => console.warn('[PRE-FLIGHT] Pre-fetch pin-status ignorado:', err));
            }

        } catch (error) {
            console.error('Error al inicializar la página de detalle:', error);
            elements.content.innerHTML = `<p class="error-message">No pudimos cargar esta publicación ahora. Intenta de nuevo en un momento.</p>`;
        }
    }

    initializePage();

    // --- Rendering Logic ---
    function normalizeMultilineText(text) {
        const raw = String(text || '').replace(/\r\n/g, '\n');
        const lines = raw.split('\n').map(l => l.replace(/[ \t]+$/g, ''));

        const indents = lines
            .filter(l => l.trim().length > 0)
            .map(l => (l.match(/^[ \t]*/) || [''])[0].length);

        const minIndent = indents.length ? Math.min(...indents) : 0;
        const normalized = lines.map(l => l.slice(minIndent));

        return normalized.join('\n').trim();
    }

    function showPreflightModal(modalData) {
        if (!elements.preflightModal) return;

        elements.preflightTitle.textContent = modalData.title;
        elements.preflightMessage.textContent = modalData.message;
        elements.preflightModal.style.display = 'flex';

        elements.preflightContinueBtn.onclick = () => {
            elements.preflightModal.style.display = 'none';
            modalDismissed = true; // Marcar como visto
        };
    }

    function isPlatformPublication(pub, platformSettings) {
        const platformUsername = String(platformSettings?.platform_username || 'Plataforma WintonCoin').toLowerCase();
        const author = String(pub.author_username || '').toLowerCase();
        return author === platformUsername || author === 'plataforma';
    }

    function getBlueUnitLabel(pub, platformSettings) {
        if (platformSettings?.pre_launch_mode_enabled) {
            return 'BLUE IOU';
        }
        return 'BLUE';
    }

    function renderPublication(pub, platformSettings) {
        window.currentPublication = pub;
        window.maxEvidenceImages = parseInt(platformSettings?.max_images_evidence || '2', 10);

        const isDonation = pub.category === 'donation';
        const authorRatingHTML = generateStarRating(pub.author_average_rating, pub.author_ratings_count);

        // XSS Prevention: escapar username antes de insertar en HTML
        const safeAuthor = escapeHtml(pub.author_username);
        const authorNameHTML = appSettings.public_profiles_enabled
            ? `<a href="profile.html?user=${encodeURIComponent(pub.author_username)}" class="profile-link">${safeAuthor}</a>`
            : safeAuthor;

        let beneficiaryHTML = '';
        if (isDonation && pub.beneficiary_username) {
            const safeBeneficiary = escapeHtml(pub.beneficiary_username);
            const beneficiaryLinkHTML = appSettings.public_profiles_enabled
                ? `<a href="profile.html?user=${encodeURIComponent(pub.beneficiary_username)}" class="profile-link">@${safeBeneficiary}</a>`
                : `@${safeBeneficiary}`;
            beneficiaryHTML = `<div class="detail-beneficiary" style="margin-top: 8px; font-size: 0.95rem; color: #e83e8c;">🎁 Campaña a beneficio de: <strong>${beneficiaryLinkHTML}</strong></div>`;
        }

        const expirationInfo = getExpirationStatusHTML(pub);
        const shareButtonHTML = `
            <button class="share-link-button" data-action="share" aria-label="Compartir publicación">
                <svg class="share-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path d="M11 3a1 1 0 100 2h2.586l-6.293 6.293a1 1 0 101.414 1.414L15 6.414V9a1 1 0 102 0V4a1 1 0 00-1-1h-5z" />
                    <path d="M5 5a2 2 0 00-2 2v8a2 2 0 002 2h8a2 2 0 002-2v-3a1 1 0 10-2 0v3H5V7h3a1 1 0 000-2H5z" />
                </svg>
                Compartir
            </button>
        `;

        const blueLabel = getBlueUnitLabel(pub, platformSettings);
        const { messageHTML, actionHTML, acceptButtonHTML, duplicateCompleteButtonHTML } = getActionAndMessageHTML(pub, expirationInfo.isExpired, blueLabel);
        const { mainText, steps } = splitDescriptionWithSteps(pub.description);
        const stepsHTML = renderStepFlow(steps, pub.form_fields, pub.user_acceptance_status);

        let ribbonClass = '';
        if (isDonation) {
            ribbonClass = 'donation-ribbon';
        } else if (pub.is_sell_post) {
            ribbonClass = 'sell-ribbon';
        }

        const costLabel = isDonation ? `Meta: ${formatBalance(pub.goal_amount)} ${blueLabel}` : `${formatBalance(pub.blue_cost)} ${blueLabel}`;

        const metaBadgeHTML = isDonation
            ? `<div class="donation-meta-badge-detail">Meta: ${formatBalance(pub.goal_amount)} ${blueLabel}</div>`
            : '';

        // Barra de progreso para donaciones
        let progressHTML = '';
        if (isDonation) {
            const current = parseFloat(pub.current_amount || 0);
            const goal = parseFloat(pub.goal_amount || 0);
            const percent = goal > 0 ? Math.min(100, Math.floor((current / goal) * 100)) : 0;
            progressHTML = `
                <div class="donation-progress-container detail-progress">
                    <div class="donation-progress-labels">
                        <span><strong>${formatBalance(current)}</strong> recaudados de ${formatBalance(goal)} ${blueLabel}</span>
                        <span>${percent}%</span>
                    </div>
                    <div class="donation-progress-bar">
                        <div class="donation-progress-fill" style="width: ${percent}%"></div>
                    </div>
                </div>
            `;
        }

        // --- DESGLOSE DE PRECIO CONDICIONAL (Truth-in-Pricing) ---
        // Si es transacción de impulsor (pre-launch ON o is_booster_task): mostrar desglose Base × Mult = Total
        // Si es transacción normal (pre-launch OFF y tarea regular): mostrar solo precio directo en BLUE
        const baseCostVal = parseFloat(pub.base_blue_cost || pub.blue_cost || 0);
        const multVal = parseFloat(pub.current_multiplier || 1.0);
        const totalVal = formatBalance(pub.blue_cost);
        const isBoosterTx = !!pub.is_booster_tx;

        let singleLineBreakdownHTML = '';
        if (isBoosterTx && multVal > 1) {
            // Transacción de impulsor: desglose completo con multiplicador visible
            singleLineBreakdownHTML = `
                <div class="multiplier-brief-line" style="margin-top: 8px; padding: 5px 12px; background: rgba(2, 132, 199, 0.07); border: 1px solid rgba(2, 132, 199, 0.2); border-radius: 30px; font-size: 0.78rem; color: #0369a1; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; flex-wrap: nowrap; white-space: nowrap; max-width: 100%; overflow-x: auto;">
                    <span>Base <strong>${formatBalance(baseCostVal)}</strong></span>
                    <span style="opacity: 0.6; font-weight: 400;">x</span>
                    <span>Mult. <strong>${multVal}x</strong></span>
                    <span style="opacity: 0.6; font-weight: 400;">=</span>
                    <strong style="color: #0284c7;">${totalVal} ${blueLabel}</strong>
                </div>
            `;
        } else {
            // Transacción normal: solo precio directo sin multiplicador
            singleLineBreakdownHTML = `
                <div class="multiplier-brief-line" style="margin-top: 8px; padding: 5px 12px; background: rgba(2, 132, 199, 0.07); border: 1px solid rgba(2, 132, 199, 0.2); border-radius: 30px; font-size: 0.78rem; color: #0369a1; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; flex-wrap: nowrap; white-space: nowrap; max-width: 100%; overflow-x: auto;">
                    <strong style="color: #0284c7;">${totalVal} ${blueLabel}</strong>
                </div>
            `;
        }

        const publicationHTML = `
            <div class="detail-header">
                ${metaBadgeHTML}
                <h1 class="detail-title">${escapeHtml(pub.title)}</h1>
                <div class="detail-meta">
                    Publicado por <strong>${authorNameHTML}</strong> ${authorRatingHTML}
                    <span class="detail-date">el ${new Date(pub.created_at).toLocaleDateString()}</span>
                    ${expirationInfo.html}
                </div>
                ${singleLineBreakdownHTML}
                ${Number.isInteger(pub.sale_terms?.extensionDays) ? `<p>Plazo total de ${30+pub.sale_terms.extensionDays} días · Comisión del comprador ${Number(pub.sale_terms.buyerFeeBps)/100} % · Comisión del vendedor ${Number(pub.sale_terms.sellerFeeBps)/100} %</p>` : ''}
                ${beneficiaryHTML}
            </div>

            <div class="share-button-container">
                ${acceptButtonHTML || ''}
                ${shareButtonHTML}
            </div>

            ${progressHTML}

            <hr>

            ${(() => {
                const safePubImages = Array.isArray(pub.image_urls) ? pub.image_urls.filter(isSafeEvidenceUrl) : [];
                if (safePubImages.length === 0) return '';
                return `
                <div class="cause-carousel-wrapper" style="margin: 20px 0; border-radius: 12px; overflow: hidden; position: relative; background: #000;">
                    <div class="cause-carousel-track" onscroll="const idx = Math.round(this.scrollLeft / this.offsetWidth); this.parentElement.querySelectorAll('.carousel-dot').forEach((d, i) => d.style.background = i === idx ? 'white' : 'rgba(255,255,255,0.4)');" style="display: flex; overflow-x: auto; scroll-snap-type: x mandatory; scroll-behavior: smooth; -webkit-overflow-scrolling: touch; scrollbar-width: none;">
                        ${safePubImages.map(url => `<img src="${escapeAttr(url)}" alt="Imagen de publicación" loading="lazy" style="flex: 0 0 100%; width: 100%; max-height: 280px; object-fit: cover; scroll-snap-align: center; cursor: pointer;">`).join('')}
                    </div>
                    ${safePubImages.length > 1 ? `
                        <button class="carousel-arrow carousel-arrow-left" onclick="event.preventDefault(); event.stopPropagation(); this.parentElement.querySelector('.cause-carousel-track').scrollBy({left: -this.parentElement.offsetWidth, behavior: 'smooth'})" aria-label="Imagen anterior" style="position:absolute;left:8px;top:50%;transform:translateY(-50%);width:36px;height:36px;border-radius:50%;background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.2);color:white;font-size:18px;cursor:pointer;display:flex;align-items:center;justify-content:center;opacity:0.7;transition:opacity 0.3s; z-index: 2;">❮</button>
                        <button class="carousel-arrow carousel-arrow-right" onclick="event.preventDefault(); event.stopPropagation(); this.parentElement.querySelector('.cause-carousel-track').scrollBy({left: this.parentElement.offsetWidth, behavior: 'smooth'})" aria-label="Imagen siguiente" style="position:absolute;right:8px;top:50%;transform:translateY(-50%);width:36px;height:36px;border-radius:50%;background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.2);color:white;font-size:18px;cursor:pointer;display:flex;align-items:center;justify-content:center;opacity:0.7;transition:opacity 0.3s; z-index: 2;">❯</button>
                        <div class="carousel-dots" style="position:absolute;bottom:10px;left:50%;transform:translateX(-50%);display:flex;gap:6px;pointer-events: none;">
                            ${safePubImages.map((_, i) => `<span class="carousel-dot" style="width:8px;height:8px;border-radius:50%;background:${i === 0 ? 'white' : 'rgba(255,255,255,0.4)'};transition:background 0.3s;"></span>`).join('')}
                        </div>
                    ` : ''}
                </div>
                `;
            })()}

            <div class="detail-description">
                ${linkify(normalizeMultilineText(mainText))}
            </div>

            ${stepsHTML}

            <hr>
            
            <div class="detail-actions-section">
                ${duplicateCompleteButtonHTML || ''}
                ${actionHTML}
                ${messageHTML}
            </div>

            ${getParticipantsSectionHTML(pub)}
        `;
        elements.content.innerHTML = publicationHTML;
        updatePendingPaymentUI();
    }

    function splitDescriptionWithSteps(description) {
        const STEP_MARKER_START = '[[INSTRUCTIONS_STEPS]]';
        const STEP_MARKER_END = '[[/INSTRUCTIONS_STEPS]]';
        if (!description || !description.includes(STEP_MARKER_START)) {
            return { mainText: description || '', steps: [] };
        }

        const startIndex = description.indexOf(STEP_MARKER_START);
        const endIndex = description.indexOf(STEP_MARKER_END);
        if (endIndex === -1) {
            return { mainText: description || '', steps: [] };
        }

        const mainText = description.slice(0, startIndex).trim();
        const stepsRaw = description
            .slice(startIndex + STEP_MARKER_START.length, endIndex)
            .split('\n')
            .map(step => step.trim())
            .filter(step => step.length > 0);

        return { mainText, steps: stepsRaw };
    }

    // ──────────────────────────────────────────────────────────
    // renderStepFlow: Renderiza el flujo de pasos con formularios dinámicos
    // ──────────────────────────────────────────────────────────
    // Soporta dos formatos de form_fields (retrocompatible):
    //   - Legacy:  {"1": ["Campo 1", "Campo 2"]}           → todos como input text
    //   - Nuevo:   {"1": [{label:"Campo 1", type:"textarea"}, {label:"Campo 2", type:"text"}]}
    // Seguridad:
    //   - Todos los labels se escapan con escapeHtml (previene XSS)
    //   - Los data-attributes se escapan con escapeAttr (previene inyección de atributos)
    //   - textarea tiene maxlength=5000 (coincide con límite del backend)
    //   - input text tiene maxlength=1000 (previene payload oversize)
    // ──────────────────────────────────────────────────────────
    function renderStepFlow(steps, formFields = null, userStatus = null) {
        if (!steps || steps.length === 0) return '';

        const itemsHTML = steps.map((step, index) => {
            const stepNum = index + 1;
            const stepNumStr = String(stepNum);
            const hasFormFields = formFields && formFields[stepNumStr] && formFields[stepNumStr].length > 0;

            let formInputsHTML = '';
            if (hasFormFields) {
                const fieldsHTML = formFields[stepNumStr].map((field, fieldIndex) => {
                    // ── Retrocompatibilidad: si el campo es string (formato legacy), convertir a objeto ──
                    const fieldLabel = typeof field === 'string' ? field : (field?.label || `Campo ${fieldIndex + 1}`);
                    const fieldType = (typeof field === 'object' && field?.type === 'textarea') ? 'textarea' : 'text';

                    // ── Renderizar textarea o input según el tipo definido ──
                    if (fieldType === 'textarea') {
                        // textarea: para reportes detallados, descripciones largas, pasos de reproducción
                        return `
                            <div class="step-form-field-user">
                                <label for="form-step-${stepNum}-field-${fieldIndex}">${escapeHtml(fieldLabel)}</label>
                                <textarea 
                                    id="form-step-${stepNum}-field-${fieldIndex}" 
                                    class="step-form-input step-form-textarea" 
                                    data-step="${stepNum}" 
                                    data-field="${escapeAttr(fieldLabel)}"
                                    placeholder="Escribe tu respuesta detallada..." 
                                    maxlength="5000"
                                    rows="4"
                                    required></textarea>
                                <span class="step-form-char-count" data-for="form-step-${stepNum}-field-${fieldIndex}">0 / 5000</span>
                            </div>
                        `;
                    } else {
                        // text: para URLs, respuestas cortas, nombres, Sí/No
                        return `
                            <div class="step-form-field-user">
                                <label for="form-step-${stepNum}-field-${fieldIndex}">${escapeHtml(fieldLabel)}</label>
                                <input type="text" 
                                       id="form-step-${stepNum}-field-${fieldIndex}" 
                                       class="step-form-input" 
                                       data-step="${stepNum}" 
                                       data-field="${escapeAttr(fieldLabel)}"
                                       placeholder="Escribe tu respuesta..." 
                                       maxlength="1000"
                                       required>
                            </div>
                        `;
                    }
                }).join('');

                formInputsHTML = `
                    <div class="step-form-container" data-step="${stepNum}">
                        <div class="step-form-header">
                            <span class="step-form-icon">📝</span>
                            <span class="step-form-label">Completa los siguientes datos:</span>
                        </div>
                        <div class="step-form-fields-user">
                            ${fieldsHTML}
                        </div>
                    </div>
                `;
            }

            return `
                <li class="detail-step-item">
                    <div class="detail-step-node">
                        <span class="detail-step-index">${stepNum}</span>
                    </div>
                    <div class="detail-step-content">
                        <div class="detail-step-badge">Paso ${stepNum}</div>
                        <div class="detail-step-text">${linkify(step)}</div>
                        ${formInputsHTML}
                    </div>
                </li>
            `;
        }).join('');

        return `
            <div class="detail-steps">
                <h3 class="detail-steps-title">Sigue las instrucciones paso a paso sin saltar ninguno</h3>
                <ol class="detail-steps-flow">
                    ${itemsHTML}
                </ol>
            </div>
        `;
    }

    function getParticipantsSectionHTML(pub) {
        if (pub.author_username !== storedUsername || !pub.participants || pub.participants.length === 0) {
            return '';
        }

        // Determinar si la publicación es de tipo donación para mostrar montos donados
        // Esta variable debe declararse localmente ya que esta función tiene su propio scope
        const isDonation = pub.category === 'donation';

        const participantsList = pub.participants.map(p => {
            const ratingHTML = generateStarRating(p.average_rating, p.ratings_count);
            const statusText = getStatusText(p.status);
            let actionButtons = '';

            const safeParticipant = escapeHtml(p.username);
            const participantNameHTML = appSettings.public_profiles_enabled
                ? `<a href="profile.html?user=${encodeURIComponent(p.username)}" class="profile-link">${safeParticipant}</a>`
                : safeParticipant;

            // Formatear fecha y hora de solicitud
            const acceptedAtHTML = p.accepted_at
                ? `<span class="participant-accepted-at">Solicitó: ${formatDateTime(p.accepted_at)}</span>`
                : '';

            if (p.status === 'pending_approval') {
                actionButtons = `
                    <button class="action-button approve" data-action="approve" data-user="${escapeAttr(p.username)}">Aprobar</button>
                    <button class="action-button discard" data-action="discard" data-user="${escapeAttr(p.username)}">Descartar</button>
                `;
            } else if (p.status === 'approved') {
                if (p.phone_number) {
                    const whatsappLink = `https://wa.me/${p.phone_number.replace(/\D/g, '')}`;
                    actionButtons += `
                        <a href="${whatsappLink}" target="_blank" rel="noopener noreferrer" class="action-button whatsapp-button" title="Contactar por WhatsApp">
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>
                            Contactar
                        </a>
                    `;
                }
            } else if (p.status === 'completed') {
                actionButtons = `
                    <button class="action-button confirm" data-action="confirm-payment" data-user="${escapeAttr(p.username)}">${sessionStorage.getItem(recoveryKey)?'Consultar pago pendiente':'Confirmar Pago'}</button>
                `;
            }

            // Mostrar respuestas del formulario si existen
            let formResponsesHTML = '';
            if (p.form_responses && Object.keys(p.form_responses).length > 0) {
                const responsesContent = Object.entries(p.form_responses).map(([stepNum, fields]) => {
                    const fieldsHTML = Object.entries(fields).map(([fieldName, value]) => `
                        <div class="form-response-field">
                            <span class="form-response-label">${escapeHtml(fieldName)}:</span>
                            <span class="form-response-value">${escapeHtml(value)}</span>
                        </div>
                    `).join('');
                    return `
                        <div class="form-response-step">
                            <span class="form-response-step-badge">Paso ${escapeHtml(stepNum)}</span>
                            ${fieldsHTML}
                        </div>
                    `;
                }).join('');

                formResponsesHTML = `
                    <div class="participant-form-responses">
                        <div class="form-responses-header">
                            <span class="form-responses-icon">📝</span>
                            <span class="form-responses-title">Respuestas del formulario:</span>
                        </div>
                        <div class="form-responses-content">
                            ${responsesContent}
                        </div>
                    </div>
                `;
            }

            const donationAmountHTML = (isDonation && p.blue_cost)
                ? `<span class="participant-donation-amount">+${formatBalance(p.blue_cost)} BLUE</span>`
                : '';

            let evidenceButtonHTML = '';
            const safeEvidenceUrls = Array.isArray(p.evidence_urls)
                ? p.evidence_urls.filter(isSafeEvidenceUrl)
                : [];
            if (safeEvidenceUrls.length > 0) {
                const encodedUrls = encodeURIComponent(JSON.stringify(safeEvidenceUrls));
                evidenceButtonHTML = `<button type="button" class="action-button view-evidence-btn" data-evidence="${encodedUrls}" style="font-size: 0.88rem; min-height: 44px; padding: 8px 14px; touch-action: manipulation; flex: 1 1 140px;">📷 Ver Evidencias (${safeEvidenceUrls.length})</button>`;
            }
            const combinedActionsHTML = (actionButtons || evidenceButtonHTML)
                ? `<div class="participant-actions-row" style="display: flex; flex-wrap: wrap; gap: 8px; width: 100%; margin-top: 10px;">${actionButtons}${evidenceButtonHTML}</div>`
                : '';

            return `
                <li class="participant-item ${p.form_responses ? 'has-responses' : ''}" style="flex-direction: column; align-items: stretch; gap: 6px;">
                    <div class="participant-header-row" style="display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; width: 100%;">
                        <div class="participant-info" style="min-width: 0; flex: 1 1 160px;">
                            <strong>${participantNameHTML}</strong>
                            <span class="rating-display">${ratingHTML}</span>
                            ${donationAmountHTML}
                            ${acceptedAtHTML}
                        </div>
                        <div class="participant-status" style="flex-shrink: 0;">
                            <span class="status-badge ${p.status}">${statusText}</span>
                        </div>
                    </div>
                    ${combinedActionsHTML}
                    ${formResponsesHTML}
                </li>
            `;
        }).join('');

        return `
            <div class="detail-participants-section">
                <h2>Participantes</h2>
                <ul class="participants-list">
                    ${participantsList}
                </ul>
            </div>
        `;
    }

    function formatDateTime(dateString) {
        const date = new Date(dateString);
        const options = {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        };
        return date.toLocaleDateString('es-ES', options);
    }

    function getActionAndMessageHTML(pub, isExpired, blueLabel = 'BLUE') {
        const currentUser = storedUsername;
        const isDonation = pub.category === 'donation';

        // Quick sale logic
        if (pub.is_quick_sale) {
            let messageHTML = '';
            let actionHTML = '';

            if (isExpired) {
                messageHTML = `<div class="status-info">Esta Venta Rápida ha expirado.</div>`;
                return { messageHTML, actionHTML };
            }

            const isAuthor = currentUser === pub.author_username;
            const isTargetedBuyer = currentUser === pub.target_username;
            const isPublicSale = !pub.target_username;

            if (isAuthor) {
                const publicationUrl = `${window.location.origin}/publication-detail.html?id=${pub.id}`;
                actionHTML = `
                    <div class="qr-code-container">
                        <h2>Comparte este QR para recibir tu pago</h2>
                        <p>El enlace de pago es válido por 5 minutos desde su creación.</p>
                        <div id="qrCodeOutput_detail"></div>
                        <input type="text" id="qrCodeUrl_detail" value="${publicationUrl}" readonly>
                        <button id="copyQrCodeUrl_detail" class="action-button">Copiar Enlace</button>
                    </div>
                `;
                setTimeout(() => {
                    if (typeof QRCode !== 'undefined') {
                        new QRCode(document.getElementById("qrCodeOutput_detail"), {
                            text: publicationUrl,
                            width: 200,
                            height: 200
                        });
                    }
                    document.getElementById('copyQrCodeUrl_detail')?.addEventListener('click', () => {
                        const urlInput = document.getElementById('qrCodeUrl_detail');
                        urlInput.select();
                        document.execCommand('copy');
                        showCustomAlert('¡Enlace copiado al portapapeles!');
                    });
                }, 100);

            } else if (isTargetedBuyer || (isPublicSale && !isAuthor)) {
                messageHTML = `<div class="action-message">Estás a punto de pagar <strong>${formatBalance(pub.blue_cost)} ${blueLabel}</strong> a <strong>${escapeHtml(pub.author_username)}</strong>.</div>`;
                actionHTML = `<button class="action-button confirm" data-action="pay-quick-sale">Pagar Ahora</button>`;
            } else {
                messageHTML = `<div class="status-info">No tienes permiso para ver o actuar en esta venta.</div>`;
            }
            return { messageHTML, actionHTML, acceptButtonHTML: '', duplicateCompleteButtonHTML: '' };
        }

        // Normal publication logic
        const userStatus = pub.user_acceptance_status;
        let messageHTML = '';
        let actionHTML = '';
        let acceptButtonHTML = '';
        let duplicateCompleteButtonHTML = '';

        if (currentUser === pub.author_username) {
            const hasActiveParticipants = pub.participants.some(p => ['approved', 'completed'].includes(p.status));
            const allParticipantsPaid = pub.participants.every(p => p.status === 'confirmed_paid');
            const canDelete = !hasActiveParticipants;
            const canManagePause = !allParticipantsPaid && !isExpired;

            if (pub.participants.length === 0 && !isExpired) {
                messageHTML = `<div class="status-pending">Aún no hay solicitudes para esta tarea.</div>`;
            }

            let authorButtons = '';
            if (canManagePause) {
                authorButtons += `<button class="action-button pause" data-action="toggle-pause" style="margin: 0; padding: 10px 20px; font-weight: 700; border-radius: 8px;">${pub.is_paused ? 'Reanudar Solicitudes' : 'Pausar Solicitudes'}</button>`;
            }
            authorButtons += `<button class="action-button delete" data-action="delete" ${canDelete ? '' : 'disabled'} style="margin: 0; padding: 10px 20px; font-weight: 700; border-radius: 8px;">Eliminar Tarea</button>`;

            actionHTML = `<div class="author-actions-toolbar" style="display: flex; gap: 12px; justify-content: center; align-items: center; flex-wrap: wrap; width: 100%; margin: 8px 0;">${authorButtons}</div>`;

            if (!canDelete) {
                messageHTML += `<div class="author-status-hint" style="font-size: 0.82rem; color: #94a3b8; background: rgba(148, 163, 184, 0.08); border: 1px solid rgba(148, 163, 184, 0.15); border-radius: 8px; padding: 6px 14px; display: inline-flex; align-items: center; gap: 6px; margin: 4px auto;"><span aria-hidden="true">ℹ️</span> No puedes eliminar una tarea con participantes activos.</div>`;
            }

        } else {
            if (isExpired) {
                messageHTML = `<div class="status-info">Esta tarea ha expirado y ya no acepta nuevos participantes.</div>`;
                return { messageHTML, actionHTML, acceptButtonHTML };
            }

            if (isDonation) {
                // FLUJO ESPECIAL DE DONACIÓN EN DETALLE
                acceptButtonHTML = `
                    <div class="donation-detail-flow">
                        <div class="donation-input-group">
                            <input type="number" step="any" placeholder="Monto a donar" class="donation-input" id="detail-don-input" min="1">
                            <button class="donation-btn detail-don-btn" data-action="direct-donation">Donar Ahora</button>
                        </div>
                    </div>
                `;
            } else {
                const verb = pub.is_sell_post ? 'Comprar' : 'Aceptar Tarea';
                const action = pub.is_sell_post ? 'comprado' : 'realizado';

                switch (userStatus) {
                    case 'pending_approval':
                        messageHTML = `<div class="status-pending">Tu solicitud ha sido enviada. Esperando aprobación del autor.</div>`;
                        actionHTML = `<button class="action-button desist" data-action="desist" style="background-color: #4b5563; color: white;">Retirar solicitud</button>`;
                        break;
                    case 'approved': {
                        const completeLabel = pub.is_sell_post ? 'Realizar pago' : 'He culminado';
                        acceptButtonHTML = `
                            <div class="detail-primary-actions">
                                <span class="detail-primary-note" ${pub.is_sell_post ? 'data-sale-payment-status role="status"' : ''}>${pub.is_sell_post ? 'Compra aprobada. Cuando la recibas, confirma el pago.' : '¡Has sido aprobado! Ahora puedes proceder a realizar la tarea.'}</span>
                                <div style="display: flex; gap: 12px; margin-top: 12px; flex-wrap: wrap;">
                                    <button class="action-button complete" data-action="complete" ${pub.is_sell_post ? 'data-sale-payment' : ''} style="flex: 1; min-width: 150px; min-height: 44px; touch-action: manipulation;">${completeLabel}</button>
                                    <button class="action-button desist" data-action="desist" style="flex: 1; min-width: 150px; min-height: 44px; touch-action: manipulation; background-color: #ef4444; color: white;">${pub.is_sell_post ? 'Cancelar compra' : 'Abandonar tarea'}</button>
                                </div>
                            </div>
                        `;
                        duplicateCompleteButtonHTML = `<button class="action-button complete" data-action="complete" ${pub.is_sell_post ? 'data-sale-payment' : ''} style="min-height: 44px; touch-action: manipulation;">${completeLabel}</button>`;
                        break;
                    }
                    case 'completed':
                        messageHTML = `<p class="action-message status-pending">Has marcado la tarea como ${action}. Esperando confirmación final del autor.</p>`;
                        break;
                    case 'confirmed_paid':
                        if(pub.is_sell_post){
                            messageHTML='<p class="status-accepted" role="status">Pago completado. Tu compra quedó registrada.</p>';
                        }else{
                            const paidAmt=pub.blue_cost!=null?escapeHtml(String(pub.blue_cost)):'';
                            const paidFrom=pub.author_username?' de @'+escapeHtml(String(pub.author_username)):'';
                            messageHTML='<div class="status-accepted payment-received-card" role="status" style="text-align:left;padding:14px 16px;border-radius:12px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.35);"><strong>✅ ¡Cobro confirmado!</strong>'+(paidAmt?'<div style="margin-top:6px;font-size:1.05rem;font-weight:700;color:#56efc0;">+'+paidAmt+' BLUE'+paidFrom+'</div>':'')+'<p style="margin:6px 0 0;font-size:0.88rem;color:#e2e8f0;line-height:1.45;">Tu pago quedó confirmado y registrado en tu cuenta. La disponibilidad para retiro o uso interno sigue las reglas vigentes de tu operación.</p></div>';
                        }
                        if (pub.acceptance_eligibility?.allowed === true) {
                            acceptButtonHTML = `<button class="action-button accept" data-action="accept">${verb} de nuevo</button>`;
                        } else if (pub.acceptance_eligibility?.message) {
                            messageHTML += `<p class="action-message">${escapeHtml(pub.acceptance_eligibility.message)}</p>`;
                        }
                        break;
                    case 'not_participating':
                    default:
                        if (pub.available_slots > 0 && !pub.is_paused) {
                            const kycNotice = pub.requires_kyc_to_accept ? `<div class="kyc-notice-badge" hidden style="background:rgba(234,179,8,0.1);border:1px solid rgba(234,179,8,0.3);color:#fef08a;padding:8px 12px;border-radius:8px;font-size:0.85rem;margin-bottom:10px;text-align:center;">🔒 Esta tarea requiere verificación de identidad aprobada.</div>` : '';
                            acceptButtonHTML = `${kycNotice}<button class="action-button accept" data-action="accept">${verb}</button>`;
                        } else if (pub.is_paused) {
                            messageHTML = `<div class="status-pending">El autor ha pausado las nuevas solicitudes para esta tarea.</div>`;
                        } else {
                            messageHTML = `<div class="status-accepted">Todos los cupos para esta tarea están llenos.</div>`;
                        }
                        break;
                }

                // DRY: mostrar al participante las evidencias que él mismo envió (en estado completed o confirmed_paid)
                if (['completed', 'confirmed_paid'].includes(userStatus)) {
                    const myParticipation = Array.isArray(pub.participants)
                        ? [...pub.participants].reverse().find(p => p.username === storedUsername)
                        : null;
                    const myEvidenceUrls = Array.isArray(myParticipation?.evidence_urls)
                        ? myParticipation.evidence_urls.filter(isSafeEvidenceUrl)
                        : [];
                    if (myEvidenceUrls.length > 0) {
                        const encodedMine = encodeURIComponent(JSON.stringify(myEvidenceUrls));
                        actionHTML = `<button type="button" class="action-button view-evidence-btn" data-evidence="${encodedMine}" style="font-size: 0.88rem; min-height: 44px; padding: 8px 14px; touch-action: manipulation;">📷 Ver mis evidencias (${myEvidenceUrls.length})</button>`;
                    }
                }
            }
        }
        return { messageHTML, actionHTML, acceptButtonHTML, duplicateCompleteButtonHTML };
    }

    function getExpirationStatusHTML(pub) {
        if (!pub.expires_at) {
            return { html: '', isExpired: false };
        }

        const now = new Date();
        const expirationDate = new Date(pub.expires_at);
        const diff = expirationDate - now;

        if (diff <= 0) {
            return {
                html: `<span class="expiration-info expired"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg> Expirada</span>`,
                isExpired: true
            };
        }

        const days = Math.floor(diff / (1000 * 60 * 60 * 24));
        const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

        let timeLeft = '';
        if (days > 1) timeLeft = `Vence en ${days} días`;
        else if (days === 1) timeLeft = `Vence en ${days} día`;
        else if (hours > 1) timeLeft = `Vence en ${hours} horas`;
        else if (hours === 1) timeLeft = `Vence en ${hours} hora`;
        else if (minutes > 0) timeLeft = `Vence en ${minutes} min`;
        else timeLeft = `Vence en <1 min`;

        return {
            html: `<span class="expiration-info"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg> ${timeLeft}</span>`,
            isExpired: false
        };
    }

    // ──────────────────────────────────────────────────────────
    // collectFormResponses: Recopila respuestas de formularios dinámicos
    // ──────────────────────────────────────────────────────────
    // Captura valores tanto de <input> como de <textarea> (ambos usan .step-form-input).
    // Seguridad:
    //   - Solo recopila valores string (typeof check)
    //   - Trunca a 5000 caracteres por valor (defense in depth, coincide con backend)
    //   - Elimina caracteres nulos (seguridad PostgreSQL)
    // ──────────────────────────────────────────────────────────
    function collectFormResponses() {
        const formResponses = {};
        const formContainers = document.querySelectorAll('.step-form-container');
        const MAX_CLIENT_VALUE_LENGTH = 5000; // Coincide con MAX_RESPONSE_VALUE_LENGTH del backend

        formContainers.forEach((container) => {
            const stepNum = container.getAttribute('data-step');
            // Selector captura tanto <input> como <textarea> con la misma clase
            const inputs = container.querySelectorAll('.step-form-input');

            if (inputs.length > 0) {
                formResponses[stepNum] = {};
                inputs.forEach((input) => {
                    const field = input.getAttribute('data-field');
                    // .value funciona tanto para input como para textarea
                    const rawValue = input.value.trim();
                    if (field && rawValue) {
                        // Sanitizar en el frontend también (defense in depth)
                        formResponses[stepNum][field] = rawValue
                            .replace(/\0/g, '')  // Eliminar caracteres nulos
                            .substring(0, MAX_CLIENT_VALUE_LENGTH);
                    }
                });

                // Si no hay respuestas para este paso, eliminarlo
                if (Object.keys(formResponses[stepNum]).length === 0) {
                    delete formResponses[stepNum];
                }
            }
        });

        return formResponses;
    }

    // ── Event listener delegado para contador de caracteres en textareas ──
    // Actualiza el contador en tiempo real para que el usuario sepa cuántos caracteres le quedan.
    // Usa event delegation para capturar textareas renderizados dinámicamente.
    document.addEventListener('input', (event) => {
        if (event.target.classList.contains('step-form-textarea')) {
            const textarea = event.target;
            const maxLen = parseInt(textarea.getAttribute('maxlength'), 10) || 5000;
            const currentLen = textarea.value.length;
            const countSpan = textarea.parentElement.querySelector('.step-form-char-count');
            if (countSpan) {
                countSpan.textContent = `${currentLen} / ${maxLen}`;
                // Visual feedback: cambiar color si se acerca al límite
                if (currentLen > maxLen * 0.9) {
                    countSpan.style.color = '#ff4444'; // Rojo cuando queda <10%
                } else if (currentLen > maxLen * 0.7) {
                    countSpan.style.color = '#ff9800'; // Naranja cuando queda <30%
                } else {
                    countSpan.style.color = ''; // Color por defecto
                }
            }
        }
    });

    // --- Event Handlers ---
    function setupEventListeners() {
        // Guarda de idempotencia crítica: initializePage() se ejecuta tras cada acción.
        // Sin esta guarda se duplicaban los listeners de clic y subida de archivos,
        // causando que cada foto seleccionada se enviara 2 o más veces al servidor.
        if (eventListenersInitialized) return;
        eventListenersInitialized = true;

        elements.content.addEventListener('click', handleActionClick);
        elements.ratingForm.addEventListener('submit', handleRatingSubmit);

        const closeRatingBtn = elements.ratingModal.querySelector('.rating-close-button');
        if (closeRatingBtn) {
            closeRatingBtn.addEventListener('click', () => {
                if (ratingModalMandatory) return;
                elements.ratingModal.style.display = 'none';
                if (ratingPreviousFocus?.isConnected) { try { ratingPreviousFocus.focus(); } catch { /* noop */ } }
            });
        }
        window.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && elements.ratingModal?.style?.display === 'flex' && ratingModalMandatory) {
                event.preventDefault();
                event.stopPropagation();
            }
        });
        window.addEventListener('click', (event) => {
            if (event.target == elements.ratingModal) {
                if (ratingModalMandatory) return;
                elements.ratingModal.style.display = 'none';
                if (ratingPreviousFocus?.isConnected) { try { ratingPreviousFocus.focus(); } catch { /* noop */ } }
            }
            if (event.target == elements.completeTaskModal) {
                elements.completeTaskModal.style.display = 'none';
            }
            if (event.target == elements.setupPinModal) {
                closeSetupPinModal();
            }
        });

        if (elements.closeSetupPinModalBtn) {
            elements.closeSetupPinModalBtn.addEventListener('click', closeSetupPinModal);
        }
        if (elements.setupPinCancelBtn) {
            elements.setupPinCancelBtn.addEventListener('click', closeSetupPinModal);
        }
        if (elements.setupPinForm) {
            elements.setupPinForm.addEventListener('submit', handleSetupPinSubmit);
        }

        // [CONTADOR EN VIVO] Indicador visual de palabras para la Frase Secreta de Autocustodia
        if (elements.newPinInput) {
            elements.newPinInput.addEventListener('input', () => {
                const counter = document.getElementById('passphraseWordCount');
                if (!counter) return;
                const words = elements.newPinInput.value.trim().split(/\s+/).filter(Boolean);
                const count = words.length;
                counter.textContent = `${count} / 4-6 palabras`;
                if (count >= 4 && count <= 6) {
                    counter.style.color = '#22c55e';
                } else if (count > 6) {
                    counter.style.color = '#ef4444';
                } else {
                    counter.style.color = '#94a3b8';
                }
            });
        }

        const closeCompleteBtns = elements.completeTaskModal?.querySelectorAll('.complete-close-button, .complete-cancel-button');
        if (closeCompleteBtns) {
            closeCompleteBtns.forEach(btn => btn.addEventListener('click', () => elements.completeTaskModal.style.display = 'none'));
        }

        const evidenceLightboxModal = document.getElementById('evidenceLightboxModal');
        if (evidenceLightboxModal) {
            const lightboxCloseBtn = evidenceLightboxModal.querySelector('.lightbox-close-button');
            lightboxCloseBtn.addEventListener('click', () => evidenceLightboxModal.style.display = 'none');
            evidenceLightboxModal.addEventListener('click', (e) => {
                if (e.target === evidenceLightboxModal) evidenceLightboxModal.style.display = 'none';
            });
            
            // Helper seguro (sin innerHTML) para poblar el Lightbox con URLs validadas
            const openEvidenceLightbox = (rawUrls, focusUrl = null) => {
                const safeUrls = (Array.isArray(rawUrls) ? rawUrls : []).filter(isSafeEvidenceUrl);
                if (safeUrls.length === 0) return;
                const container = document.getElementById('lightboxImagesContainer');
                if (!container) return;
                container.textContent = '';
                safeUrls.forEach((url, idx) => {
                    const imgEl = document.createElement('img');
                    imgEl.src = url;
                    imgEl.alt = `Evidencia fotográfica ${idx + 1}`;
                    imgEl.style.maxHeight = '82vh';
                    imgEl.style.maxWidth = '100%';
                    imgEl.style.objectFit = 'contain';
                    imgEl.style.scrollSnapAlign = 'center';
                    imgEl.style.borderRadius = '8px';
                    imgEl.style.boxShadow = '0 4px 20px rgba(0,0,0,0.5)';
                    container.appendChild(imgEl);
                });
                evidenceLightboxModal.style.display = 'flex';
                if (focusUrl) {
                    const clickedIndex = safeUrls.indexOf(focusUrl);
                    if (clickedIndex !== -1 && container.children[clickedIndex]) {
                        setTimeout(() => {
                            container.children[clickedIndex].scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
                        }, 50);
                    }
                }
            };

            // Listen for clicks on "Ver Evidencias" buttons or main publication images
            elements.content.addEventListener('click', (e) => {
                const btn = e.target.closest('.view-evidence-btn');
                if (btn) {
                    const encodedUrls = btn.getAttribute('data-evidence');
                    if (encodedUrls) {
                        try {
                            const urls = JSON.parse(decodeURIComponent(encodedUrls));
                            openEvidenceLightbox(urls);
                        } catch (err) {
                            console.error('Error parsing evidence urls', err);
                        }
                    }
                }

                // Abrir Lightbox al hacer clic en las imágenes principales de la publicación
                const pubImg = e.target.closest('.cause-carousel-track img, .card-images-container img');
                if (pubImg) {
                    const imgUrls = window.currentPublication?.image_urls || [];
                    if (imgUrls.length > 0) {
                        openEvidenceLightbox(imgUrls, pubImg.getAttribute('src'));
                    }
                }
            });
        }

        setupEvidenceUpload();
    }

    async function handleActionClick(event) {
        const button = event.target.closest('[data-action]');
        if (!button || button.disabled) return;

        const action = button.dataset.action;
        const userInAction = button.dataset.user;

        let endpoint, body = {}, method = 'POST';

        switch (action) {
            case 'pay-quick-sale': {
                const pubCost = window.currentPublication?.blue_cost;
                const costLabel = pubCost != null ? `${String(pubCost).replace('.', ',')} BLUE` : 'esta compra';
                const sellerLabel = window.currentPublication?.author_username
                    ? `@${window.currentPublication.author_username}`
                    : (document.querySelector('.detail-meta strong')?.textContent?.trim() || 'el vendedor');
                showCustomConfirm(`¿Confirmas el pago de ${costLabel} a ${sellerLabel}?`, async () => {
                    endpoint = `/api/quick-sale/${publicationId}/pay`;
                    body = { buyerUsername: storedUsername };
                    await payWithConsent(endpoint, body, window.currentPublication?.blue_cost, window.currentPublication?.author_username);
                });
                return;
            }
            case 'accept': {
                if (button?.dataset?.busy === 'true') return;
                if (button) {
                    button.dataset.busy = 'true';
                    button.dataset.originalText = button.textContent;
                    button.disabled = true;
                    button.textContent = 'Comprobando...';
                }
                const restoreAcceptBtn = () => {
                    if (button) {
                        button.dataset.busy = 'false';
                        button.disabled = false;
                        if (button.dataset.originalText) button.textContent = button.dataset.originalText;
                    }
                };
                // [PRE-FLIGHT GUARD] El usuario debe tener su Clave de Seguridad antes de postularse/aceptar una tarea
                if (window.currentUserHasPin === undefined) {
                    try {
                        const token = localStorage.getItem('token') || storedToken;
                        const res = await fetch(`${API_URL}/api/me/pin-status`, {
                            headers: token ? { 'Authorization': `Bearer ${token}` } : {}
                        });
                        if (res.ok) {
                            const status = await res.json();
                            window.currentUserHasPin = status.hasPin === true;
                        }
                    } catch (e) {
                        console.warn('[PRE-FLIGHT] Error verificando estado de PIN:', e);
                    }
                }

                if (window.currentUserHasPin === false) {
                    restoreAcceptBtn();
                    openSetupPinModal();
                    return;
                }

                try {
                    const acceptResult = await fetchFromServer(`/publications/${publicationId}/accept`, 'POST', { acceptorUsername: storedUsername });
                    if (acceptResult) {
                        showCustomAlert(acceptResult.message || '¡Solicitud enviada con éxito!', () => {
                            window.location.reload();
                        });
                    }
                } finally {
                    restoreAcceptBtn();
                }
                return;
            }
            case 'direct-donation': {
                const amountInput = document.getElementById('detail-don-input');
                const amount = parseFloat(amountInput?.value);
                if (!amount || amount <= 0 || isNaN(amount)) {
                    showCustomAlert('Indica un monto válido para donar.');
                    return;
                }
                const author = document.querySelector('.detail-meta strong').textContent.trim();
                showCustomConfirm(`¿Deseas donar ${amount} BLUE a ${author}?\n\nRecuerda que esto generará un compromiso de reciprocidad RED equivalente en tu cuenta.`, async () => {
                    let paymentRequestId=sessionStorage.getItem(donationKey);
                    if(!paymentRequestId){paymentRequestId=crypto.randomUUID();sessionStorage.setItem(donationKey,paymentRequestId);}
                    await payWithConsent('/publications/'+publicationId+'/accept',{acceptorUsername:storedUsername,donationAmount:String(amount),paymentRequestId},amount,window.currentPublication?.author_username);
                });
                return;
            }
            case 'approve':
                endpoint = `/publications/${publicationId}/approve`;
                body = { approverUsername: storedUsername, userToApprove: userInAction };
                break;
            case 'complete':
                if(window.currentPublication?.is_sell_post&&sessionStorage.getItem(recoveryKey)){await recoverPayment(true);return;}
                // Recopilar respuestas del formulario si existen
                const formResponses = collectFormResponses();
                
                // Validar que todos los campos requeridos estén completos
                const requiredFields = document.querySelectorAll('.step-form-input[required]');
                if (requiredFields.length > 0) {
                    let allFilled = true;
                    requiredFields.forEach(input => {
                        if (!input.value.trim()) {
                            allFilled = false;
                            input.classList.add('input-error');
                        } else {
                            input.classList.remove('input-error');
                        }
                    });
                    if (!allFilled) {
                        showCustomAlert('Por favor, completa todos los campos requeridos antes de marcar como culminada.');
                        return;
                    }
                }

                if (window.currentPublication?.requires_evidence) {
                    // Mostrar modal de evidencias con contador actualizado
                    if (elements.completeTaskModal) {
                        if (elements.evidenceLimitMessage) {
                            const max = window.maxEvidenceImages || 2;
                            elements.evidenceLimitMessage.textContent = `Puedes subir hasta ${max} imagen${max !== 1 ? 'es' : ''}.`;
                        }
                        elements.completeTaskModal.style.display = 'flex';
                        elements.completeTaskConfirmBtn.onclick = async () => {
                            if (isSubmittingCompletion) return;
                            if (isUploadingEvidence) {
                                showCustomAlert('Espera un momento a que terminen de subir tus imágenes de evidencia.');
                                return;
                            }
                            if (uploadedEvidenceUrls.length === 0) {
                                showCustomAlert('Esta publicación requiere al menos una foto de evidencia para completarla.');
                                return;
                            }
                            isSubmittingCompletion = true;
                            elements.completeTaskConfirmBtn.disabled = true;
                            try {
                                const completedOk = await submitCompleteTask(publicationId, formResponses, [...uploadedEvidenceUrls]);
                                if (completedOk) {
                                    clearEvidencePreviews();
                                }
                            } finally {
                                isSubmittingCompletion = false;
                                elements.completeTaskConfirmBtn.disabled = false;
                            }
                        };
                    }
                } else {
                    await submitCompleteTask(publicationId, formResponses, []);
                }
                return;
            case 'desist': {
                if(cancellingPurchase)return;
                const isPending = button && button.textContent.toLowerCase().includes('solicitud');
                const confirmMsg = window.currentPublication?.is_sell_post ? '¿Deseas cancelar esta compra? Verificaremos si aún es posible; un pago ya enviado no se puede cancelar.' : isPending
                    ? '¿Deseas retirar tu solicitud para esta tarea? Tu postulación será eliminada y el cupo quedará libre para otros postulantes.'
                    : '¿Deseas abandonar esta tarea? Tu participación se cancelará y el cupo se liberará de inmediato para otros ayudantes.';
                showCustomConfirm(confirmMsg, async () => {
                    if(cancellingPurchase)return;
                    cancellingPurchase=true;
                    clearTimeout(recoveryTimer);
                    updatePendingPaymentUI();
                    try{
                        await fetchFromServer(`/publications/${publicationId}/desist`, 'POST', { acceptorUsername: storedUsername });
                    }finally{
                        cancellingPurchase=false;
                        if(sessionStorage.getItem(recoveryKey))scheduleRecovery();
                        updatePendingPaymentUI();
                    }
                });
                return;
            }
            case 'confirm-payment': {
                if(button.disabled)return;
                const originalLabel=button.innerHTML;
                button.disabled=true;
                button.setAttribute('aria-busy','true');
                button.textContent='Consultando pago…';
                try {
                    // Abrir modal de consentimiento informado y desglose financiero bancario
                    await payWithConsent(`/publications/${publicationId}/confirm-payment`,{confirmerUsername:storedUsername,workerUsername:userInAction},window.currentPublication?.blue_cost,userInAction);
                } catch (err) {
                    showCustomAlert(err?.message || 'No pudimos preparar el pago. Intenta de nuevo.');
                } finally {
                    button.disabled=false;
                    button.removeAttribute('aria-busy');
                    button.innerHTML=originalLabel;
                    updatePendingPaymentUI();
                }
                return;
            }
            case 'delete':
                showCustomConfirm('¿Deseas eliminar esta tarea? Esta acción no se puede deshacer.', async () => {
                    await fetchFromServer(`/publications/${publicationId}`, 'DELETE', { deleterUsername: storedUsername });
                    window.location.href = '/dashboard';
                });
                return;
            case 'discard':
                showCustomConfirm(`¿Seguro que quieres descartar la solicitud de ${userInAction}?`, async () => {
                    await fetchFromServer(`/publications/${publicationId}/discard`, 'POST', { discarderUsername: storedUsername, userToDiscard: userInAction });
                });
                return;
            case 'toggle-pause':
                endpoint = `/publications/${publicationId}/toggle-pause`;
                body = { username: storedUsername };
                break;
            case 'share':
                await sharePublication();
                return;
            default:
                return;
        }

        await fetchFromServer(endpoint, method, body);
    }

    async function sharePublication() {
        try {
            const pubContent = document.getElementById('publication-content');
            const title = pubContent.querySelector('.detail-title').textContent;
            const author = pubContent.querySelector('.detail-meta strong').textContent;

            const publicationUrl = window.location.href;

            const baseText = `Hola!
Te comparto esta publicacion,te puede ser util

"${title}" por ${author}
Puedes ver los detalles aquí:`;

            if (navigator.share) {
                // OPTIMIZACIÓN WEB SHARE API: No incluimos la URL dentro de baseText para la llamada nativa,
                // ya que la API del navegador la añadirá automáticamente de forma unificada.
                await navigator.share({
                    title: `Tarea en WintonCoin: ${title}`,
                    text: baseText,
                    url: publicationUrl,
                });
                showCustomAlert('¡Gracias por compartir!');
            } else {
                // FALLBACK ESCRITORIO: Concatenar el texto descriptivo con la URL antes de copiar al portapapeles.
                const fullText = `${baseText}\n${publicationUrl}`;
                await copyTextToClipboard(fullText);
                showCustomAlert('¡Mensaje para compartir copiado al portapapeles!');
            }

        } catch (error) {
            console.error('Error al compartir la publicación:', error);
            // Ignorar de forma silenciosa si el usuario canceló la acción (AbortError)
            if (error.name !== 'AbortError') {
                showCustomAlert('No pudimos compartir la publicación ahora. Intenta de nuevo.');
            }
        }
    }

    let pendingPinCallback = null;

    /**
     * Muestra el modal para configurar por primera vez el PIN de seguridad de 6 dígitos (Autocustodia).
     * Explica al usuario de forma clara y sin tecnicismos la importancia de recordarlo para operar.
     */
    function openSetupPinModal(){
        const isBuy = Boolean(window.currentPublication?.is_sell_post);
        import('../modules/publicationAccess.js').then(({ showWalletRequiredModal }) => {
            showWalletRequiredModal({ reason: isBuy ? 'buy' : 'task', pubId: String(publicationId || '') });
        }).catch(()=>window.alert('No pudimos abrir la billetera. Revisa tu conexión y vuelve a intentarlo.'));
    }

    function closeSetupPinModal() {
        if (elements.setupPinModal) {
            elements.setupPinModal.style.display = 'none';
        }
        pendingPinCallback = null;
    }

    /**
     * Procesa el envío del formulario para crear el PIN de seguridad.
     * Cifra la clave privada con AES-256-GCM y deriva la clave con PBKDF2 en el backend.
     */
    async function handleSetupPinSubmit(event){
        event.preventDefault();
        openSetupPinModal();
    }

    function showSetupPinNotice(msg, isError) {
        if (!elements.setupPinStatusNotice) return;
        elements.setupPinStatusNotice.style.display = 'block';
        elements.setupPinStatusNotice.style.background = isError ? 'rgba(239, 68, 68, 0.15)' : 'rgba(34, 197, 94, 0.15)';
        elements.setupPinStatusNotice.style.color = isError ? '#ef4444' : '#22c55e';
        elements.setupPinStatusNotice.style.border = isError ? '1px solid rgba(239, 68, 68, 0.3)' : '1px solid rgba(34, 197, 94, 0.3)';
        elements.setupPinStatusNotice.textContent = msg;
    }

    async function prepareMarketplacePayment(pubId, workerUsername, action=null) {
        const terms = await operationRequest('/marketplace/terms');
        const rawFee = terms?.feeBps;
        const validFeeType = (typeof rawFee === 'number' && Number.isInteger(rawFee)) || (typeof rawFee === 'string' && /^\d+$/.test(rawFee));
        const feeBpsNum = validFeeType ? Number(rawFee) : NaN;
        if(terms?.success !== true || !validFeeType || feeBpsNum < 0 || feeBpsNum > 10000){
            throw new Error(terms?.message||'No pudimos comprobar la comisión. Intenta nuevamente.');
        }
        const resolvedAction={...(action||{endpoint:`/publications/${pubId}/confirm-payment`,body:{confirmerUsername:storedUsername,workerUsername}}),expectedFeeBps:String(feeBpsNum)};
        return fetchFromServer(resolvedAction.endpoint,'POST',{...resolvedAction.body,expectedFeeBps:resolvedAction.expectedFeeBps});
    }

    async function handleRatingSubmit(event) {
        event.preventDefault();
        if (ratingSubmitting) return;
        const form = event.target;
        const submit = form.querySelector('button[type="submit"]');
        const body = Object.fromEntries(new FormData(form).entries());
        let uncertain = false;
        ratingSubmitting = true;
        submit.disabled = true;
        form.querySelector('[data-rating-error]')?.remove();
        try {
            const result = await fetchFromServer('/rate', 'POST', body);
            uncertain = !result || result.uncertain === true;
            const alreadyRated = result && result.code === 'RATING_ALREADY_SUBMITTED';
            if (!alreadyRated && (uncertain || result.success === false)) throw new Error('rating_unconfirmed');
            ratingModalMandatory = false;
            elements.ratingModal.style.display = 'none';
            if (ratingPreviousFocus?.isConnected) { try { ratingPreviousFocus.focus(); } catch { /* noop */ } }
            else { const heading=document.querySelector('h1'); if(heading){ heading.tabIndex=-1; heading.focus(); } }
        } catch {
            const notice = document.createElement('div');
            notice.dataset.ratingError = 'true';
            notice.setAttribute('role','alert');
            notice.textContent = uncertain ? 'No pudimos confirmar tu calificación. Cierra esta ventana y comprueba si se guardó antes de repetirla.' : 'No pudimos confirmar tu calificación. Puedes reintentarlo o cerrar esta ventana.';
            const leave = document.createElement('button');
            leave.type = 'button';
            leave.className = 'action-button';
            leave.textContent = 'Cerrar';
            leave.onclick = () => {
                ratingModalMandatory = false;
                elements.ratingModal.style.display = 'none';
                if (ratingPreviousFocus?.isConnected) ratingPreviousFocus.focus();
            };
            notice.appendChild(leave);
            form.appendChild(notice);
        } finally {
            ratingSubmitting = false;
            submit.disabled = uncertain;
        }
    }

    // --- Generic Server Request ---
    async function fetchFromServer(endpoint, method = 'POST', body = null) {
        const cancellingSale=endpoint===`/publications/${publicationId}/desist`&&window.currentPublication?.is_sell_post;
        try {
            const headers = { 'Content-Type': 'application/json' };
            const currentToken = localStorage.getItem('token') || storedToken;
            if (currentToken) {
                headers['Authorization'] = 'Bearer ' + currentToken;
            }
            const options = {
                method,
                headers,
                credentials: 'include',
            };
            if (body) {
                options.body = JSON.stringify(body);
            }
            const controller=new AbortController();
            const timer=(cancellingSale||endpoint==='/rate'||body?.expectedFeeBps!==undefined)?setTimeout(()=>controller.abort(),20000):null;
            let response,responseText;
            try {
                response=await fetch(`${API_URL}${endpoint}`, {...options,signal:controller.signal});
                responseText=await response.text();
            }finally{if(timer!==null)clearTimeout(timer);}
            let result;

            try {
                result = JSON.parse(responseText);
            } catch (e) {
                console.error("Respuesta no-JSON del servidor:", responseText);
                showCustomAlert('No pudimos completar esta operación ahora. Intenta de nuevo.');
                throw new Error("Respuesta no-JSON del servidor");
            }

            if(endpoint==='/rate' && response.status>=500)return {success:false,uncertain:true};
            if(endpoint==='/rate' && response.status===400)return {success:false};
            if(endpoint==='/rate' && response.status===409)return result?.code==='RATING_ALREADY_SUBMITTED'?result:{success:false,uncertain:true};
            // El POST solo aporta una referencia. Incluido un 409, consultar la operación
            // autenticada antes de limpiar referencias, mostrar el comprobante o firmar.
            if(result.code==='PAYMENT_PENDING'||result.code==='PAYMENT_SETTLED'){
                const previous=sessionStorage.getItem(recoveryKey);
                const valid=(response.ok||response.status===409)&&isPaymentId(result.operationId)
                    &&(!previous||previous===result.operationId);
                if(cancellingSale){
                    if(valid&&!previous)sessionStorage.setItem(recoveryKey,result.operationId);
                    recoveryNotice=result.message||'No se pudo cancelar porque hay un pago en curso. Consulta su estado sin repetir la firma.';
                    showCustomAlert(recoveryNotice);
                    return null;
                }
                if(!valid){stopForReview(true);return null;}
                const recipient=body?.workerUsername||window.currentPublication?.author_username;
                sessionStorage.setItem(recoveryKey,result.operationId);
                if(!previous&&recipient)sessionStorage.setItem(recipientKey,recipient);
                const review=result.code==='PAYMENT_PENDING'&&body?.expectedFeeBps!==undefined;
                await recoverPayment(review,recipient);
                return {pending:true};
            }
            if (!response.ok) {
                // [SEGURIDAD FINTECH] Interceptar sesión expirada (401)
                if (handleSessionExpired(response)) return null;

                // Interceptar bloqueo por Términos y Condiciones pendientes (403 LEGAL_ACCEPTANCE_REQUIRED)
                if (response.status === 403 && result.code === 'LEGAL_ACCEPTANCE_REQUIRED') {
                    return new Promise((resolve, reject) => {
                        window.showLegalAcceptanceModal(
                            result.pending_documents,
                            async (acceptResult) => {
                                console.log('[LEGAL] Términos aceptados desde modal (detalle de tarea). Reintentando...');
                                try {
                                    const retryResult = await fetchFromServer(endpoint, method, body);
                                    resolve(retryResult);
                                } catch (retryErr) {
                                    reject(retryErr);
                                }
                            },
                            () => {
                                reject(new Error('Acción cancelada: para continuar necesitas aceptar los términos y condiciones vigentes.'));
                            }
                        );
                    });
                }

                // Interceptar bloqueo por billetera no activada (403 WALLET_REQUIRED_FOR_ONCHAIN_TASKS)
                if (response.status === 403 && (result.code === 'WALLET_REQUIRED_FOR_ONCHAIN_TASKS' || result.requires_wallet)) {
                    showCustomConfirm(
                        result.message || 'Para continuar necesitas activar tu billetera primero.',
                        () => { window.location.href = '/wallet?mode=setup'; },
                        { confirmText: 'Ir a mi Billetera', cancelText: 'Ahora no' }
                    );
                    return null;
                }

                // Interceptar bloqueo por verificación de identidad requerida
                if (response.status === 403 && (result.code === 'KYC_REQUIRED_FOR_ONCHAIN_TASKS' || result.requires_kyc)) {
                    showCustomConfirm(
                        (result.message || 'Para aceptar esta tarea necesitas tener tu verificación de identidad aprobada.') + '\n\n¿Deseas ir a tu Billetera para completar tu verificación?',
                        () => { window.location.href = '/wallet'; },
                        { confirmText: 'Ir a mi Billetera', cancelText: 'Ahora no' }
                    );
                    return null;
                }

                // Interceptar cobertura insuficiente del comprador (Opción 2: RED / BLUE libre o en espera)
                if (response.status === 402 && (result.code === 'INSUFFICIENT_BUYER_COVERAGE' || result.code === 'INSUFFICIENT_BUYER_COVERAGE_OVERDUE')) {
                    showCustomConfirm(
                        (result.message || 'No te alcanza el saldo BLUE ni tu capacidad RED para esta compra.') + '\n\nPuedes revisar tu billetera para sumar BLUE o liberar capacidad.',
                        () => { window.location.href = '/wallet'; },
                        { confirmText: 'Ir a mi Billetera', cancelText: 'Ahora no' }
                    );
                    return null;
                }

                showCustomAlert(result.message || `Error en el servidor: ${response.status}`);
                throw new Error(result.message);
            }

            if(cancellingSale){
                if(response.status!==200||result.success===false){
                    showCustomAlert(result.message||'No se confirmó la cancelación. Consulta el estado de la compra.');
                    return null;
                }
                clearRecovery();
            }
            if (result.message) {
                showCustomAlert(result.message);
            }

            if (endpoint === `/publications/${publicationId}/complete`) {
                clearEvidencePreviews();
            }
            initializePage();
            return result;

        } catch (error) {
            if(cancellingSale&&(error.name==='AbortError'||error instanceof TypeError))showCustomAlert('No se pudo confirmar la cancelación. Actualiza la compra antes de intentarlo otra vez.');
            console.error(`Error en fetchFromServer (${endpoint}):`, error);
            return null;
        }
    }

    async function submitCompleteTask(pubId, formResponses, evidenceUrls) {
        let endpoint = `/publications/${pubId}/complete`;
        let body = { completerUsername: storedUsername, evidence_urls: evidenceUrls };
        if (formResponses && Object.keys(formResponses).length > 0) {
            body.formResponses = formResponses;
        }
        if (elements.completeTaskModal) {
            elements.completeTaskModal.style.display = 'none';
        }
        if (['sell', 'donation'].includes(window.currentPublication?.category)) {
            // En ventas/donaciones payWithConsent solo abre el modal de firma:
            // NO limpiamos evidencias todavía (si cancela el modal, conserva sus fotos).
            // Se limpiarán en fetchFromServer cuando el pago se confirme realmente.
            await payWithConsent(endpoint, body, window.currentPublication.blue_cost, window.currentPublication.author_username);
            return false;
        }
        const result = await fetchFromServer(endpoint, 'POST', body);
        return Boolean(result);
    }

    // --- Evidence Upload Helpers ---
    function setupEvidenceUpload() {
        if (!elements.evidenceDropzone || !elements.evidenceFileInput) return;

        elements.evidenceDropzone.addEventListener('click', () => {
            if (isUploadingEvidence) return;
            elements.evidenceFileInput.click();
        });
        elements.evidenceDropzone.addEventListener('dragover', (e) => { e.preventDefault(); elements.evidenceDropzone.classList.add('dragover'); });
        elements.evidenceDropzone.addEventListener('dragleave', () => elements.evidenceDropzone.classList.remove('dragover'));
        elements.evidenceDropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            elements.evidenceDropzone.classList.remove('dragover');
            handleEvidenceFiles(e.dataTransfer.files);
        });
        elements.evidenceFileInput.addEventListener('change', (e) => {
            const selectedFiles = e.target.files ? Array.from(e.target.files) : [];
            // Limpiar el input de inmediato para evitar disparos duplicados o bloqueos al re-seleccionar
            e.target.value = '';
            if (selectedFiles.length > 0) {
                handleEvidenceFiles(selectedFiles);
            }
        });

        if (elements.evidenceLimitMessage) {
            const max = window.maxEvidenceImages || 2;
            elements.evidenceLimitMessage.textContent = `Puedes subir hasta ${max} imagen${max !== 1 ? 'es' : ''}.`;
        }
    }

    async function handleEvidenceFiles(files) {
        if (isUploadingEvidence) {
            showCustomAlert('Ya se está subiendo una imagen. Espera unos segundos antes de agregar otra.');
            return;
        }
        const maxImagesAllowed = window.maxEvidenceImages || 2;
        const remainingSlots = maxImagesAllowed - uploadedEvidenceUrls.length;
        if (remainingSlots <= 0) {
            showCustomAlert(`Solo puedes subir un máximo de ${maxImagesAllowed} imágenes de evidencia.`);
            return;
        }

        const filesToUpload = Array.from(files)
            .filter(file => file && typeof file.type === 'string' && file.type.startsWith('image/'))
            .slice(0, remainingSlots);
        if (filesToUpload.length === 0) return;

        isUploadingEvidence = true;
        // Inyectar animación CSS del spinner una sola vez para indicar carga sobre cada foto de evidencia.
        if (!document.getElementById('winton-evidence-spinner-style')) {
            const styleEl = document.createElement('style');
            styleEl.id = 'winton-evidence-spinner-style';
            styleEl.textContent = '@keyframes wintonEvidenceSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}';
            document.head.appendChild(styleEl);
        }
        try {
            for (const file of filesToUpload) {
                const item = document.createElement('div');
                item.className = 'media-preview-item';
                item.style.position = 'relative';

                const img = document.createElement('img');
                const previewObjectUrl = URL.createObjectURL(file);
                activePreviewObjectUrls.push(previewObjectUrl);
                img.src = previewObjectUrl;

                // Overlay visible con spinner encima de la foto mientras se sube al servidor.
                const loadingOverlay = document.createElement('div');
                loadingOverlay.className = 'evidence-upload-overlay';
                loadingOverlay.setAttribute('role', 'status');
                loadingOverlay.setAttribute('aria-label', 'Subiendo imagen');
                loadingOverlay.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;background:rgba(2,6,23,0.68);border-radius:inherit;color:#f8fafc;font-size:0.72rem;font-weight:600;z-index:2;pointer-events:none;';
                const spinner = document.createElement('span');
                spinner.setAttribute('aria-hidden', 'true');
                spinner.style.cssText = 'width:24px;height:24px;border:3px solid rgba(255,255,255,0.28);border-top-color:#38bdf8;border-radius:50%;animation:wintonEvidenceSpin 0.8s linear infinite;';
                const loadingLabel = document.createElement('span');
                loadingLabel.textContent = 'Subiendo…';
                loadingOverlay.appendChild(spinner);
                loadingOverlay.appendChild(loadingLabel);

                const progress = document.createElement('div');
                progress.className = 'upload-progress';

                const removeBtn = document.createElement('button');
                removeBtn.className = 'remove-btn';
                removeBtn.textContent = '×';
                removeBtn.type = 'button';
                removeBtn.setAttribute('aria-label', 'Quitar imagen');
                removeBtn.style.display = 'none';

                item.appendChild(img);
                item.appendChild(loadingOverlay);
                item.appendChild(progress);
                item.appendChild(removeBtn);
                elements.evidencePreviewContainer.appendChild(item);

                const formData = new FormData();
                formData.append('images', file);

                try {
                    const token = localStorage.getItem('token');
                    const res = await fetch(`${API_URL}/api/media/upload`, {
                        method: 'POST',
                        headers: { ...(token && { 'Authorization': `Bearer ${token}` }) },
                        body: formData
                    });

                    if (res.ok) {
                        const data = await res.json();
                        if (data.urls && data.urls.length > 0 && isSafeEvidenceUrl(data.urls[0])) {
                            const uploadedUrl = data.urls[0];
                            if (!uploadedEvidenceUrls.includes(uploadedUrl)) {
                                uploadedEvidenceUrls.push(uploadedUrl);
                            }

                            loadingOverlay.textContent = '✓';
                            loadingOverlay.style.background = 'rgba(16,185,129,0.55)';
                            loadingOverlay.style.fontSize = '1.25rem';
                            setTimeout(() => { loadingOverlay.remove(); }, 550);
                            progress.style.width = '100%';
                            setTimeout(() => { progress.style.display = 'none'; }, 500);
                            img.classList.add('loaded');
                            removeBtn.style.display = 'block';

                            removeBtn.onclick = (e) => {
                                e.stopPropagation();
                                uploadedEvidenceUrls = uploadedEvidenceUrls.filter(u => u !== uploadedUrl);
                                activePreviewObjectUrls = activePreviewObjectUrls.filter(u => u !== previewObjectUrl);
                                URL.revokeObjectURL(previewObjectUrl);
                                item.remove();
                            };
                        } else {
                            activePreviewObjectUrls = activePreviewObjectUrls.filter(u => u !== previewObjectUrl);
                            URL.revokeObjectURL(previewObjectUrl);
                            item.remove();
                            showCustomAlert('La URL de la imagen recibida no es válida.');
                        }
                    } else {
                        activePreviewObjectUrls = activePreviewObjectUrls.filter(u => u !== previewObjectUrl);
                        URL.revokeObjectURL(previewObjectUrl);
                        item.remove();
                        showCustomAlert('Error al subir la imagen.');
                    }
                } catch (err) {
                    console.error(err);
                    activePreviewObjectUrls = activePreviewObjectUrls.filter(u => u !== previewObjectUrl);
                    URL.revokeObjectURL(previewObjectUrl);
                    item.remove();
                    showCustomAlert('Error de red al subir la imagen.');
                }
            }
        } finally {
            isUploadingEvidence = false;
        }
    }

    // --- Rendering Helpers ---
    function formatBalance(value) {
        const num = Number(value) || 0;
        const formattedString = num.toLocaleString('es-ES', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
        const parts = formattedString.split(',');
        if (parts.length === 2) return `${parts[0]},<span class="decimal-part">${parts[1]}</span>`;
        return formattedString;
    }

    function getStatusText(status) {
        const statusMap = {
            'open': 'Abierta', 'pending_approval': 'Pendiente', 'approved': 'Aprobado',
            'completed': 'Culminado', 'confirmed_paid': 'Pagado'
        };
        return statusMap[status] || status;
    }

    function generateStarRating(rating, count) {
        if (count === 0) return '<span class="no-rating">Sin calificaciones</span>';
        const stars = '★'.repeat(Math.round(rating)) + '☆'.repeat(5 - Math.round(rating));
        return `<span class="stars" title="${parseFloat(rating).toFixed(1)} de 5">${stars}</span> <span class="rating-count">(${count})</span>`;
    }

    function openRatingModal(publicationId, raterUsername, rateeUsername, mandatory = false, returnFocus = document.activeElement) {
        if (ratingSubmitting) return;
        ratingPreviousFocus = returnFocus;
        elements.ratingForm.querySelector('[data-rating-error]')?.remove();
        ratingModalMandatory = Boolean(mandatory);
        elements.ratingForm.reset();
        elements.ratingForm.querySelector('button[type=submit]').disabled=false;
        elements.ratingPublicationId.value = publicationId;
        elements.ratingRaterUsername.value = raterUsername;
        elements.ratingRateeUsername.value = rateeUsername;
        elements.ratingModalTitle.textContent = `Calificar a ${rateeUsername}`;
        const closeBtn = elements.ratingModal?.querySelector?.('.rating-close-button');
        if (closeBtn) closeBtn.style.display = ratingModalMandatory ? 'none' : '';
        elements.ratingModal.style.display = 'flex';
        elements.ratingModalTitle.tabIndex = -1;
        elements.ratingModalTitle.focus();
    }
});
