'use strict';

const MAX_ATTEMPTS = 5;

/**
 * Registra en la misma transacción SQL de liquidación la intención de notificar
 * al receptor (prioridad) y al pagador por push y correo.
 * Idempotente: ON CONFLICT DO NOTHING evita duplicados ante reintentos o reinicios.
 */
async function enqueuePaymentNotifications(client, {
  operationKey,
  payerId,
  receiverId,
  payerReceipt,
  receiverReceipt
}, env = process.env) {
  if (!operationKey || !payerId || !receiverId) return 0;
  // Vincular origen fiable al encolar sin bloquear la transacción de liquidación si el entorno es inválido.
  let originEnvironment = 'unknown';
  try {
    originEnvironment = resolveReceiptEnvironment(env);
  } catch {
    originEnvironment = 'unknown';
  }
  const boundPayerReceipt = { ...payerReceipt, environment: originEnvironment };
  const boundReceiverReceipt = { ...receiverReceipt, environment: originEnvironment };
  const rows = [
    [operationKey, 'payment_received', receiverId, 'push', JSON.stringify({ reference: receiverReceipt.reference || null, environment: originEnvironment })],
    [operationKey, 'payment_received', receiverId, 'email', JSON.stringify(boundReceiverReceipt)],
    [operationKey, 'payment_sent', payerId, 'push', JSON.stringify({ reference: payerReceipt.reference || null, environment: originEnvironment })],
    [operationKey, 'payment_sent', payerId, 'email', JSON.stringify(boundPayerReceipt)]
  ];
  const res = await client.query(`
    INSERT INTO payment_notification_outbox
      (operation_key,event_type,recipient_user_id,channel,payload,device_id)
    SELECT $1, v.event_type,v.recipient,v.channel,v.payload,COALESCE(ps.id,0)
    FROM jsonb_to_recordset($2::jsonb) AS v(event_type text,recipient integer,channel text,payload jsonb)
    LEFT JOIN push_subscriptions ps ON v.channel='push' AND ps.user_id=v.recipient
    ON CONFLICT (operation_key,event_type,recipient_user_id,channel,device_id) DO NOTHING`,
    [operationKey,JSON.stringify(rows.map(([,event_type,recipient,channel,data])=>
      ({event_type,recipient,channel,payload:JSON.parse(data)})))]);
  return res.rowCount;
}

/**
 * Mensaje push discreto en pantalla bloqueada (CODEX-287):
 * sin importes, sin concepto y sin nombres de terceros.
 */
function buildDiscreetPush(eventType) {
  if (eventType === 'payment_received') {
    return {
      title: 'Nuevo cobro confirmado',
      body: 'Abre WintonCoin para ver tu comprobante.'
    };
  }
  return {
    title: 'Pago confirmado',
    body: 'Abre WintonCoin para ver tu comprobante.'
  };
}

/**
 * Determina de forma estricta (fail-closed) el entorno del servidor para los comprobantes por correo.
 * - 'demo': requiere IS_DEMO_ENV === 'true' exacto y WINTON_ENVIRONMENT_ID === 'demo'
 * - 'production': requiere IS_DEMO_ENV === 'false' exacto y WINTON_ENVIRONMENT_ID === 'production'
 * - Cualquier otro caso (ausente, 'TRUE', 'invalid' o contradictorio) lanza error.
 */
function resolveReceiptEnvironment(env = process.env) {
  const isDemoRaw = env?.IS_DEMO_ENV;
  const envId = String(env?.WINTON_ENVIRONMENT_ID || '').trim().toLowerCase();
  if (isDemoRaw === 'true' && envId === 'demo') return 'demo';
  if (isDemoRaw === 'false' && envId === 'production') return 'production';
  throw new Error('Entorno de comprobantes no configurado de forma válida o contradictorio.');
}

/**
 * Construye un correo de comprobante completo y profesional reutilizando sendTransactionEmail (DRY).
 * Nunca confunde BLUE con BLUE IOU ni promete 30 días fijos o disponibilidad inmediata.
 */
function buildReceiptEmail(toEmail, eventType, payload = {}, env = process.env) {
  const mode = resolveReceiptEnvironment(env);
  const isDemo = mode === 'demo';
  const details = isDemo ? [{ label: 'Entorno', value: 'DEMO · Operación de prueba' }] : [];
  if (payload.reference) details.push({ label: 'Referencia', value: String(payload.reference) });
  if (payload.concept) details.push({ label: 'Concepto', value: String(payload.concept).slice(0, 120) });
  if (payload.settledAt) {
    const dt = new Date(payload.settledAt);
    if (!Number.isNaN(dt.getTime())) {
      details.push({ label: 'Fecha de registro', value: dt.toLocaleString('es-ES', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })+' UTC' });
    }
  }

  if (eventType === 'payment_received') {
    if (payload.payer) details.push({ label: 'De', value: `@${String(payload.payer).replace(/^@/, '')}` });
    if (payload.amount) details.push({ label: 'Importe', value: `${payload.amount} BLUE` });
    if (payload.fee && Number(payload.fee) > 0) {
      details.push({ label: 'Comisión', value: `${payload.fee} BLUE` });
    }
    if (payload.netAmount) details.push({ label: 'Neto recibido', value: `${payload.netAmount} BLUE` });
    if (payload.amortizedBlue && Number(payload.amortizedBlue) > 0) {
      details.push({ label: 'Amortización aplicada', value: `${payload.amortizedBlue} BLUE` });
    }
    details.push({
      label: 'Disponibilidad',
      value: 'Según las reglas vigentes de tu operación'
    });
    return {
      toEmail,
      subject: isDemo
        ? '[DEMO] Comprobante de cobro confirmado — WintonCoin'
        : 'Comprobante de cobro confirmado — WintonCoin',
      title: isDemo ? 'DEMO · Cobro de prueba confirmado' : 'Cobro confirmado',
      message: isDemo
        ? 'Operación de prueba en WintonCoin Demo. Los importes son ficticios y no tienen valor monetario.'
        : 'Tu cobro quedó confirmado y registrado en WintonCoin.',
      amount: `${payload.netAmount || payload.amount || '0'} BLUE`,
      details
    };
  }

  if (payload.recipient) details.push({ label: 'Para', value: `@${String(payload.recipient).replace(/^@/, '')}` });
  if (payload.amount) {
    details.push({ label: 'Importe sin comisión', value: `${payload.amount} BLUE` });
  }
  if (payload.fee && Number(payload.fee) > 0) {
    details.push({ label: 'Comisión', value: `${payload.fee} BLUE` });
  }
  if (payload.total) {
    details.push({ label: 'Total de la operación', value: `${payload.total} BLUE` });
  }
  if (payload.blueUsed && Number(payload.blueUsed) > 0) {
    details.push({ label: 'BLUE utilizado', value: `${payload.blueUsed} BLUE` });
  }
  if (payload.redAssumed && Number(payload.redAssumed) > 0) {
    details.push({ label: 'Compromiso RED nuevo', value: `${payload.redAssumed} RED` });
    if (Number.isFinite(Number(payload.durationDays)) && Number(payload.durationDays) > 0) {
      details.push({ label: 'Plazo del compromiso', value: `${payload.durationDays} días desde confirmación` });
    }
  }
  if (payload.amortizedBlue && Number(payload.amortizedBlue) > 0) {
    details.push({ label: 'Amortización aplicada', value: `${payload.amortizedBlue} BLUE` });
  }
  return {
    toEmail,
    subject: isDemo
      ? '[DEMO] Comprobante de pago confirmado — WintonCoin'
      : 'Comprobante de pago confirmado — WintonCoin',
    title: isDemo ? 'DEMO · Pago de prueba confirmado' : 'Pago confirmado',
    message: isDemo
      ? 'Operación de prueba en WintonCoin Demo. Los importes son ficticios y no tienen valor monetario.'
      : 'Tu pago quedó confirmado y registrado en WintonCoin.',
    amount: `${payload.total || payload.amount || '0'} BLUE`,
    details
  };
}

// Los rechazos explícitos se distinguen de respuestas perdidas.
function outcome(result, channel) {
  if (result?.simulated) return 'simulated';
  if (result?.skipped || [404,410].includes(result?.statusCode)) return 'skipped';
  if (result?.statusCode === 429) return 'pending';
  if (result?.error || result?.failed) return 'uncertain';
  if (channel === 'email') return result?.accepted === true ? 'sent' : 'uncertain';
  if (result?.sent === 1 && result.failed === 0) return 'sent';
  return result?.sent === 0 && result.failed === 0 ? 'skipped' : 'uncertain';
}

async function deliver(pool,row,options) {
  // Validación común de entorno y origen ANTES de despachar por cualquier canal (push o email).
  const env = options.env || process.env;
  let serverMode;
  try {
    serverMode = resolveReceiptEnvironment(env);
  } catch {
    // Entorno inválido o contradictorio: no despachar ni push ni correo ambiguo.
    return 'failed';
  }
  const originEnv = typeof row.payload?.environment === 'string'
    ? row.payload.environment.trim().toLowerCase()
    : null;
  if (!originEnv || originEnv !== serverMode) {
    // Registro legado sin origen verificable o discrepancia de entorno: nunca enviar por ningún canal.
    return 'failed';
  }
  if (row.channel === 'push') {
    if (!Number(row.device_id)) return 'skipped';
    const push = options.sendPush || require('./notificationService').sendNotificationToUser;
    const result = await push(row.recipient_user_id,buildDiscreetPush(row.event_type),'TRANSACTIONAL',row.device_id);
    return outcome(result,'push');
  }
  const user = await pool.query("SELECT email FROM users WHERE id=$1 AND account_status='active'",[row.recipient_user_id]);
  const email = user.rows[0]?.email;
  if (!email) return 'skipped';
  const send = options.sendEmail || require('./emailService').sendTransactionEmail;
  const message = buildReceiptEmail(email,row.event_type,row.payload,env);
  return outcome(await send({...message,paymentReceipt:true}),'email');
}

// Un intento vencido que pudo alcanzar al proveedor requiere conciliación.
// El contador de intentos identifica al propietario de cada reserva.
async function dispatchBatch(pool,options={}) {
  const limit = Number.isInteger(options.limit) && options.limit>0 ? Math.min(options.limit,50) : 10;
  const recovered = await pool.query(`UPDATE payment_notification_outbox
     SET status='uncertain',locked_at=NULL,last_error='delivery_unknown'
     WHERE status='sending' AND locked_at < NOW()-INTERVAL '5 minutes'`);
  const {rows} = await pool.query(`WITH candidates AS (
      SELECT id FROM payment_notification_outbox
      WHERE (status='pending' AND next_attempt_at<=NOW())
         OR (status='processing' AND locked_at < NOW()-INTERVAL '5 minutes')
      ORDER BY next_attempt_at + CASE WHEN event_type='payment_received'
          THEN INTERVAL '0 seconds' ELSE INTERVAL '2 seconds' END,id
      LIMIT $1 FOR UPDATE SKIP LOCKED
    )
    UPDATE payment_notification_outbox o SET status='processing',locked_at=NOW(),attempts=attempts+1
    FROM candidates WHERE o.id=candidates.id RETURNING o.*`,[limit]);
  const stats={claimed:rows.length,sent:0,failed:0,pending:0,skipped:0,simulated:0,
    uncertain:recovered.rowCount,stale:0,oldestMs:0};
  const queue=rows.sort((a,b)=>a.event_type.localeCompare(b.event_type));
  async function processOne(row) {
    const key=[row.id,row.attempts];
    const owner=await pool.query(`UPDATE payment_notification_outbox SET status='sending',locked_at=NOW()
      WHERE id=$1 AND attempts=$2 AND status='processing' RETURNING id`,key);
    if (!owner.rowCount) { stats.stale++; return; }
    let status;
    try {
      status=await deliver(pool,row,options);
    } catch(err) {
      status=err?.$metadata?.httpStatusCode===429 ? 'pending' : 'uncertain';
    }
    if(status==='pending' && row.attempts>=MAX_ATTEMPTS) status='failed';
    const delay=Math.min(3600,30*2**Math.min(row.attempts,7))+Math.floor(Math.random()*10);
    const saved=await pool.query(`UPDATE payment_notification_outbox SET status=$3,
      sent_at=CASE WHEN $3='sent' THEN NOW() END,locked_at=NULL,last_error=$4,
      next_attempt_at=NOW()+$5::integer*INTERVAL '1 second'
      WHERE id=$1 AND attempts=$2 AND status='sending'`,
      [...key,status,['pending','failed','uncertain'].includes(status)?status:null,delay]);
    if(saved.rowCount) stats[status]++;
    else stats.stale++;
  }
  await Promise.all(Array.from({length:Math.min(4,queue.length)},async()=>{
    while(queue.length) {
      const row=queue.shift();
      stats.oldestMs=Math.max(stats.oldestMs,Date.now()-new Date(row.created_at).getTime());
      try { await processOne(row); }
      catch { stats.uncertain++; } // La reserva vencida se concilia sin repetir el envío.
    }
  }));
  return stats;
}

module.exports={enqueuePaymentNotifications,buildDiscreetPush,buildReceiptEmail,resolveReceiptEnvironment,dispatchBatch,outcome};