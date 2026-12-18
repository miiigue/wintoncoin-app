'use strict';

const { assertDemoDatabase } = require('./demoEnvironmentGuard');
const VERSION = 1;
const consent = 'Quiero recibir avisos de mi próximo compromiso RED a 7, 3 y 1 día del vencimiento por los canales elegidos. Puedo desactivarlos aquí. El aviso no realiza pagos.';

function channels(env=process.env) {
    return {push:env.DEMO_RED_REMINDER_PUSH==='true',email:env.DEMO_RED_REMINDER_EMAIL==='true'};
}

async function preferences(pool, req, audit, env=process.env) {
    const id = req.user.userId;
    const data = req.method==='PUT' ? req.body : null;
    if(req.method==='PUT' && (!data || data.version!==VERSION ||
        typeof data.push!=='boolean' || typeof data.email!=='boolean' ||
        Object.keys(data).some(k=>!['version','push','email'].includes(k)))) {
        throw Object.assign(new Error('INVALID_CONSENT'),{status:400});
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        if(data) {
            await client.query(`INSERT INTO red_due_preferences(user_id,push,email,version) VALUES($1,$2,$3,$4)
                ON CONFLICT(user_id) DO UPDATE SET push=EXCLUDED.push,email=EXCLUDED.email,
                version=EXCLUDED.version,updated_at=now()`,[id,data.push,data.email,VERSION]);
            const result=await audit(client,req,{eventType:'RED_DUE_PREFERENCES',actorId:id,
                category:'SECURITY',metadata:{...data,consent}});
            if(!result?.recorded) throw Error('AUDIT_REQUIRED');
        }
        const {rows:[row]}=await client.query(
            'SELECT push,email FROM red_due_preferences WHERE user_id=$1 AND version=$2',[id,VERSION]);
        await client.query('COMMIT');
        return {push:row?.push===true,email:row?.email===true,version:VERSION,consent,enabled:channels(env)};
    } catch(e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {client.release();}
}

function controller(pool) {
    return async(req,res)=>{
        res.set('Cache-Control','no-store');
        if(process.env.IS_DEMO_ENV!=='true'||process.env.WINTON_ENVIRONMENT_ID!=='demo')return res.sendStatus(404);
        try {
            assertDemoDatabase();
            if(req.method==='PUT' && (!req.is('application/json') ||
                !['https://demo.wintoncoin.com','https://www.demo.wintoncoin.com'].includes(req.get('origin')))) {
                return res.sendStatus(403);
            }
            return res.json(await preferences(pool,req,require('./auditService').logAuditEvent));
        } catch(e) {
            return res.status(e.status===400?400:503).json({error:'No se pudieron verificar tus preferencias de vencimientos.'});
        }
    };
}
module.exports={controller,preferences,channels,VERSION};
