import React, { useEffect, useRef, useState } from 'react';
import { adminRequest } from '../../modules/adminRequest.js';
import styles from '../../pages/AdminWeb3Panel.module.css';

const amounts = [
  ['rapidLimit', 'Rápida hasta (BLUE)'],
  ['safeLimit', 'Segura hasta (BLUE)'],
  ['buyerLimit', 'Máximo rápido pendiente por comprador (BLUE)'],
  ['globalLimit', 'Máximo rápido pendiente entre todos los compradores (BLUE)']
];
const switches = [
  ['enabled', 'Permitir entregas rápidas'],
  ['requireDualRpc', 'Exigir coincidencia de dos proveedores de la red'],
  ['allowUnfunded', 'Aceptar riesgo de entrega sin fondos reservados en Demo']
];
const steps = [
  ['review', 'Iniciar revisión'],
  ['contacted', 'Registrar que contacté al comprador'],
  ['verified', 'Registrar verificación del caso'],
  ['resolved', 'Cerrar reclamo sin realizar un pago']
];

function units(value) {
  if (typeof value !== 'string' || !/^\d{1,24}(\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

function statusFor(saved, dual, exposure) {
  if (!saved.enabled) return 'Inactivas por configuración.';
  if (!saved.allowUnfunded) return 'Inactivas mientras no exista un fondo de respaldo.';
  if (units(exposure) === null || units(saved.globalLimit) === null) return 'Exposición sin verificar. Actualiza el panel.';
  if (units(exposure) >= units(saved.globalLimit)) return 'Cupo global agotado. Las nuevas entregas requieren confirmación.';
  if (saved.requireDualRpc && dual !== 'match') return 'Doble consulta sin verificar. Cada pago requiere dos respuestas coincidentes.';
  return 'Habilitadas. Cada pago requiere su propia validación y cupo disponible.';
}

function Claim({ item, busy, canEdit, submit }) {
  const [reason, setReason] = useState('');
  const prior = steps.findIndex(([action]) => action === item.reviewAction);
  const next = item.reviewAction && prior === -1 ? null : steps[prior + 1];
  return <details style={{ padding: '12px 0', overflowWrap: 'anywhere' }}>
    <summary style={{ minHeight: 44, touchAction: 'manipulation' }}>Comprador #{item.buyerId} · Vendedor #{item.sellerId} · {item.net} BLUE netos</summary>
    <p>Operación {item.operationId} · Venta de {item.gross} BLUE</p>
    <p>Motivo registrado · {item.reason}</p>
    <p>Seguimiento · {['En revisión', 'Contacto registrado', 'Verificación registrada'][prior] || 'Pendiente'}</p>
    {item.reviewReason && <p>{item.reviewReason}</p>}
    {next && canEdit && <form onSubmit={e => {
      e.preventDefault();
      if (reason.trim().length >= 5) submit(item.operationId, next[0], reason.trim());
    }}>
      {next[0] === 'resolved' && <p>Cierra solo si verificaste la resolución. Se libera el cupo pendiente sin cobrar, compensar ni confirmar el pago.</p>}
      <label className={styles.formLabel}>Referencia o motivo de la gestión, sin datos sensibles
        <textarea className={styles.formInput} minLength={5} maxLength={400} value={reason}
          required disabled={busy} onChange={e => setReason(e.target.value)} />
      </label>
      <button className={styles.submitBtn} disabled={busy || reason.trim().length < 5}>{next[1]}</button>
    </form>}
  </details>;
}

export default function RapidDeliveryPanel() {
  const [policy, setPolicy] = useState(null);
  const [claims, setClaims] = useState([]);
  const [saved, setSaved] = useState(null);
  const [status, setStatus] = useState(null);
  const dual = status?.providerStatus;
  const canEdit = status?.canEdit === true;
  const dirty = saved && [...amounts, ...switches].some(([key]) => saved[key] !== policy[key]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef(false);

  async function request(path = '', body) {
    if (pending.current || (body && !canEdit)) return;
    pending.current = true;
    setBusy(true);
    setNotice('');
    try {
      const options = body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      } : {};
      const { response, data } = await adminRequest('rapid-delivery' + path, options, 'La solicitud', 15);
      if (!response.ok || data?.success !== true) {
        setStatus(null);
        setNotice(data?.message || 'No se pudo confirmar la operación. Actualiza antes de reintentar.');
        return;
      }
      if (!path || path === '/policy') {
        if (!data.policy || amounts.some(([k]) => units(data.policy[k]) === null) ||
            switches.some(([k]) => typeof data.policy[k] !== 'boolean') || !Number.isSafeInteger(data.policy.version)) throw Error();
        if (!path) {
          if (!Array.isArray(data.claims)) throw Error();
          setClaims(data.claims);
        } else setNotice('Política de Demo guardada.');
        setSaved(data.policy);
        setPolicy(data.policy);
      } else if (data.claim?.operationId && path === '/claims/' + data.claim.operationId && data.claim.reviewAction === body.action) {
        if (body.action === 'resolved') {
          if (data.claim.state !== 'resolved') throw Error();
          setClaims(rows => rows.filter(row => row.operationId !== data.claim.operationId));
          setNotice('Reclamo cerrado. Se liberó el cupo sin mover fondos.');
        } else {
          setClaims(rows => rows.map(row => row.operationId === data.claim.operationId ? { ...row, ...data.claim } : row));
          setNotice('Seguimiento registrado. Esta acción no envía mensajes ni mueve fondos.');
        }
      } else throw Error();
      setStatus({providerStatus:data.providerStatus, exposure:data.exposure, canEdit:data.canEdit});
    } catch {
      setStatus(null);
      setNotice('Sin confirmación. Actualiza para consultar el estado antes de volver a intentar.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  useEffect(() => { void request(); }, []);
  return <section aria-label="Entregas rápidas en Demo" className={styles.actionPanel} style={{gridColumn:'1 / -1'}}>
    <h3 className={styles.actionPanelTitle}>Entregas rápidas y reclamos · Demo</h3>
    <p className={styles.actionPanelDesc}>Los límites se aplican al precio de venta antes de comisiones. Al superar el máximo rápido o el cupo pendiente, se espera la confirmación segura. Por encima del límite seguro se espera la confirmación final de la red.</p>
    <button type="button" className={styles.submitBtn} disabled={busy || dirty} onClick={() => request()}>
      {busy ? 'Procesando…' : 'Actualizar política y reclamos'}
    </button>
    <p role="status">{notice}</p>
    {policy && <>
      <p><strong>Entregas rápidas en la última consulta · </strong>{status ? statusFor(saved, dual, status.exposure) : 'Sin verificar. Actualiza el panel.'}</p>
      <p>Exposición global pendiente · {units(status?.exposure) === null ? 'sin verificar' : status.exposure + ' BLUE'} de {saved.globalLimit} BLUE.</p>
      <p>Política guardada #{saved.version} · Rápida hasta {saved.rapidLimit} BLUE · Segura hasta {saved.safeLimit} BLUE · Por comprador {saved.buyerLimit} BLUE.</p>
      {!canEdit && <p>Consulta de solo lectura.</p>}
      {dirty && <p role="status">Cambios sin guardar. La política vigente sigue aplicándose. <button type="button" style={{ minHeight: 44, touchAction: 'manipulation' }} disabled={busy} onClick={() => setPolicy(saved)}>Descartar cambios</button></p>}
      <form onSubmit={e => { e.preventDefault(); if (dirty && canEdit && !busy) request('/policy', policy); }}>
        <p>Máximo configurable de 100 000 BLUE por límite individual y 1 000 000 BLUE para el global.</p>
        <div style={{display:'grid',gap:12,gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,210px),1fr))'}}>
          {amounts.map(([key, label]) => <label key={key} className={styles.formLabel}>{label}
            <input className={styles.formInput} inputMode="decimal" pattern="[0-9]+([.][0-9]{1,6})?"
              required disabled={busy || !canEdit} value={policy[key]} onChange={e => setPolicy({...policy, [key]:e.target.value.replace(',', '.')})}/>
          </label>)}
        </div>
        {switches.map(([key, label]) => <label key={key} style={{display:'block',padding:'10px 0',minHeight:44}}>
          <input type="checkbox" checked={policy[key] === true} disabled={busy || !canEdit}
            onChange={e => setPolicy({...policy, [key]:e.target.checked})}/> {label}
        </label>)}
        <p>Dos proveedores consultan el mismo pago para comprobar que el bloque y el resultado coincidan.
          {dual === 'match' ? ' Ambos coinciden en el bloque seguro consultado. Cada pago se verifica por separado.'
            : dual === 'mismatch' ? ' Los proveedores discrepan. Revisa la red antes de entregar.'
            : dual === 'missing' ? ' Faltan dos conexiones distintas para la consulta doble.'
            : ' Sin respuesta verificable de ambos proveedores. Actualiza para volver a comprobar.'}</p>
        <p style={{color:'#fcd34d'}}>{saved.allowUnfunded
          ? 'Demo permite la entrega anticipada bajo responsabilidad de la plataforma. No hay fondo de cobertura ni compensación automática. Las reversiones requieren revisión manual.'
          : 'Sin fondos de respaldo, la entrega debe esperar la confirmación de la red.'}</p>
        {canEdit && <button className={styles.submitBtn} disabled={busy || !dirty}>Guardar política de entrega</button>}
      </form>
      <h4>Reclamos de entregas rápidas</h4>
      <p>Verifica la operación antes de contactar personalmente al comprador. Registra el contacto solo después de realizarlo. Registrar gestiones no envía mensajes ni mueve fondos. El cierre libera el cupo de entrega rápida.</p>
      {claims.length === 0 && <p>No hay reclamos para mostrar.</p>}
      {claims.map(item => <Claim key={item.operationId + ':' + item.reviewAction} item={item} busy={busy} canEdit={canEdit}
        submit={(id,action,reason) => request('/claims/' + encodeURIComponent(id), {action,reason})}/>)}
    </>}
  </section>;
}
