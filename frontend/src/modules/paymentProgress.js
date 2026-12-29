// Shared by the open authorization and the same payment resumed in the publication.
// Inclusion is provisional. Only the server's settlement can complete a purchase.
const intervals = [1500, 2000, 3000, 6000, 10000];
export function nextPollDelay(attempt, retryAfterMs, tracked=true) {
  const base = tracked ? intervals[Math.min(attempt, intervals.length - 1)] : 10000;
  const jitter = Math.round(base * (Math.random() * 0.3 - 0.15));
  return Math.max(1000, base + jitter, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
}

export function isTrackedPayment(result) {
  return ['pending','submitted','confirmed'].includes(result.state) &&
    !result.authorization && typeof result.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(result.txHash);
}

export function includedNotice(result) {
  if (result.included !== true || !isTrackedPayment(result) || result.state === 'confirmed') return '';
  return 'La red incluyó el pago. Falta la confirmación de seguridad. Puedes continuar usando la aplicación sin repetir el pago.';
}

// Both payment dialogs use the same read-only scheduler. The lock is shared
// with user actions. Tab focus cannot bypass a requested server cooldown.
export function observePayment({lock, tracked=true, read, onResult, onError, onBusy}) {
  let stopped=false, timer, attempt=0, retryAt=0;
  function schedule(retryAfter) {
    clearTimeout(timer);
    if (!stopped && !document.hidden) timer=setTimeout(check,nextPollDelay(attempt,retryAfter,tracked));
  }
  async function check() {
    if (stopped || document.hidden) return;
    clearTimeout(timer);
    const remaining=retryAt-Date.now();
    if (lock.current || remaining>0) { schedule(remaining); return; }
    lock.current=true;
    onBusy?.(true);
    attempt++;
    try {
      const result=await read();
      if (!stopped && onResult(result)!==false) schedule();
    } catch (error) {
      if (stopped) return;
      onError(error);
      if ([401,403,404].includes(error.status)) return;
      retryAt=Date.now()+(error.retryAfterMs||0);
      schedule(error.retryAfterMs);
    } finally {
      lock.current=false;
      if (!stopped) onBusy?.(false);
    }
  }
  document.addEventListener('visibilitychange',check);
  schedule();
  return ()=>{ stopped=true; clearTimeout(timer); document.removeEventListener('visibilitychange',check); };
}
