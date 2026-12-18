'use strict';

module.exports=async function redDueReminderJob(pool){
    if(process.env.IS_DEMO_ENV!=='true'||process.env.WINTON_ENVIRONMENT_ID!=='demo')return;
    try{
        require('../services/demoEnvironmentGuard').assertDemoDatabase();
        const config=require('../services/v6ChainBridge').activeV6Config();
        if(config?.epoch!=='V6_DEMO'||config.chainId!=='11155420')return;
        const result=await require('../services/redDueReminders').tick(pool,{
            core:config.contracts.PaymentEngine.toLowerCase(),
            audit:wallet=>require('../services/web3BridgeService').getUserAuditDetailed(wallet,0,1,'safe')
        });
        if(result.failed)console.warn('[RED] Revisar avisos pendientes o sin confirmar.', result.failed);
        return result;
    }catch{
        console.warn('[RED] No fue posible comprobar los avisos de vencimiento de Demo.');
    }
};
