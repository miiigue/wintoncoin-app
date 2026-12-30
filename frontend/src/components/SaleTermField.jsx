import React from 'react';
import { createRoot } from 'react-dom/client';
import SaleExtensionPreview from './SaleExtensionPreview.jsx';

const bps = n => Number.isInteger(n) && n >= 0 && n <= 10000;
const positive = n => typeof n === 'string' && /^\d{1,12}(?:\.\d{1,6})?$/.test(n) && /[1-9]/.test(n);
const units = value => {
  const [whole, fraction=''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6,'0'));
};
function validQuote(q, price) {
  return typeof q?.id === 'string' && q.id.trim() && q.normalDays === 30 &&
    Date.parse(q.expiresAt) > Date.now() && positive(q.grossBlue) && units(q.grossBlue) === units(price) &&
    positive(q.netBlue) && units(q.netBlue) <= units(price) && typeof q.routeToReserve === 'boolean' &&
    bps(q.sellerFeeBps) && bps(q.baseFeeBps) && Array.isArray(q.options) && q.options.length > 0 &&
    new Set(q.options.map(o=>o.extensionDays)).size === q.options.length &&
    q.options.every(o=>[0,30,60,90,120,150,180].includes(o.extensionDays) && bps(o.extraBps) &&
      (o.extensionDays!==0 || o.extraBps===0) &&
      positive(o.buyerTotalRed) && units(o.buyerTotalRed) >= units(price));
}

export function mountSaleTerms({host, title, price, api, authorUsername, sessionExpired, notice}) {
  const slot = document.createElement('div');
  host.appendChild(slot);
  const root = createRoot(slot);
  let generation=0, controller, timer, accepted, required=false, invalidated=false;
  const amount = () => price.value.trim().replace(',','.');
  const headline = () => title.value.trim();
  function refresh() {
    const revision=++generation;
    clearTimeout(timer);
    controller?.abort();
    if (accepted) invalidated=true;
    accepted=null;
    if (notice) notice.hidden=false;
    const gross=amount(), name=headline();
    function render(body) {
      if (revision!==generation) return;
      root.render(<React.Fragment key={revision}>
        {invalidated && <div role="alert" className="sale-extension">
          <p>El precio cambió. Elige un nuevo plazo o publica sin plazo extra.</p>
          <button type="button" onClick={()=>{invalidated=false;refresh();}} style={{minHeight:'44px',touchAction:'manipulation'}}>Publicar sin plazo extra</button>
        </div>}
        {body}
      </React.Fragment>);
    }
    render(null);
    if (!positive(gross) || !name) return;
    timer=setTimeout(async()=>{
      const token=localStorage.getItem('token');
      if(!token) return;
      controller=new AbortController();
      const current=controller;
      const timeout=setTimeout(()=>current.abort(),10000);
      try {
        const response=await fetch(api+'/api/publications/term-quote',{
          method:'POST',cache:'no-store',redirect:'error',signal:current.signal,
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
          body:JSON.stringify({blueSell:gross,authorUsername})
        });
        if (revision!==generation || sessionExpired(response)) return;
        if (!response.ok) throw Error();
        const payload=await response.json();
        if (revision!==generation) return;
        if(payload.enabled===false){required=false;return;}
        const quote=payload.quote;
        if (payload.enabled!==true || !validQuote(quote,gross)) throw Error();
        required=quote.options.some(o=>o.extensionDays===0);
        const preview=<SaleExtensionPreview quote={{...quote,title:name}} onChange={choice=>{
          if(revision!==generation) return;
          invalidated=false;
          accepted=choice.extensionDays || (required && choice.extensionDays===0) ? {choice,quote,gross,name} : null;
          if (notice) notice.hidden=!!accepted;
          render(preview);
        }}/>;
        render(preview);
      } catch {
        render(<div className="sale-extension"><p role="status">No pudimos verificar los plazos de esta venta.</p>
          <button type="button" onClick={refresh} style={{minHeight:'44px',touchAction:'manipulation'}}>Consultar plazos</button></div>);
      } finally {clearTimeout(timeout);}
    },450);
  }
  title.addEventListener('input',refresh);
  price.addEventListener('input',refresh);
  refresh();
  return {
    refresh,
    read() {
      if (accepted && (amount()!==accepted.gross || headline()!==accepted.name ||
          !validQuote(accepted.quote,accepted.gross))) refresh();
      if (invalidated) throw Error('El precio cambió. Elige un nuevo plazo o confirma publicar sin plazo extra.');
      if(required&&!accepted)throw Error('Revisa y acepta el importe neto de tu venta antes de publicar.');
      return accepted?.choice;
    }
  };
}
