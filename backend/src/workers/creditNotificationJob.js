'use strict';
module.exports = async pool => {
    try { await require('../services/creditNotificationOutbox').tick(pool); }
    catch { console.warn('[CREDIT NOTIFICATIONS] Entrega pendiente; se conserva para reintento.'); }
};
