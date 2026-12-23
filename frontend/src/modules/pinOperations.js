import {getApiUrl} from './config.js';
let authorizeUI=null;
export function registerPinUI(handler) {authorizeUI=handler;return ()=>{if(authorizeUI===handler)authorizeUI=null;};}
export async function requestOperation(action,details={}) {
    if(!authorizeUI)throw new Error('La autorización está cargando. Intenta nuevamente.');
    return authorizeUI({action,...details});
}
function parseRetryAfterMs(headerValue){
    if(!headerValue)return null;
    const seconds=Number(headerValue);
    if(Number.isFinite(seconds)&&seconds>0)return Math.min(60000,Math.max(1000,Math.round(seconds*1000)));
    const dateMs=Date.parse(headerValue);
    if(Number.isFinite(dateMs)){
        const diff=dateMs-Date.now();
        if(diff>0)return Math.min(60000,Math.max(1000,diff));
    }
    return null;
}
export async function operationRequest(path,body) {
    const token=localStorage.getItem('token');
    const controller=new AbortController();
    const deadline=path==='/sponsorship-quota'?8000:path.startsWith('/marketplace/')&&path!=='/marketplace/terms'?(body?25000:15000):45000;
    const timer=setTimeout(()=>controller.abort(),deadline);
    try {
    const response=await fetch(`${getApiUrl()}/api/me/operations${path}`,{
        signal:controller.signal,method:body?'POST':'GET',credentials:'include',cache:'no-store',
        headers:{...(token?{Authorization:`Bearer ${token}`} : {}),...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{})
    });
    const data=await response.json();
    if(!response.ok){
        const retryAfterMs=[429,503].includes(response.status)?parseRetryAfterMs(response.headers?.get?.('Retry-After')):null;
        throw Object.assign(new Error(data.message||'No se pudo comprobar la operación.'),{status:response.status,...(retryAfterMs?{retryAfterMs}:{})});
    }
    return data;
    } catch(e) {
        if(e.name==='AbortError'&&path==='/sponsorship-quota')throw Object.assign(new Error('No pudimos comprobar tu cupo a tiempo. Vuelve a intentarlo.'),{uncertain:false});
        if(e.name==='AbortError')throw Object.assign(new Error(path==='/marketplace/terms'&&!body?'No pudimos consultar las condiciones del pago a tiempo. No se ha enviado un pago desde este resumen. Intenta nuevamente.':'El servicio tardó demasiado en responder. Consulta el estado de esta misma operación antes de volver a autorizar.'),{uncertain:Boolean(body)});
        throw e;
    } finally {clearTimeout(timer);}
}
