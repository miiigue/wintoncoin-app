'use strict';

const {randomUUID} = require('node:crypto');
const {VERSION,channels} = require('./redDuePreferences');

const DAY = 86400000;
function reminder(snapshot, wallet, due, now) {
    if(!snapshot?.success || snapshot.finality!=='safe' || snapshot.epoch!=='V6_DEMO' ||
        snapshot.chainId!=='11155420' || snapshot.wallet?.toLowerCase()!==wallet ||
        !/^0x[0-9a-f]{64}$/i.test(snapshot.blockHash)) throw Error('INVALID_SNAPSHOT');
    const lot=snapshot.debtLots?.[0];
    const time=due.getTime(), delta=time-now;
    if(!lot || lot.repaid!==false || lot.isOverdue!==false || Date.parse(lot.dueAt)!==time ||
        delta<=0 || delta>7*DAY) return null;
    if(!/^[1-9]\d{0,77}$/.test(lot.id) || !/^\d{1,72}(\.\d{1,6})?$/.test(lot.remainingAmount) ||
        !/[1-9]/.test(lot.remainingAmount)) throw Error('INVALID_LOT');
    const window=delta>3*DAY?7:delta>DAY?3:1;
    const next=window===1?null:new Date(time-(window===7?3:1)*DAY);
    const span=delta<=DAY?'24 horas':Math.ceil(delta/DAY)+' días';
    const date = due.toISOString().slice(0,19).replace('T',' ')+' UTC';
    const title='[Demo] Tu próximo compromiso RED vence en '+span+' o menos';
    const body='Vence el '+date+'. Saldo de ese lote al consultar: '+String(lot.remainingAmount).replace('.',',')+
        ' RED. Puedes amortizar desde tu billetera con BLUE disponibles o en parking sin bloqueo de plazo. '+
        'También puedes adquirir BLUE en el Exchange. Comprueba en tu billetera si tu reserva FIFO de USDT cubre el importe y las comisiones. '+
        'El saldo reservado sigue pendiente hasta el cruce y la quema. Un vencimiento sin cobertura puede reducir tu límite RED.';
    return {title,body,window,next,lotId:String(lot.id)};
}

// Leases cover reads only. Never hold a transaction during network calls.
async function claim(pool, core) {
    const {rows}=await pool.query(`WITH picked AS (
        SELECT chain_id,core_address,wallet_address FROM web3_maintenance_queue
        WHERE chain_id=11155420 AND core_address=$1 AND reminder_at<=now()
        ORDER BY reminder_at,wallet_address LIMIT 4 FOR UPDATE SKIP LOCKED)
      UPDATE web3_maintenance_queue q SET reminder_at=now()+interval '2 minutes',reminder_lease=$2
      FROM picked p WHERE (p.chain_id,p.core_address,p.wallet_address)=(q.chain_id,q.core_address,q.wallet_address)
      RETURNING q.wallet_address,q.due_at,q.reminder_lease`,[core,randomUUID()]);
    return rows;
}

async function record(pool,core,row,notice,hash) {
    const client=await pool.connect();
    try {
        await client.query('BEGIN');
        const updated=await client.query(`UPDATE web3_maintenance_queue SET reminder_at=$5,reminder_lease=NULL
            WHERE chain_id=11155420 AND core_address=$1 AND wallet_address=$2 AND due_at=$3 AND reminder_lease=$4
            RETURNING due_at>clock_timestamp() AS active`,
        [core,row.wallet_address,row.due_at,row.reminder_lease,notice?.next || null]);
        let job;
        if(notice && updated.rows[0]?.active){
            // A single row for each date window, even when several lots mature together.
            const result=await client.query(`WITH inserted AS (
               INSERT INTO red_due_reminders(chain_id,core_address,wallet_address,user_id,lot_id,due_at,window_days,block_hash)
               SELECT 11155420,$1,$2,u.id,$3,$4,$5,$6 FROM users u
               WHERE lower(u.web3_wallet_address)=$2 AND u.is_verified IS TRUE AND NOT EXISTS (
                   SELECT 1 FROM red_due_reminders r WHERE chain_id=11155420 AND core_address=$1
                   AND wallet_address=$2 AND created_at>now()-interval '20 hours')
               ON CONFLICT DO NOTHING RETURNING id,user_id)
               INSERT INTO notifications(recipient_username,message)
               SELECT u.username,$7 FROM inserted i JOIN users u ON u.id=i.user_id RETURNING recipient_username`,
            [core,row.wallet_address,notice.lotId,row.due_at,notice.window,hash,notice.title+'. '+notice.body]);
            if(result.rowCount===1) job=notice;
        }
        await client.query('COMMIT');
        return job;
    }catch(error){await client.query('ROLLBACK');throw error;}
    finally {client.release();}
}

async function push(user, notice, id) {
    const result=await require('./notificationService').sendNotificationToUser(user.id,{
        title:'[Demo] Recordatorio de WintonCoin',
        body:'Consulta el próximo vencimiento en tu billetera.',
        tag:'red-due-'+id,data:{url:'/wallet'}
    },'TRANSACTIONAL');
    if(result?.error || result?.failed || !Number.isInteger(result?.sent)) throw Error('PUSH_UNCONFIRMED');
    return result.sent>0?'accepted':'unsubscribed';
}

async function email(user, notice) {
    if(!process.env.SES_FROM_EMAIL || !process.env.AWS_REGION || !user.email) return 'unconfigured';
    // Standalone template with no external images, redirects or off-Demo URLs.
    await require('./emailService').sendCustomEmail(user.email,notice.title,
        '<!doctype html><html lang="es"><body><h2>'+notice.title+'</h2><p>'+notice.body+
        '</p><p>Puedes cambiar tus avisos en la billetera de Demo.</p></body></html>');
    return 'accepted';
}

// No external retries after a provider timeout or process crash. An unknown result
// must be reconciled before any resend. The in-app entry is already durable.
async function dispatch(pool,core,row,notice,channel,send){
    const col=channel==='push'?'push_status':'email_status';
    const opt=channel==='push'?'push':'email';
    const {rows:[user]}=await pool.query(`UPDATE red_due_reminders r SET ${col}='unknown'
        FROM users u JOIN red_due_preferences p ON p.user_id=u.id
        WHERE r.chain_id=11155420 AND r.core_address=$1 AND r.wallet_address=$2 AND r.due_at=$3
          AND r.window_days=$4 AND r.user_id=u.id AND lower(u.web3_wallet_address)=$2 AND u.is_verified IS TRUE
          AND r.due_at>now() AND p.version=$5 AND p.${opt}=TRUE AND r.${col}='disabled'
        RETURNING r.id AS reminder_id,u.id,u.email`,[core,row.wallet_address,row.due_at,notice.window,VERSION]);
    if(!user)return;
    const status=await send(user,notice,user.reminder_id);
    await pool.query(`UPDATE red_due_reminders SET ${col}=$1 WHERE id=$2`,[status,user.reminder_id]);
}

async function tick(pool,{core,audit,enabled=channels(),sendPush=push,sendEmail=email}) {
    const rows=await claim(pool,core);
    const stats={claimed:rows.length,created:0,failed:0};
    await Promise.all(rows.map(async row=>{
        try {
            const snapshot = row.due_at>Date.now()?await audit(row.wallet_address):null;
            const notice=snapshot?reminder(snapshot,row.wallet_address,row.due_at,Date.now()):null;
            if(!await record(pool,core,row,notice,snapshot?.blockHash))return;
            stats.created++;
            for(const [channel,send] of [['push',sendPush],['email',sendEmail]]){
                if(enabled[channel]) {
                    try{await dispatch(pool,core,row,notice,channel,send);}
                    catch{stats.failed++;}
                }
            }
        } catch {stats.failed++;} // lease expires and makes the read retryable
    }));
    return stats;
}
module.exports={reminder,tick};
