import React, { useEffect, useState } from 'react';
import { BrowserProvider, Contract, Interface, getAddress } from 'ethers';
import { getApiUrl } from '../modules/config.js';
import {
  PENDING_STORAGE_KEY,
  ARCHIVED_STORAGE_KEY,
  readValidReference,
  deriveCandidateScope,
  resolveStoredPendingReference,
  evaluateRecoverError,
  runV6Activation
} from '../modules/v6ModeActivationState.js';

// The backend must explicitly advertise readiness after validating Demo,
// prelaunch policy, the pinned candidate and the owner. Absence fails closed.
export default function V6ModeActivation({ candidate, onVerified }) {
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(() => readValidReference(window.sessionStorage, PENDING_STORAGE_KEY));
  const [archived, setArchived] = useState(() => readValidReference(window.sessionStorage, ARCHIVED_STORAGE_KEY));
  const demo = ['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname);
  const candidateScope = deriveCandidateScope(candidate);
  const ready = demo && candidate?.configured === true && candidate?.mode === 'PRELAUNCH_FROZEN'
    && candidate?.activationReady === true && candidate?.chainId === '11155420';

  async function inspectOperationOnServer(operationId) {
    const response = await fetch(`${getApiUrl()}/api/admin/web3/v6-mode/operation/${encodeURIComponent(operationId)}`, {
      method: 'GET', credentials: 'include', cache: 'no-store'
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success !== true) {
      const err = new Error(result.message || 'No se pudo consultar la operación en el servidor.');
      err.status = response.status;
      err.code = result.code || null;
      err.state = result.state || null;
      throw err;
    }
    return result;
  }

  // Resolución autorizada en servidor para referencias legacy (sin scope) o de suite distinta.
  // Jamás borra una referencia sin verificación estructurada del backend (`CODEX-244`).
  useEffect(() => {
    if (!demo || !pending || !candidateScope) return;
    if (pending.scope && pending.scope === candidateScope) return;
    let cancelled = false;
    resolveStoredPendingReference({
      pending,
      candidateScope,
      inspectOperation: inspectOperationOnServer,
      storage: window.sessionStorage
    }).then((outcome) => {
      if (cancelled) return;
      if (outcome.pending !== pending) setPending(outcome.pending);
      if (outcome.archived) setArchived(outcome.archived);
      if (outcome.message) setMessage(outcome.message);
      if (outcome.action === 'cleared_confirmed') onVerified?.();
    });
    return () => { cancelled = true; };
  }, [demo, pending, candidateScope]);

  async function post(path, body) {
    const response = await fetch(`${getApiUrl()}/api/admin/web3/v6-mode/${path}`, {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (result.pending === true) return result;
    if (!response.ok || result.success !== true) {
      const err = new Error(result.message || 'No se pudo verificar la operación.');
      err.status = response.status;
      err.code = result.code || null;
      err.state = result.state || null;
      if (typeof result.suiteMatches === 'boolean') err.suiteMatches = result.suiteMatches;
      throw err;
    }
    return result;
  }
  async function reconcile(reference) {
    const result = await post('confirm', {operationId: reference.operationId, txHash: reference.txHash});
    if (result.pending === true) throw new Error('La operación sigue pendiente de confirmación.');
    if (result.state !== 'confirmed' || result.mode !== 'NORMAL') throw new Error('La operación aún no está confirmada como activa.');
    window.sessionStorage.removeItem(PENDING_STORAGE_KEY); setPending(null);
    setMessage(`Activación verificada en Demo. Transacción: ${reference.txHash}`);
    setConfirmation(''); onVerified?.();
  }
  async function recover() {
    if (!demo || !pending || busy) return;
    setBusy(true);
    try { await reconcile(pending); }
    catch (error) {
      const outcome = evaluateRecoverError({ error, pending, storage: window.sessionStorage });
      setPending(outcome.pending);
      if (outcome.archived) setArchived(outcome.archived);
      setMessage(outcome.message);
    }
    finally { setBusy(false); }
  }
  async function activate() {
    if (!ready || busy || pending || confirmation !== 'ACTIVAR PROTOCOLO DEMO') return;
    setBusy(true); setMessage('Esperando respuesta de MetaMask (verifica que esté desbloqueado y en Optimism Sepolia)…');
    let sentHash;
    // Timeout defensivo con limpieza garantizada para evitar colgados si MetaMask está bloqueado.
    const withWalletTimeout = (promise, ms = 30000) => {
      let timerId;
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error('MetaMask no respondió a tiempo. Abre la extensión, desbloquéala y vuelve a intentarlo.')), ms);
      });
      return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
    };
    try {
      const expectedData = new Interface(['function setMode(uint8)']).encodeFunctionData('setMode', [0]);
      const walletClient = window.ethereum ? (() => {
        const provider = new BrowserProvider(window.ethereum);
        let cachedSigner = null;
        const getSigner = async () => {
          if (!cachedSigner) cachedSigner = await withWalletTimeout(provider.getSigner());
          return cachedSigner;
        };
        return {
          getChainId: async () => (await withWalletTimeout(provider.getNetwork())).chainId,
          getSignerAddress: async () => (await getSigner()).getAddress(),
          getControllerOwner: async (addr) => withWalletTimeout(new Contract(addr, ['function owner() view returns(address)'], provider).owner()),
          getControllerMode: async (addr) => withWalletTimeout(new Contract(addr, ['function mode() view returns(uint8)'], provider).mode()),
          sendTransaction: async (txReq) => (await getSigner()).sendTransaction(txReq)
        };
      })() : null;

      await runV6Activation({
        candidate,
        candidateScope,
        expectedData,
        getAddressFn: getAddress,
        walletClient,
        post,
        reconcile,
        storage: window.sessionStorage,
        onStatus: setMessage,
        onPending: (ref) => {
          sentHash = ref.txHash;
          setPending(ref);
        }
      });
    } catch (error) {
      setMessage(sentHash ? `No se pudo confirmar ${sentHash}. No repitas la firma; consulta su estado. ${error.message}` : error.message);
    } finally { setBusy(false); }
  }
  if (!demo) return null;
  if (candidate?.mode === 'NORMAL') {
    return <section aria-label="Activación del protocolo en Demo" style={{ padding: '1rem', backgroundColor: '#064e3b', borderRadius: '0.5rem', color: '#ecfdf5', marginTop: '0.75rem', border: '1px solid #059669' }}>
      <h3 style={{ margin: '0 0 0.5rem 0', color: '#34d399' }}>✓ Protocolo activo en Demo</h3>
      <p style={{ margin: 0 }}>El protocolo está confirmado y operando en modo <strong>NORMAL</strong> en Optimism Sepolia.</p>
      {pending && <p style={{ marginTop: '0.5rem', fontSize: '0.875rem' }}>
        Transacción registrada: <code>{pending.txHash}</code>. <button type="button" disabled={busy} onClick={recover} style={{ marginLeft: '0.5rem', padding: '0.25rem 0.5rem', cursor: 'pointer' }}>Conciliar estado local</button>
      </p>}
      {message && <p role="status" aria-live="polite" style={{ marginTop: '0.5rem', fontSize: '0.875rem' }}>{message}</p>}
    </section>;
  }
  return <section aria-label="Activación del protocolo en Demo">
    <h3>Activación del protocolo en Demo</h3>
    <p>Mantén Prelanzamiento encendido durante la firma. Espera la confirmación en blockchain antes de cambiar el switch.</p>
    {!ready && <p>{candidate?.activationMessage || 'La activación está pendiente de verificación.'}</p>}
    <label>Escribe ACTIVAR PROTOCOLO DEMO para confirmar
      <input value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={!ready || busy || !!pending} />
    </label>
    <button type="button" onClick={activate} disabled={!ready || busy || !!pending || confirmation !== 'ACTIVAR PROTOCOLO DEMO'}>Preparar activación</button>
    {pending && <p>Operación pendiente: {pending.txHash}. <button type="button" disabled={busy} onClick={recover}>Consultar confirmación</button></p>}
    {archived && <p style={{ fontSize: '0.8rem', opacity: 0.85 }}>Referencia archivada de suite anterior: <code>{archived.txHash}</code> (ID: <code>{archived.operationId}</code>, estado: {archived.state || 'registrado'}).</p>}
    {message && <p role="status" aria-live="polite">{message}</p>}
  </section>;
}
