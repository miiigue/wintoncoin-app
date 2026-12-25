import React, {useEffect, useRef, useState} from 'react';
import {registerPinUI, operationRequest} from '../modules/pinOperations.js';
import {signAccountTransaction} from '../modules/recoverableAccount.js';
import './OperationAuthorization.css';

const key = 'winton-operation-id';
const terminal = result => result.success || ['failed','abandoned'].includes(result.state);
const exchange = quote => ['buy','sell'].includes(quote.kind);
const unit = quote => quote.kind === 'buy' ? 'USDT' : 'BLUE';
function completePlan(quote) {
    if (!exchange(quote)) return true;
    const details = quote.stepDetails;
    return Array.isArray(details) && details.length === quote.stepsCount && details.length > 0 &&
        details.every(step=>step && typeof step.permission === 'boolean' && step.token === unit(quote) &&
            typeof step.amount === 'string' && /^\d+(?:\.\d{1,6})?$/.test(step.amount) &&
            /^0x[0-9a-f]{40}$/i.test(step.target) && !/^0x0{40}$/i.test(step.target));
}
function samePlan(previous,current) {
    if (!exchange(previous)) return true;
    return previous.stepsCount === current.stepsCount && previous.stepDetails.every((step,index)=>{
        const fresh = current.stepDetails[index];
        return step.permission === fresh.permission && step.amount === fresh.amount &&
            step.token === fresh.token && step.target === fresh.target;
    });
}
const canSign = result => result.state === 'prepared' && result.requiresSignature && !result.stalePlan &&
    completePlan(result) && (!exchange(result) || result.steps.length < result.stepsCount);

function StepSummary({quote}) {
    const sent = quote.steps?.length || 0;
    const step = Math.max(1, sent + Number(quote.state === 'prepared'));
    const label = quote.stepLabels?.[step-1];
    const detail = exchange(quote) && completePlan(quote) && quote.stepDetails[step-1];
    if (['abandoned','failed'].includes(quote.state)) return null;
    return <>
        <strong>Paso {step} de {quote.stepsCount}{label && ' · ' + label}</strong>
        {detail && <>
            <p>Importe del paso: <strong>{detail.amount} {detail.token}</strong><br/>
                {detail.permission ? 'Contrato autorizado' : 'Contrato que recibe los tokens'}<br/>
                <span className="operation-address">{detail.target}</span></p>
            <p>{detail.permission
                ? 'Este paso solo modifica el permiso de uso de los tokens. Crear la orden requiere otra firma.'
                : 'Crear una orden no garantiza un cruce inmediato. Consulta su ejecución en el Exchange.'}</p>
        </>}
        {exchange(quote) && quote.state === 'prepared' && !detail && !quote.stalePlan &&
            <p role="alert">Falta el desglose de la operación. Recarga la página antes de firmar.</p>}
    </>;
}

export default function OperationAuthorization({children}) {
    const [quote,setQuote] = useState(null);
    const [modalOpen,setModalOpen] = useState(false);
    const [bannerDismissed,setBannerDismissed] = useState(false);
    const [message,setMessage] = useState('');
    const [busy,setBusy] = useState(false);
    const [savedId,setSavedId] = useState(()=>sessionStorage.getItem(key));
    const pending = useRef(null);
    const generation = useRef(0);
    const running = useRef(false);
    const pollingRef = useRef(false);
    const retryAfterUntilRef = useRef(0);

    function clearSaved() {
        sessionStorage.removeItem(key);
        setSavedId(null);
        setBannerDismissed(false);
        window.dispatchEvent(new CustomEvent('winton-operation-change', { detail: { operationId: null } }));
    }
    function show(result, openModal = undefined) {
        if (result.operationId !== sessionStorage.getItem(key)) throw new Error('La referencia cambió. Consulta la operación guardada.');
        const recovered = result.success && !pending.current;
        if (terminal(result)) {
            if (result.success) pending.current?.resolve(result);
            else pending.current?.reject(new Error(result.message));
            pending.current = null;
            clearSaved();
        }
        setQuote(result.success && !recovered ? null : result);
        if (typeof openModal === 'boolean') setModalOpen(openModal);
        else if (result.success && !recovered) setModalOpen(false);
        setMessage(canSign(result) ? 'Se necesita tu firma para este paso. Revisa los datos antes de autorizar.' : result.message);
    }

    // A late response from a closed dialog must not replace a resumed operation.
    async function run(task) {
        if (running.current) return;
        running.current = true;
        const version = ++generation.current;
        const active = ()=>version === generation.current;
        setBusy(true);
        try { await task(active); }
        catch (e) { if (active()) setMessage(e.message); }
        finally {
            if (active()) {
                running.current = false;
                setBusy(false);
            }
        }
    }

    function checkStatus(openImmediately = true) {
        const id = sessionStorage.getItem(key);
        if (!id) {
            if (openImmediately) {
                setMessage('No hay una operación activa guardada en esta pestaña.');
                setBannerDismissed(false);
            }
            return;
        }
        if (openImmediately) {
            setBannerDismissed(false);
            setModalOpen(true);
            setQuote(prev => prev && prev.operationId === id ? prev : {
                operationId: id,
                title: 'Estado de la operación',
                state: 'checking',
                steps: [],
                stepsCount: 1
            });
            setMessage('Consultando el estado de tu operación…');
        }
        // Unificar consulta manual y automática: no solapar un GET en curso ni ignorar Retry-After.
        if (pollingRef.current || running.current) {
            if (openImmediately) setMessage('Ya estamos consultando el estado de esta operación.');
            return;
        }
        const remainingBackoff = retryAfterUntilRef.current - Date.now();
        if (remainingBackoff > 0) {
            if (openImmediately) {
                const secs = Math.max(1, Math.ceil(remainingBackoff / 1000));
                setMessage(`Espera ${secs} s antes de volver a consultar.`);
            }
            return;
        }
        return run(async active=>{
            pollingRef.current = true;
            try {
                const result = await operationRequest('/'+id);
                if (active()) show(result);
            } catch (e) {
                if (e.retryAfterMs) {
                    retryAfterUntilRef.current = Date.now() + e.retryAfterMs;
                }
                if (active() && e.status === 404) {
                    clearSaved();
                    pending.current?.reject(e);
                    pending.current = null;
                    setQuote(null);
                    setModalOpen(false);
                }
                throw e;
            } finally {
                pollingRef.current = false;
            }
        });
    }

    useEffect(()=>{
        if (sessionStorage.getItem(key)) {
            checkStatus(false);
        }
        const remove = registerPinUI(async input=>{
            if (pending.current || sessionStorage.getItem(key)) {
                setBannerDismissed(false);
                checkStatus(true);
                throw new Error('Tienes una operación en curso. Revisa su estado antes de crear otra.');
            }
            const version = ++generation.current;
            return new Promise((resolve,reject)=>{
                pending.current = {resolve,reject};
                operationRequest('/prepare',input).then(result=>{
                    if (version !== generation.current) return;
                    sessionStorage.setItem(key,result.operationId);
                    setSavedId(result.operationId);
                    setBannerDismissed(false);
                    window.dispatchEvent(new CustomEvent('winton-operation-change', { detail: { operationId: result.operationId } }));
                    show(result, true);
                }).catch(e=>{
                    if (version === generation.current) pending.current = null;
                    reject(e);
                });
            });
        });
        const onOpenSaved = () => {
            if (sessionStorage.getItem(key)) checkStatus(true);
        };
        window.addEventListener('winton-open-operation', onOpenSaved);
        return ()=>{
            generation.current++;
            running.current = false;
            pollingRef.current = false;
            window.removeEventListener('winton-open-operation', onOpenSaved);
            remove();
            pending.current?.reject(new Error('Consulta el estado de la operación antes de repetirla.'));
            pending.current = null;
        };
    },[]);

    // Only poll status. Even after a timeout, never sign or send via a timer.
    // Decoupled from modal visibility so closing the dialog never interrupts reconciliation.
    useEffect(()=>{
        if (quote?.state !== 'pending' || busy) return;
        const version = generation.current;
        let timer;
        let delay = 3000;
        const deadline = Date.now() + 14*60*1000;
        async function poll() {
            if (generation.current !== version) return;
            if (document.hidden) {
                timer = setTimeout(poll, 5000);
                return;
            }
            if (running.current || pollingRef.current) {
                timer = setTimeout(poll, 1000);
                return;
            }
            const remainingBackoff = retryAfterUntilRef.current - Date.now();
            if (remainingBackoff > 0) {
                timer = setTimeout(poll, remainingBackoff);
                return;
            }
            pollingRef.current = true;
            try {
                const result = await operationRequest('/'+quote.operationId);
                if (generation.current !== version) return;
                show(result);
                if (result.state !== 'pending') return;
            } catch (e) {
                if (generation.current !== version) return;
                setMessage('No se pudo actualizar el estado. Volveremos a consultarlo sin reenviar la operación.');
                if ([401,403,404].includes(e.status)) { setMessage(e.message); return; }
                if (e.retryAfterMs) {
                    retryAfterUntilRef.current = Date.now() + e.retryAfterMs;
                    timer = setTimeout(poll, e.retryAfterMs);
                    return;
                }
            } finally {
                pollingRef.current = false;
            }
            if (Date.now() >= deadline) {
                setMessage('Sigue pendiente. Puedes cerrar y consultar más tarde con la misma referencia.');
                return;
            }
            delay = Math.min(30000,delay*1.5);
            timer = setTimeout(poll,delay);
        }
        const onVisibility = () => {
            if (!document.hidden && generation.current === version && !running.current && !pollingRef.current) {
                const waitMs = Math.max(500, retryAfterUntilRef.current - Date.now());
                clearTimeout(timer);
                timer = setTimeout(poll, waitMs);
            }
        };
        document.addEventListener('visibilitychange', onVisibility);
        timer = setTimeout(poll,delay);
        return ()=>{
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    },[quote?.state,quote?.operationId,busy]);

    function execute(event) {
        event.preventDefault();
        if (!canSign(quote)) return;
        return run(async active=>{
            setMessage('Verificando el paso actual…');
            const id = quote.operationId;
            const current = await operationRequest('/'+id);
            if (!active()) return;
            if (current.operationId !== id || !canSign(current) || !current.authorization ||
                current.steps.length !== quote.steps.length || current.amount !== quote.amount ||
                current.destination !== quote.destination || current.kind !== quote.kind ||
                current.chainId !== quote.chainId || !samePlan(quote,current) ||
                current.stepLabels?.[current.steps.length] !== quote.stepLabels?.[quote.steps.length]) {
                show(current);
                return;
            }
            setMessage('Confirma este paso con la seguridad de tu dispositivo.');
            const authorization = await signAccountTransaction(current.authorization);
            if (!active()) return;
            setMessage('Enviando la autorización. Puedes cerrar y consultar la misma referencia.');
            try {
                const result = await operationRequest('/'+id+'/authorize',{authorization});
                if (!active()) return;
                // The write response may lack plan details. Refresh before offering another signature.
                if (result.state === 'prepared') {
                    const next = await operationRequest('/'+id);
                    if (active()) show(next);
                } else show({...quote,...result,authorization:null});
            } catch (e) {
                if (!active()) return;
                setQuote({...quote,state:'unknown',requiresSignature:false});
                setMessage(e.message+' Consulta el estado antes de volver a autorizar.');
            }
        });
    }
    function close() {
        // Cerrar solo oculta la ventana: no pierde la referencia ni detiene la conciliación.
        setModalOpen(false);
        setMessage('La operación sigue guardada. Usa Ver estado para consultarla en cualquier momento.');
    }
    function abandon() {
        return run(async active=>{
            const result = await operationRequest('/'+quote.operationId+'/abandon',{});
            if (!active()) return;
            if (result.state !== 'abandoned') throw new Error(result.message);
            show({...quote,...result});
        });
    }
    const shortRef = savedId ? savedId.slice(0, 8) : '';
    return <>
        {!modalOpen && savedId && !bannerDismissed && (
            <aside className="operation-banner" aria-label="Recuperación de operación">
                <div className="operation-banner-info">
                    <strong>Operación en curso</strong>
                    <small>Ref. {shortRef}{quote?.amount ? ` · ${quote.amount} ${exchange(quote) ? unit(quote) : ''}` : ''}</small>
                </div>
                <div className="operation-banner-actions">
                    <button type="button" onClick={() => checkStatus(true)}>Ver estado</button>
                    <button type="button" className="operation-banner-dismiss" aria-label="Ocultar aviso" onClick={() => setBannerDismissed(true)}>×</button>
                </div>
            </aside>
        )}
        {children}
        {modalOpen && quote && <div className="operation-backdrop"><section className="operation-dialog" role="dialog" aria-modal="true" aria-labelledby="operation-title">
            <h2 id="operation-title">{quote.title}</h2>
            {quote.state !== 'checking' && <StepSummary quote={quote}/>}
            <form onSubmit={execute}>
                <p role="status">{message}</p>
                <p>{quote.amount && <>{exchange(quote)?'Importe total':'Importe'}: <strong>{quote.amount} {exchange(quote)?unit(quote):''}</strong><br/></>}
                    {quote.chainId && <>Red: {quote.chainId}<br/></>}
                    {quote.destination && <>{exchange(quote)?'Tu billetera':'Dirección'}: <span className="operation-address">{quote.destination}</span></>}</p>
                {quote.maxNetworkFeeEth && <p>Máximo previsto para la red: {quote.maxNetworkFeeEth} ETH en {quote.stepsCount} paso(s). Si el patrocinio está habilitado, se aplica dentro de su presupuesto. Las comisiones del servicio y del Exchange son independientes.</p>}
                <small>Referencia: {quote.operationId}</small>
                {quote.state === 'prepared' && <p>Abandonar detiene los pasos sin firmar. Los permisos ya confirmados conservan su efecto. Nunca escribas tu frase de recuperación para pagar.</p>}
                <div className="operation-actions">
                    {!terminal(quote) && <button type="button" onClick={() => checkStatus(true)} disabled={busy}>Consultar</button>}
                    {quote.state === 'prepared' && <button type="button" onClick={abandon} disabled={busy}>Abandonar pasos sin firmar</button>}
                    <button type="button" onClick={close}>Cerrar</button>
                    {canSign(quote) && <button disabled={busy}>{busy?'Comprobando…':'Autorizar paso '+(quote.steps.length+1)}</button>}
                </div>
            </form>
        </section></div>}
    </>;
}
