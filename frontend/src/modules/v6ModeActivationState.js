/**
 * frontend/src/modules/v6ModeActivationState.js
 *
 * Máquina de estados pura y testeable para referencias pendientes de `V6ModeActivation.jsx` (`CODEX-244`).
 *
 * Reglas de integridad (Zero-Trust / Fail-Closed):
 * 1. Una referencia legacy sin `scope` JAMÁS se elimina automáticamente sin consulta autorizada al servidor.
 * 2. Códigos HTTP genéricos (400, 404, 409, 503) o fallos de red JAMÁS borran evidencia local (`pending` intacto).
 * 3. Solo una respuesta estructurada y verificada del servidor puede:
 *    - Asociar una referencia legacy a la suite actual (`suiteMatches: true`, `resolution: 'active_current_suite'`).
 *    - Archivar con trazabilidad visible una referencia acreditada de una suite anterior (`resolution: 'superseded_suite'`, `suiteMatches: false`).
 *    - Limpiar exclusivamente la referencia ya confirmada en modo NORMAL (`state: 'confirmed'`, `mode: 'NORMAL'`).
 */

export const PENDING_STORAGE_KEY = 'winton_v6_demo_pending';
export const ARCHIVED_STORAGE_KEY = 'winton_v6_demo_archived';

export function readValidReference(storage, key = PENDING_STORAGE_KEY) {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.operationId === 'string' &&
      parsed.operationId.trim().length > 0 &&
      typeof parsed.txHash === 'string' &&
      parsed.txHash.trim().length > 0
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function deriveCandidateScope(candidate) {
  if (candidate?.contracts?.ProtocolModeController) {
    return String(candidate.contracts.ProtocolModeController).toLowerCase();
  }
  return null;
}

/**
 * Evalúa una referencia pendiente (legacy sin scope o con scope distinto) consultando al servidor
 * (`GET /api/admin/web3/v6-mode/operation/:operationId`).
 * Nunca elimina evidencia ante errores HTTP (400/404/409/503), red o respuestas ambiguas.
 */
export async function resolveStoredPendingReference({ pending, candidateScope, inspectOperation, storage }) {
  if (!pending || !candidateScope) {
    return { action: 'noop', pending, archived: null, message: '' };
  }
  // Si ya tiene scope coincidente con la suite actual, mantener bloqueada y recuperable
  if (pending.scope && pending.scope === candidateScope) {
    return { action: 'keep_current', pending, archived: null, message: '' };
  }

  let inspection;
  try {
    inspection = await inspectOperation(pending.operationId);
  } catch (err) {
    return {
      action: 'keep_on_error',
      pending,
      archived: null,
      message: `No se pudo comprobar el estado de la referencia ${pending.txHash} en el servidor; se conserva bloqueada para evitar doble firma. ${err?.message || ''}`.trim()
    };
  }

  if (!inspection || inspection.success !== true) {
    return {
      action: 'keep_on_error',
      pending,
      archived: null,
      message: `Respuesta no verificable del servidor para ${pending.txHash}; se conserva bloqueada.`
    };
  }

  // Caso 1: Confirmada por servidor -> exigir suiteMatches, txHash presente y coincidente,
  // y targetController acreditado; ante ausencia o discrepancia conservar evidencia (CODEX-245 P2)
  if (inspection.resolution === 'confirmed') {
    if (
      inspection.suiteMatches === true &&
      typeof inspection.txHash === 'string' &&
      inspection.txHash.trim().length > 0 &&
      inspection.txHash.toLowerCase() === pending.txHash.toLowerCase() &&
      typeof inspection.targetController === 'string' &&
      inspection.targetController.toLowerCase() === candidateScope.toLowerCase()
    ) {
      storage?.removeItem(PENDING_STORAGE_KEY);
      return {
        action: 'cleared_confirmed',
        pending: null,
        archived: null,
        message: `La activación ${pending.txHash} ya consta confirmada en el servidor.`
      };
    }
    return {
      action: 'keep_unverified',
      pending,
      archived: null,
      message: `El servidor reportó confirmación para ${pending.operationId}, pero el hash o contrato no coincide con la referencia local (${pending.txHash}); se conserva la evidencia para auditoría.`
    };
  }

  // Caso 2: Acreditada por servidor como suite anterior reemplazada -> archivar con trazabilidad y desbloquear suite actual
  if (inspection.resolution === 'superseded_suite' && inspection.suiteMatches === false) {
    const archived = {
      operationId: pending.operationId,
      txHash: pending.txHash,
      targetController: inspection.targetController || null,
      state: inspection.state || 'unknown',
      reason: 'superseded_suite',
      archivedAt: new Date().toISOString()
    };
    storage?.setItem(ARCHIVED_STORAGE_KEY, JSON.stringify(archived));
    storage?.removeItem(PENDING_STORAGE_KEY);
    return {
      action: 'archived_superseded',
      pending: null,
      archived,
      message: `Referencia ${pending.txHash} archivada con trazabilidad: corresponde a una configuración anterior (${inspection.targetController || 'despliegue previo'}).`
    };
  }

  // Caso 3: Referencia legacy que SÍ pertenece a la suite actual -> conservar exactamente mismo ID/hash y asociar scope
  if (inspection.suiteMatches === true) {
    const upgraded = { ...pending, scope: inspection.scope || candidateScope };
    storage?.setItem(PENDING_STORAGE_KEY, JSON.stringify(upgraded));
    return {
      action: 'scoped_current',
      pending: upgraded,
      archived: null,
      message: ''
    };
  }

  // Caso 4: not_found / ambiguous -> JAMÁS borrar evidencia automáticamente
  return {
    action: 'keep_unverified',
    pending,
    archived: null,
    message: inspection.message || `No se pudo acreditar el destino de ${pending.txHash}; se conserva para auditoría.`
  };
}

/**
 * Ejecuta el flujo completo de activación V6 (`CODEX-246`):
 * 1. Valida TODAS las precondiciones locales de billetera (red 11155420, propietario on-chain,
 *    contrato aún en modo 1 / PRELAUNCH_FROZEN) ANTES de llamar a `POST /prepare` para evitar
 *    crear filas `prepared` bloqueantes por red o cuenta equivocada.
 * 2. Tras `prepare()`, verifica `chainId`, `to`, `data`, `owner` y `operationId`.
 * 3. Tras `sendTransaction()`, persiste `pending` con `scope` en `sessionStorage` y concilia.
 * 4. Fail-closed: nunca invoca liberación automática ante envío incierto.
 */
export async function runV6Activation({
  candidate,
  candidateScope,
  expectedData,
  getAddressFn,
  walletClient,
  post,
  reconcile,
  storage,
  onStatus,
  onPending
}) {
  if (!walletClient) throw new Error('Conecta la billetera propietaria de Demo.');
  const controller = getAddressFn(candidate.contracts.ProtocolModeController);

  // 1. Prechequeos locales ANTES de llamar a POST /prepare (CODEX-246)
  const chainId = await walletClient.getChainId();
  if (String(chainId) !== '11155420') throw new Error('Selecciona Optimism Sepolia en la billetera.');
  const [signerAddress, onChainOwner, currentMode] = await Promise.all([
    walletClient.getSignerAddress(),
    walletClient.getControllerOwner(controller),
    walletClient.getControllerMode(controller)
  ]);
  if (getAddressFn(onChainOwner) !== getAddressFn(signerAddress)) {
    throw new Error('La billetera conectada no es la propietaria verificada.');
  }
  if (BigInt(currentMode) !== 1n) {
    throw new Error('El contrato ya no está en Prelanzamiento congelado.');
  }

  // 2. Preparar operación durable en backend solo tras superar prechequeos locales
  const prepared = await post('prepare', {});
  if (String(prepared.chainId) !== '11155420' || getAddressFn(prepared.to) !== controller) {
    throw new Error('La red o el contrato no corresponden al candidato verificado.');
  }
  if (String(prepared.data).toLowerCase() !== String(expectedData).toLowerCase()) {
    throw new Error('La operación preparada no corresponde a la activación.');
  }
  if (!prepared.operationId) {
    throw new Error('Falta la referencia de la operación.');
  }
  if (getAddressFn(onChainOwner) !== getAddressFn(prepared.owner)) {
    throw new Error('La billetera conectada no es la propietaria verificada.');
  }

  // 3. Solicitar firma en billetera propietaria y registrar referencia inmediatamente al obtener hash
  onStatus?.('Confirma la operación en la billetera propietaria.');
  const tx = await walletClient.sendTransaction({ to: controller, data: expectedData, value: 0n });
  const sentHash = tx.hash;
  const reference = { operationId: prepared.operationId, txHash: sentHash, scope: candidateScope };
  onPending?.(reference);
  storage?.setItem(PENDING_STORAGE_KEY, JSON.stringify(reference));
  onStatus?.(`Transacción enviada: ${sentHash}. Verificando; no repitas la firma.`);
  await reconcile(reference);
  return reference;
}

/**
 * Procesa el resultado/error de `recover()` (`POST /api/admin/web3/v6-mode/confirm`).
 * Jamás borra evidencia ante 400, 404, 409 genérico, 503 o fallos de red.
 */
export function evaluateRecoverError({ error, pending, storage }) {
  if (error?.code === 'SUPERSEDED_SUITE' && error?.suiteMatches === false && pending) {
    const archived = {
      operationId: pending.operationId,
      txHash: pending.txHash,
      state: error.state || 'unknown',
      reason: 'superseded_suite',
      archivedAt: new Date().toISOString()
    };
    storage?.setItem(ARCHIVED_STORAGE_KEY, JSON.stringify(archived));
    storage?.removeItem(PENDING_STORAGE_KEY);
    return {
      pending: null,
      archived,
      message: `Referencia ${pending.txHash} archivada: pertenece a una configuración anterior reemplazada. ${error.message || ''}`.trim()
    };
  }
  return {
    pending,
    archived: null,
    message: `No se pudo confirmar ${pending?.txHash || ''}. No repitas la firma. ${error?.message || ''}`.trim()
  };
}
