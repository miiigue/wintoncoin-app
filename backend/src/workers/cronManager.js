const onchainMaintenanceJob = require('./onchainMaintenanceJob');
const donationRefundJob = require('./donationRefundJob');
const stagingCleanupJob = require('./stagingCleanupJob');
const { executeBoosterPayments } = require('../services/boosterService');
const { processPendingBroadcasts } = require('../services/emailService');

// Intervalos
const CHAIN_MAINTENANCE_INTERVAL_MS = 60 * 1000;
const BOOSTER_PAYMENT_INTERVAL_MS = 60 * 1000;    // 1 minuto
const MAIL_WORKER_INTERVAL_MS = 30 * 1000;        // 30 segundos
const DONATION_REFUND_INTERVAL_MS = 5 * 60 * 1000; // 5 minutos — Reembolso de donaciones vencidas (Winton Solidario)
const STAGING_CLEANUP_INTERVAL_MS = 48 * 60 * 60 * 1000; // 48 horas — Purga de registros temporales expirados

/**
 * Inicia todos los procesos en segundo plano de la plataforma
 * @param {Object} pool - Pool de conexiones de PostgreSQL
 */
function startBackgroundJobs(pool) {
    console.log('[CRON MANAGER] Inicializando procesos en segundo plano...');
    const creditNotifications = async () => {
        try { await require('./creditNotificationJob')(pool); }
        finally { setTimeout(creditNotifications, 20000); }
    };
    setTimeout(creditNotifications, 20000);

    if (process.env.IS_DEMO_ENV === 'true' && process.env.WINTON_ENVIRONMENT_ID === 'demo') {
        const deliveries=async()=>{
            try{await require('../services/deliveryVerification').sweep(pool);}
            catch{console.warn('[delivery] Revisión diferida, sin modificar saldos');}
            finally{setTimeout(deliveries,5000);}
        };
        setTimeout(deliveries,5000);
        const sales=async()=>{
            try {await require('../services/saleReconciliation').sweep(pool);}
            catch {console.warn('[SALES] Conciliación pendiente de verificación');}
            finally {setTimeout(sales,20000);}
        };
        setTimeout(sales,20000);
        const reminders = async () => {
            let result;
            try { result = await require('./redDueReminderJob')(pool); }
            catch { console.warn('[RED] Error en bucle de recordatorios'); }
            finally { setTimeout(reminders, result?.claimed === 4 ? 1000 : 30000); }
        };
        setTimeout(reminders, 30000);
        const paymentNotifs = async () => {
            let result;
            try { result = await require('./paymentNotificationJob')(pool); }
            catch { console.warn('[PAYMENT-NOTIF-OUTBOX] Reintento en próximo ciclo'); }
            finally { setTimeout(paymentNotifs, result?.claimed === 10 ? 100 : 2000); }
        };
        setTimeout(paymentNotifs, 10000);
        const accountOpNotifs = async () => {
            let result;
            try { result = await require('./accountOperationNotificationJob')(pool); }
            catch { console.warn('[ACCT-NOTIF-OUTBOX] Reintento en próximo ciclo'); }
            finally { setTimeout(accountOpNotifs, result?.claimed === 10 ? 100 : 2000); }
        };
        setTimeout(accountOpNotifs, 12000);
        require('./walletPositionBackfillJob').startBackfillLoop(pool, {
            initialDelayMs: 15000,
            busyDelayMs: 1500,
            idleDelayMs: 30000,
            wakeDelayMs: 50
        });
    }

    // No SQL clock is allowed to release BLUE or settle RED.
    const maintenance = async () => {
        await onchainMaintenanceJob(pool);
        setTimeout(maintenance, CHAIN_MAINTENANCE_INTERVAL_MS);
    };
    setTimeout(maintenance, CHAIN_MAINTENANCE_INTERVAL_MS);

    // 3. Booster Payments
    setInterval(async () => {
        await executeBoosterPayments();
    }, BOOSTER_PAYMENT_INTERVAL_MS);

    // 4. Donation Refund (Winton Solidario — Reembolso de donaciones vencidas)
    // Busca donaciones 'on_hold' que hayan superado los días configurados
    // en app_settings.donation_escrow_expiration_days y las reembolsa
    // automáticamente al donante si no completó su KYC Web3.
    setInterval(() => {
        donationRefundJob(pool);
    }, DONATION_REFUND_INTERVAL_MS);

    // 5. Staging Cleanup (Purga periódica cada 48 horas de registros temporales en pending_verifications)
    stagingCleanupJob(pool); // Ejecución inicial al arrancar el servidor
    setInterval(() => {
        stagingCleanupJob(pool);
    }, STAGING_CLEANUP_INTERVAL_MS);

    // 6. Mail Worker (Procesamiento Batch)
    async function runMailWorker() {
        try {
            await processPendingBroadcasts(pool);
        } catch (err) {
            console.error("Error en Mail Worker:", err);
        } finally {
            setTimeout(runMailWorker, MAIL_WORKER_INTERVAL_MS);
        }
    }
    runMailWorker(); // Iniciar inmediatamente
    
    console.log('[CRON MANAGER] ✅ Todos los procesos en segundo plano iniciados.');
}

module.exports = startBackgroundJobs;
