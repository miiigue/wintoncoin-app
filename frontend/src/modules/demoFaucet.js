export const LAST_FAUCET = 'wc:faucet:last';

function faucetKey(body) {
  return 'wc:faucet:v6:' + body.walletAddress.toLowerCase() + ':' + Number(body.amount).toFixed(6);
}

export function prepareFaucet(body, browser = window) {
  if (!/^\d{1,4}(?:\.\d{1,6})?$/.test(body.amount) || Number(body.amount) <= 0 || Number(body.amount) > 5000) {
    throw new Error('Indica hasta 5000 USDT, con un máximo de seis decimales.');
  }
  const key = faucetKey(body);
  return {body, key, requestId: browser.localStorage.getItem(key)};
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function bodyDigest({username, userId, walletAddress, amount}, requestId) {
  const bytes = new TextEncoder().encode(JSON.stringify([username, userId, walletAddress, amount, requestId]));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,'0')).join('');
}

function unsigned(result) {
  if (!result?.data || result.data.txHash) return false;
  const {response, data} = result;
  return (response.status === 404 && !data.state && data.success === false) ||
    (response.status === 202 && data.state === 'prepared');
}

export async function submitFaucet(intent, {send, lookup, progress, browser = window, delay = wait, signal}) {
  const {body, key} = intent;
  if ((!key || intent.requestId != null) && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(intent.requestId)) {
    throw new Error('Introduce la referencia de solicitud (UUID), distinta del número de operación.');
  }
  if (!browser.navigator.locks) throw new Error('Abre el panel en un navegador actualizado con HTTPS para evitar duplicados.');
  return browser.navigator.locks.request(key || LAST_FAUCET, {ifAvailable:true}, async lock => {
    if (!lock) throw new Error('Ya hay una solicitud abierta para este importe.');
    const storage = browser.localStorage;
    // Another tab may have resolved the previous request while the dialog was open.
    if (key && storage.getItem(key) !== intent.requestId) {
      throw new Error('La referencia cambió en otra pestaña. Revisa el estado antes de continuar.');
    }
    const retry = intent.phase === 'retry';
    if (retry && !intent.requestId) throw new Error('Falta la referencia original.');
    const requestId = intent.requestId || browser.crypto.randomUUID();
    const digestKey = 'wc:faucet:body:' + requestId;
    const digest = key && body.username && body.userId ? await bodyDigest(body, requestId) : null;
    const original = () => digest && storage.getItem(digestKey) === digest && storage.getItem(key) === requestId;
    if (retry && (!intent.requestId || !intent.canRetry || intent.txHash || !original())) {
      throw new Error('No se pudo verificar la solicitud original. Consulta su estado.');
    }
    if (key) {
      if (!intent.requestId && digest) storage.setItem(digestKey, digest);
      storage.setItem(LAST_FAUCET, requestId);
      storage.setItem(key, requestId);
    }
    const details = {requestId, canRetry:false};
    const blockKey = 'wc:faucet:review:' + requestId;
    const canRetry = () => Boolean(original() && !storage.getItem(blockKey) && !intent.txHash && !details.txHash);
    const classify = ({response, data}, isPost) => {
      if (data?.txHash || ['pending','conflict','confirmed'].includes(data?.state)) storage.setItem(blockKey, '1');
      if (data?.walletAddress && data?.amount) {
        if (key && key !== faucetKey(data)) {
          storage.setItem(blockKey, '1');
          return {...details, phase:'conflict', message:'Los datos de la entrega no coinciden con esta referencia.'};
        }
        if (!key) details.body = {walletAddress:data.walletAddress, amount:data.amount};
      }
      if (response.status === 202 || response.status === 404) details.message = data?.message;
      if (data?.operationId) details.operationId = data.operationId;
      if (data?.txHash) details.txHash = data.txHash;
      const confirmed = response.status === 200 && data?.success === true &&
        (data.state === 'confirmed' || (isPost && data.state == null));
      const failed = response.status === 409 && data?.state === 'failed';
      if (isPost && retry && [400,401,403].includes(response.status)) {
        return {...details, phase:'failed', message:data?.message || 'Reintento rechazado. Se conserva la referencia original.'};
      }
      if (confirmed || failed || (isPost && [400,401,403].includes(response.status))) {
        storage.removeItem(digestKey);
        storage.removeItem(blockKey);
        const resolvedKey = key || (details.body && faucetKey(details.body));
        if (resolvedKey && storage.getItem(resolvedKey) === requestId) storage.removeItem(resolvedKey);
        return {...details, phase: confirmed ? 'confirmed' : 'failed', message: data?.message};
      }
      if (response.status === 409 && data?.state === 'conflict') {
        return {...details, phase:'conflict', message:data.message};
      }
      if ([401,403].includes(response.status)) {
        return {...details, phase:'pending', message:'Verifica tu sesión de administrador antes de volver a consultar.'};
      }
    };

    // Only a second explicit confirmation can authorize resubmission. Recheck under the lock.
    if (retry) {
      progress({...details, phase:'checking', attempt:1, total:1});
      const latest = await lookup(requestId).catch(() => null);
      signal?.throwIfAborted();
      const terminal = latest && classify(latest, false);
      if (terminal) return terminal;
      if (!unsigned(latest) || !canRetry()) return {...details, phase:'pending'};
    }
    if (!intent.requestId || retry) {
      progress({...details, phase:'sending'});
      const result = await send({...body, requestId}).catch(() => null);
      const terminal = result && classify(result, true);
      if (terminal) return terminal;
    }
    const delays = [0, 2000, 4000, 6000, 8000];
    let consecutiveUnsigned = 0;
    for (const [index, ms] of delays.entries()) {
      signal?.throwIfAborted();
      progress({...details, phase:'checking', attempt:index + 1, total:delays.length});
      if (ms) await delay(ms);
      signal?.throwIfAborted();
      const result = await lookup(requestId).catch(() => null);
      signal?.throwIfAborted();
      const terminal = result && classify(result, false);
      if (terminal) return terminal;
      consecutiveUnsigned = unsigned(result) ? consecutiveUnsigned + 1 : 0;
    }
    return {...details, phase:'pending', canRetry:consecutiveUnsigned >= 2 && canRetry()};
  });
}
