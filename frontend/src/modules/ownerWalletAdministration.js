import { BrowserProvider, getAddress, Interface, parseUnits, formatUnits } from 'ethers';
import { adminRequest } from './adminRequest.js';
import { confirmOwnerTransaction } from './ownerConfirmation.js';

const kycPrefix = 'admin:kyc:';
const profileAbi = new Interface(['function setProfile(address account, bool verified, uint128 newCreditLimit, uint8 level)']);

// Bind the amount shown to the operator to the exact transaction requested.
function reviewInitialLimit(input, prepared) {
  const limit = prepared.initialCreditLimit;
  const data = String(prepared.data || '').toLowerCase();
  if (limit == null && !data.startsWith(profileAbi.getFunction('setProfile').selector)) return null;
  let amount;
  let level;
  try {
    if (input.status !== true || typeof limit !== 'string' || !/^\d{1,9}(?:\.\d{1,6})?$/.test(limit) ||
        String(prepared.chainId) !== '11155420') throw new Error();
    const units = parseUnits(limit, 6);
    level = profileAbi.decodeFunctionData('setProfile', data).level;
    if (Number(level) !== prepared.initialCreditLevel || level > 6n || units > 100_000_000_000_000n ||
        profileAbi.encodeFunctionData('setProfile', [getAddress(input.walletAddress), true, units, level]) !== data) throw new Error();
    amount = formatUnits(units, 6).replace(/\.0$/, '').replace('.', ',');
  } catch {
    throw new Error('La operación no coincide con el KYC y el límite RED indicados. No se solicitó firma.');
  }
  if (!window.confirm(`¿Aprobar el KYC y asignar un límite inicial de ${amount} RED en una sola transacción?\nUsuario @${input.username.trim().replace(/^@/, '')} · Nivel ${level}\nBilletera ${input.walletAddress}\nEl límite no emite tokens ni genera compromisos.`)) {
    throw Object.assign(new Error('Cambio cancelado antes de solicitar firma.'), { code: 'REVIEW_CANCELLED' });
  }
  return amount;
}

export function clearResolvedKyc(result) {
  if (result.success || result.state === 'failed') {
    try { window.localStorage.removeItem(kycPrefix + result.operationId); window.sessionStorage.removeItem(kycPrefix + result.operationId); } catch { /* Keep the confirmed result visible. */ }
  }
}

async function prepare(body) {
  const { response, data } = await adminRequest('owner/prepare', {
    method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body)
  }, 'La preparación del cambio');
  if (!response.ok && response.status !== 202) throw new Error(data.message || `No se completó la solicitud (${response.status}).`);
  return data;
}

export async function administerContract(action, input, progress = () => {}) {
  if (!window.ethereum) throw new Error('Para cambiar el contrato, abre el panel en un navegador con la billetera administrativa.');
  if (action !== 'kyc') return prepareAndSend(action, input, progress);
  // Lock before preparation so a stale response cannot outlive a different tab's confirmation.
  const locks = window.navigator?.locks;
  if (!locks?.request) throw new Error('Este navegador no permite coordinar las pestañas de KYC. Usa un navegador compatible en una conexión segura.');
  return locks.request('admin:kyc:sign', { ifAvailable: true }, lock => {
    if (!lock) throw new Error('Otra pestaña está gestionando KYC. Revisa allí la solicitud antes de continuar.');
    return prepareAndSend(action, input, progress);
  });
}

async function prepareAndSend(action, input, progress) {
  progress('Preparando el cambio en el servidor…');
  const isKyc = action === 'kyc';
  const request = {...input, action, ...(isKyc ? {supportsInitialCredit:true} : {})};
  delete request.acceptedInitialCredit;
  let prepared = await prepare(request);
  if (!prepared.success) throw new Error(prepared.message || 'No se pudo preparar el cambio.');
  let initialLimit = null;
  if (prepared.preview === true) {
    const preview = prepared;
    if (!isKyc || preview.pending || preview.operationId || preview.initialCreditLimit == null ||
        !/^[1-9]\d*$/.test(String(preview.policyVersionId)) || !preview.owner || !preview.to) {
      throw new Error('Vista previa de KYC incompleta. No se solicitó firma.');
    }
    initialLimit = reviewInitialLimit(input, preview);
    progress('Comprobando que la política y el límite RED siguen vigentes…');
    const { data, to, owner, policyVersionId } = preview;
    prepared = await prepare({...request, acceptedInitialCredit:{data, to, owner, policyVersionId}});
    if (prepared.success !== true || prepared.preview ||
        ['data','to','owner','chainId','initialCreditLimit','initialCreditLevel','policyVersionId'].some(field => prepared[field] !== preview[field])) {
      throw new Error('Cambió la operación tras la revisión. Comprueba su estado antes de continuar. No se solicitó firma.');
    }
  }
  const operationId = prepared.operationId;
  const key = kycPrefix + operationId;
  if (prepared.pending) return {pending:true,operationId,txHash:prepared.txHash || (isKyc ? window.localStorage.getItem(key) : null),
    message:'Esta regla ya tiene una operación pendiente. Verifica su referencia sin repetir la firma.'};
  if (isKyc) {
    if (!operationId) throw new Error('Falta la referencia de KYC. No se solicitó firma.');
    const txHash = window.localStorage.getItem(key) ?? window.sessionStorage.getItem(key);
    if (txHash !== null) return {pending:true, operationId, txHash,
      message:'Comprueba la solicitud anterior en tu billetera. No repitas la firma.'};
  }
  if (isKyc && initialLimit === null) initialLimit = reviewInitialLimit(input, prepared);
  progress('Revisa la conexión y la red de tu billetera administrativa…');
  const wallet = new BrowserProvider(window.ethereum);
  const signer = await wallet.getSigner();
  const address = await signer.getAddress();
  if (getAddress(address) !== getAddress(prepared.owner)) throw new Error(`La billetera conectada no es la propietaria del contrato. Se requiere ${prepared.owner}.`);
  const network = await wallet.getNetwork();
  if (String(network.chainId) !== String(prepared.chainId)) throw new Error('Selecciona Optimism Sepolia en la billetera administrativa.');
  // Recheck after the asynchronous wallet connection, before asking for a signature.
  if (isKyc) {
    if (window.localStorage.getItem(key) !== null) throw new Error('Ya existe una solicitud de firma para esta referencia.');
    try { window.localStorage.setItem(key, ''); }
    catch { throw new Error('No se pudo conservar la referencia en el navegador. No se solicitó firma.'); }
  }
  progress('Abre tu billetera para confirmar o rechazar la solicitud. Si ya firmaste, espera el identificador sin repetir la firma.', { operationId, pending:true });
  let tx;
  try { tx = await signer.sendTransaction({to:prepared.to,data:prepared.data,value:0n}); }
  catch (error) {
    if (error.code === 4001 || error.code === 'ACTION_REJECTED') {
      if (isKyc) window.localStorage.removeItem(key);
      throw Object.assign(new Error('Firma rechazada en la billetera.'), { code: 'ACTION_REJECTED' });
    }
    throw new Error(`Envío sin verificar. Revisa la actividad de la billetera y no repitas la firma. Referencia: ${operationId}. ${error.shortMessage || error.message || ''}`);
  }
  if (isKyc) {
    try { window.localStorage.setItem(key, tx.hash); } catch { /* Still confirm the submitted transaction. */ }
  }
  const confirming = initialLimit !== null
    ? `KYC y límite de ${initialLimit} RED pendientes de confirmación. No repitas la firma.`
    : 'Transacción enviada. Verificando en blockchain sin volver a firmar…';
  progress(confirming, { operationId, txHash: tx.hash, pending:true });
  let result;
  for (let attempt=0;attempt<4;attempt++) {
    try {
      result = await confirmOwnerTransaction(prepared.operationId, tx.hash);
      if (isKyc) clearResolvedKyc(result);
      if (result.success && initialLimit !== null) return { ...result, confirmedInitialLimit: initialLimit };
      if (result.success || result.state==='failed' || result.state==='conflict') return result;
    } catch (error) {
      return {pending:true,operationId:prepared.operationId,txHash:tx.hash,
        message:`La billetera envió la transacción, pero el servidor aún no pudo verificarla: ${error.message}. Conserva este identificador y consulta el estado.`};
    }
    if (attempt < 3) await new Promise(resolve=>setTimeout(resolve,3000));
  }
  return {...result,pending:true,txHash:tx.hash,message:confirming};
}
