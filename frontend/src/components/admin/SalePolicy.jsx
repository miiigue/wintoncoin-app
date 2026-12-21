import React, { useRef, useState } from 'react';
import { administerContract } from '../../modules/ownerWalletAdministration.js';
import styles from '../../pages/AdminWeb3Panel.module.css';

export default function SalePolicy({ parameters, refresh, onOperation }) {
  const policy = parameters.salePolicy;
  // Nota: los valores de policy.* llegan desde salePolicy.js ya convertidos a porcentaje (%).
  const [form, setForm] = useState({
    value: String(Number(parameters.commissionRateBps) / 100),
    seller: String(policy.sellerFeeBps),
    step: String(policy.stepBps),
    ceiling: String(policy.ceilingBps),
    cap: String(policy.capBps),
    route: policy.routeToReserve
  });
  const busy = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeType, setNoticeType] = useState('info');

  const stepNum = Number(form.step);
  const ceilingNum = Number(form.ceiling);
  const maxSurcharge = Number.isFinite(stepNum) && Number.isFinite(ceilingNum)
    ? Math.min(6 * stepNum, ceilingNum).toFixed(2)
    : '0.00';

  const ACTIVATION_WINDOW_SEC = 7 * 24 * 60 * 60;
  const blockTs = Number.isFinite(Number(policy?.blockTimestamp)) ? Number(policy.blockTimestamp) : null;
  const formatUnix = (sec) => {
    const ms = Number(sec) * 1000;
    const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : 'fecha por confirmar';
  };
  const evalWindow = (etaSec, expiresSec) => {
    const eta = Number(etaSec);
    if (!Number.isFinite(eta) || eta <= 0 || blockTs === null) return { state: 'none', canActivate: false };
    const exp = Number.isFinite(Number(expiresSec)) && Number(expiresSec) > 0 ? Number(expiresSec) : (eta + ACTIVATION_WINDOW_SEC);
    if (blockTs < eta) return { state: 'waiting', canActivate: false, etaLabel: formatUnix(eta), expLabel: formatUnix(exp) };
    if (blockTs > exp) return { state: 'expired', canActivate: false, etaLabel: formatUnix(eta), expLabel: formatUnix(exp) };
    return { state: 'ready', canActivate: true, etaLabel: formatUnix(eta), expLabel: formatUnix(exp) };
  };

  const pendingProposal = policy?.pending && Number(policy.pending.eta) > 0 ? policy.pending : null;
  const saleWindow = pendingProposal ? evalWindow(pendingProposal.eta, pendingProposal.expiresAt) : { state: 'none', canActivate: false };

  const pendingCommission = policy?.pendingCommission && Number(policy.pendingCommission.eta) > 0
    ? policy.pendingCommission
    : null;
  const commWindow = pendingCommission ? evalWindow(pendingCommission.eta, pendingCommission.expiresAt) : { state: 'none', canActivate: false };

  // Comparar valores editados con la propuesta pendiente verificada antes de habilitar la activación.
  const samePct = (a, b) => String(a).trim() !== '' && Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
  const saleMatchesPending = Boolean(
    pendingProposal
    && samePct(form.seller, pendingProposal.sellerFeeBps)
    && samePct(form.step, pendingProposal.stepBps)
    && samePct(form.ceiling, pendingProposal.ceilingBps)
    && samePct(form.cap, pendingProposal.capBps)
    && Boolean(form.route) === Boolean(pendingProposal.routeToReserve)
  );
  const commissionMatchesPending = Boolean(
    pendingCommission
    && pendingCommission.matchesActiveShape !== false
    && samePct(form.value, pendingCommission.feePct)
  );

  const sanitizeError = (error) => {
    const raw = String(error?.message || '').replace(/[\r\n]+/g, ' ').trim();
    if (!raw || raw.length > 180 || /stack|at\s+\w+\s*\(|0x[a-fA-F0-9]{64,}/.test(raw)) {
      return 'Revisa los valores, la propuesta pendiente, el plazo de 48 h, Modo Prelanzamiento y MetaMask.';
    }
    return raw;
  };

  const renderField = (name, label, max, min = 0) => (
    <div className={styles.formGroup}>
      <label className={styles.formLabel} htmlFor={`sale-policy-${name}`}>
        {label} (%)
      </label>
      <input
        id={`sale-policy-${name}`}
        className={styles.formInput}
        required
        type="number"
        min={min}
        max={max}
        step="0.01"
        disabled={waiting}
        value={form[name]}
        onChange={e => setForm({ ...form, [name]: e.target.value })}
      />
    </div>
  );

  async function submit(event) {
    event.preventDefault();
    if (busy.current) return;
    const action = event.nativeEvent.submitter?.value;
    if (!action) return;

    if (action === 'proposeSalePolicy' && pendingProposal && saleWindow.state !== 'expired') {
      setNoticeType('error');
      setNotice('Ya existe una propuesta pendiente vigente de ventas a plazo. Actívala o espera a que venza antes de proponer otra.');
      return;
    }
    if (action === 'commission' && pendingCommission) {
      setNoticeType('error');
      setNotice(commWindow.state === 'expired'
        ? 'La propuesta anterior de comisión general expiró. Cancélala primero con "Cancelar propuesta vencida" antes de proponer una nueva.'
        : 'Ya existe una propuesta pendiente de comisión general. Actívala o espera a que venza antes de proponer otra.');
      return;
    }
    if (action === 'cancelCommission' && commWindow.state !== 'expired') {
      setNoticeType('error');
      setNotice('Solo se puede cancelar una propuesta de comisión general cuando su ventana de 7 días haya expirado.');
      return;
    }
    if (action === 'activateSalePolicy') {
      if (!pendingProposal) {
        setNoticeType('error');
        setNotice('No hay una propuesta pendiente verificada de ventas a plazo para activar.');
        return;
      }
      if (saleWindow.state === 'waiting') {
        setNoticeType('error');
        setNotice(`La propuesta pendiente aún no cumple el plazo de 48 h (disponible desde ${saleWindow.etaLabel}).`);
        return;
      }
      if (saleWindow.state === 'expired') {
        setNoticeType('error');
        setNotice(`La ventana de activación (+7 días) expiró el ${saleWindow.expLabel}.`);
        return;
      }
      if (!saleWindow.canActivate || !saleMatchesPending) {
        setNoticeType('error');
        setNotice('Los valores del formulario no coinciden con la propuesta pendiente verificada en blockchain.');
        return;
      }
    }
    if (action === 'activateCommission') {
      if (!pendingCommission) {
        setNoticeType('error');
        setNotice('No hay una propuesta pendiente verificada de comisión general para activar.');
        return;
      }
      if (commWindow.state === 'waiting') {
        setNoticeType('error');
        setNotice(`La propuesta de comisión general aún no cumple el plazo de 48 h (disponible desde ${commWindow.etaLabel}).`);
        return;
      }
      if (commWindow.state === 'expired') {
        setNoticeType('error');
        setNotice(`La ventana de activación (+7 días) de comisión general expiró el ${commWindow.expLabel}.`);
        return;
      }
      if (!commWindow.canActivate || !commissionMatchesPending) {
        setNoticeType('error');
        setNotice(`El valor editado (${form.value} %) no coincide con la propuesta pendiente (${pendingCommission.feePct} %).`);
        return;
      }
    }

    const actionLabels = {
      commission: `Proponer comisión general del pagador: ${form.value} %`,
      activateCommission: `Activar comisión general del pagador: ${pendingCommission?.feePct ?? form.value} % (requiere 48 h desde la propuesta)`,
      cancelCommission: `Cancelar propuesta vencida de comisión general (${pendingCommission?.feePct ?? form.value} %) conservando la comisión vigente (${Number(parameters.commissionRateBps) / 100} %)`,
      proposeSalePolicy: `${saleWindow.state === 'expired' ? 'Reemplazar propuesta vencida (reinicia 48 h)' : 'Proponer condiciones'} de ventas a plazo: vendedor ${form.seller} %, adicional ${form.step} % cada 30d, tope ${form.ceiling} %, cupo ${form.cap} %, destino comisión vendedor: ${form.route ? 'Reserva de liquidez' : 'Tesorería'}`,
      activateSalePolicy: `Activar condiciones de ventas a plazo: vendedor ${pendingProposal?.sellerFeeBps ?? form.seller} %, adicional ${pendingProposal?.stepBps ?? form.step} % cada 30d, tope ${pendingProposal?.ceilingBps ?? form.ceiling} %, cupo ${pendingProposal?.capBps ?? form.cap} %, destino comisión vendedor: ${(pendingProposal?.routeToReserve ?? form.route) ? 'Reserva de liquidez' : 'Tesorería'}`
    };
    const summary = actionLabels[action] || `Ejecutar acción administrativa: ${action}`;
    if (typeof window !== 'undefined' && !window.confirm(`Confirma antes de firmar con la billetera propietaria:\n\n${summary}\n\n¿Deseas continuar?`)) return;

    busy.current = true;
    setWaiting(true);
    setNoticeType('info');
    setNotice('Preparando firma con tu billetera propietaria (verifica que MetaMask esté desbloqueado)...');

    let confirmedResult = null;
    try {
      confirmedResult = await administerContract(action, form, setNotice);
      onOperation(confirmedResult);
      setNoticeType(confirmedResult.success ? 'success' : 'info');
      setNotice(
        confirmedResult.pending
          ? 'Pendiente de confirmación. Verifica la referencia antes de repetir.'
          : confirmedResult.success
            ? (['commission', 'proposeSalePolicy'].includes(action)
              ? 'Propuesta confirmada. Revisa los valores y activa el cambio después de 48 horas.'
              : 'Cambio confirmado en blockchain.')
            : 'No se confirmó el cambio. Consulta el estado de la operación.'
      );
    } catch (error) {
      setNoticeType('error');
      setNotice(`No se pudo completar la operación. ${sanitizeError(error)}`);
      busy.current = false;
      setWaiting(false);
      return;
    }

    // Separar cualquier fallo al refrescar la vista de una firma ya confirmada en blockchain.
    try {
      await refresh();
    } catch {
      if (confirmedResult?.success) {
        setNoticeType('info');
        setNotice('Cambio confirmado en blockchain. No se pudo refrescar la vista automáticamente; recarga la página sin volver a firmar.');
      }
    } finally {
      busy.current = false;
      setWaiting(false);
    }
  }

  const noticeBoxStyle = notice ? {
    marginTop: '1rem',
    padding: '0.75rem 1rem',
    borderRadius: '0.5rem',
    fontSize: '0.875rem',
    border: noticeType === 'error' ? '1px solid #ef4444' : noticeType === 'success' ? '1px solid #10b981' : '1px solid #3b82f6',
    backgroundColor: noticeType === 'error' ? 'rgba(239, 68, 68, 0.12)' : noticeType === 'success' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(59, 130, 246, 0.12)',
    color: '#f8fafc'
  } : null;

  return (
    <section className={styles.actionPanel} style={{ gridColumn: '1 / -1' }}>
      <h3 className={styles.actionPanelTitle}>⚙️ Comisiones y capacidad para ventas a plazo</h3>
      <p className={styles.actionPanelDesc}>
        Los cambios requieren <strong>propuesta</strong> y <strong>activación</strong> por separado con espera de 48 horas (timelock de seguridad).
        Vuelve a introducir los mismos valores para activar.
      </p>

      {pendingProposal && (
        <div role="note" style={{
          marginBottom: '1rem',
          padding: '0.75rem 1rem',
          borderRadius: '0.5rem',
          backgroundColor: 'rgba(245, 158, 11, 0.12)',
          border: '1px solid #f59e0b',
          color: '#fef3c7',
          fontSize: '0.875rem'
        }}>
          ⏳ Propuesta pendiente de ventas verificada: vendedor <strong>{pendingProposal.sellerFeeBps} %</strong>, adicional <strong>{pendingProposal.stepBps} %/30d</strong>, tope <strong>{pendingProposal.ceilingBps} %</strong>, cupo <strong>{pendingProposal.capBps} %</strong>, destino: <strong>{pendingProposal.routeToReserve ? 'Reserva de liquidez' : 'Tesorería'}</strong> · {saleWindow.state === 'ready' ? `Activación habilitada hasta ${saleWindow.expLabel}` : saleWindow.state === 'expired' ? `Ventana expirada (${saleWindow.expLabel})` : `Disponible desde ${saleWindow.etaLabel}`}.
        </div>
      )}
      {pendingCommission && (
        <div role="note" style={{
          marginBottom: '1rem',
          padding: '0.75rem 1rem',
          borderRadius: '0.5rem',
          backgroundColor: 'rgba(59, 130, 246, 0.12)',
          border: '1px solid #3b82f6',
          color: '#dbeafe',
          fontSize: '0.875rem'
        }}>
          ⏳ Propuesta pendiente de comisión general verificada: pagador <strong>{pendingCommission.feePct} %</strong> · {commWindow.state === 'ready' ? `Activación habilitada hasta ${commWindow.expLabel}` : commWindow.state === 'expired' ? `Ventana expirada (${commWindow.expLabel})` : `Disponible desde ${commWindow.etaLabel}`}.
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1.25rem' }}>
        {/* Tarjeta 1: Comisión general del pagador */}
        <form onSubmit={submit} style={{
          padding: '1rem',
          borderRadius: '0.625rem',
          backgroundColor: 'rgba(15, 23, 42, 0.65)',
          border: '1px solid rgba(148, 163, 184, 0.2)'
        }}>
          <h4 style={{ margin: '0 0 0.75rem 0', fontSize: '0.95rem', color: '#e2e8f0' }}>
            Comisión general vigente del pagador · {Number(parameters.commissionRateBps) / 100} %
          </h4>
          {renderField('value', 'Pagador', 10)}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.625rem', marginTop: '0.75rem' }}>
            <button
              type="submit"
              disabled={waiting || Boolean(pendingCommission)}
              className={styles.submitBtn}
              style={{ flex: '1 1 180px', minHeight: 44 }}
              value="commission"
              title={pendingCommission ? 'Ya existe una propuesta pendiente de comisión general' : 'Proponer nueva comisión general (inicia reloj de 48 h)'}
            >
              Proponer comisión general
            </button>
            <button
              type="submit"
              disabled={waiting || !commWindow.canActivate || !commissionMatchesPending}
              className={styles.submitBtn}
              style={{ flex: '1 1 180px', minHeight: 44 }}
              value="activateCommission"
              title={!pendingCommission ? 'No hay propuesta pendiente de comisión general' : commWindow.state === 'waiting' ? `Disponible desde ${commWindow.etaLabel}` : commWindow.state === 'expired' ? `Ventana expirada (${commWindow.expLabel})` : (!commissionMatchesPending ? 'El valor debe coincidir con la propuesta pendiente' : 'Activar comisión general propuesta')}
            >
              Activar comisión general
            </button>
            {commWindow.state === 'expired' && (
              <button
                type="submit"
                formNoValidate
                disabled={waiting}
                className={styles.submitBtn}
                style={{ flex: '1 1 180px', minHeight: 44, backgroundColor: '#b91c1c' }}
                value="cancelCommission"
                title="Cancela la propuesta vencida y conserva la comisión vigente"
              >
                Cancelar propuesta vencida
              </button>
            )}
          </div>
        </form>

        {/* Tarjeta 2: Condiciones de ventas con plazo adicional */}
        <form onSubmit={submit} style={{
          padding: '1rem',
          borderRadius: '0.625rem',
          backgroundColor: 'rgba(15, 23, 42, 0.65)',
          border: '1px solid rgba(148, 163, 184, 0.2)'
        }}>
          <h4 style={{ margin: '0 0 0.75rem 0', fontSize: '0.95rem', color: '#e2e8f0' }}>
            Ventas con plazo adicional
          </h4>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
            {renderField('seller', 'Vendedor', 10)}
            {renderField('step', 'Adicional cada 30 días', 20)}
            {renderField('ceiling', 'Máximo adicional', 20)}
            {renderField('cap', 'Límite RED habilitado', 100, 0.01)}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: '0.5rem 0', color: '#cbd5e1', fontSize: '0.875rem', cursor: 'pointer', minHeight: 44 }}>
            <input
              type="checkbox"
              disabled={waiting}
              checked={form.route}
              onChange={e => setForm({ ...form, route: e.target.checked })}
            />
            Destinar la comisión del vendedor a la reserva de liquidez
          </label>

          <p className={styles.actionPanelDesc} style={{ marginBottom: '0.5rem' }}>
            La comisión del vendedor va a <strong>{form.route ? 'la reserva de liquidez' : 'Tesorería'}</strong> en ventas ordinarias y a plazo.
            Tesorería recibe siempre la comisión del comprador y el adicional por plazo.
          </p>
          <p className={styles.actionPanelDesc} style={{ marginBottom: '0.75rem' }}>
            Con 180 días adicionales el comprador pagaría un recargo del <strong>{maxSurcharge} %</strong> sobre el precio, además de la comisión general.
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.625rem' }}>
            <button
              type="submit"
              disabled={waiting || (Boolean(pendingProposal) && saleWindow.state !== 'expired')}
              className={styles.submitBtn}
              style={{ flex: '1 1 180px', minHeight: 44 }}
              value="proposeSalePolicy"
              title={saleWindow.state === 'expired' ? 'Reemplaza la propuesta vencida reiniciando el plazo de 48 h (sin suspender ventas)' : (pendingProposal ? 'Ya existe una propuesta pendiente vigente' : 'Proponer nuevas condiciones (inicia reloj de 48 h)')}
            >
              {saleWindow.state === 'expired' ? 'Reemplazar propuesta vencida' : 'Proponer condiciones'}
            </button>
            <button
              type="submit"
              disabled={waiting || !saleWindow.canActivate || !saleMatchesPending}
              className={styles.submitBtn}
              style={{ flex: '1 1 180px', minHeight: 44 }}
              value="activateSalePolicy"
              title={!pendingProposal ? 'No hay propuesta pendiente de ventas a plazo' : saleWindow.state === 'waiting' ? `Disponible desde ${saleWindow.etaLabel}` : saleWindow.state === 'expired' ? `Ventana expirada (${saleWindow.expLabel})` : (!saleMatchesPending ? 'Los valores editados deben coincidir con la propuesta pendiente' : 'Activar condiciones propuestas')}
            >
              Activar condiciones
            </button>
          </div>
        </form>
      </div>

      {notice && <p role="status" style={noticeBoxStyle}>{notice}</p>}
    </section>
  );
}
