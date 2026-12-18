import React, { useId, useRef, useState } from 'react';
import './SaleExtensionPreview.css';

const choices = [30, 60, 90, 120, 150, 180];
const positive = value => typeof value === 'string' && /^\d{1,12}(?:\.\d{1,6})?$/.test(value) && /[1-9]/.test(value);

// Monetary figures come from the canonical quote, never from client-side fee calculations.
const percent = bps => (bps / 100).toLocaleString('es-AR', {maximumFractionDigits:2}) + ' %';
export default function SaleExtensionPreview({ quote, onChange }) {
  const { id, title, grossBlue, netBlue, normalDays } = quote || {};
  const valid = typeof id === 'string' && id.length > 0 && positive(grossBlue) &&
    positive(netBlue) &&
    BigInt(netBlue.replace('.','').padEnd(netBlue.split('.')[0].length+6,'0')) <= BigInt(grossBlue.replace('.','').padEnd(grossBlue.split('.')[0].length+6,'0')) &&
    Number.isSafeInteger(normalDays) && normalDays > 0 &&
    normalDays <= Number.MAX_SAFE_INTEGER - 180;
  if (!valid) return <p role="status">Para ofrecer un plazo ampliado necesitas una cotización vigente de la venta.</p>;
  return <Review key={JSON.stringify([id,title,grossBlue,netBlue,normalDays])}
    quote={quote} onChange={onChange} />;
}

function Review({quote, onChange}) {
  const { id, title, grossBlue, netBlue, normalDays } = quote;
  const heading = useId();
  const dialog = useRef(null);
  const [accepted,setAccepted] = useState(null);
  const notify = useRef(onChange);
  const selected = useRef(0);
  React.useLayoutEffect(()=>{notify.current=onChange;selected.current=accepted;});
  React.useLayoutEffect(()=>()=>{
    if (selected.current!==null) notify.current?.({quoteId:id,extensionDays:quote.options?.some(o=>o.extensionDays===0)?null:0});
  },[id]);
  const periods = quote.options?.map(option => option.extensionDays) ?? choices;
  const ordinary=periods.includes(0);
  const [days,setDays] = useState(periods[0]);
  const option = quote.options?.find(item => item.extensionDays === days);
  const [confirmed,setConfirmed] = useState(false);
  const total = days + normalDays;
  function edit() {
    setDays(accepted || periods[0]);
    setConfirmed(false);
    dialog.current.showModal();
  }
  function save(value) {
    if ((value || ordinary) && (!confirmed || !periods.includes(value))) return;
    setAccepted(value);
    dialog.current.close();
    onChange?.({ quoteId:id, extensionDays:value });
  }
  return <section className="sale-extension" aria-label="Plazo de compromiso">
    {ordinary ? <button type="button" onClick={edit}>Revisar comisión y plazo</button> : <button type="button" role="switch" aria-checked={accepted > 0} onClick={()=>accepted ? save(0) : edit()}>
      Plazo de compromiso <span aria-hidden="true">{accepted ? 'Activado' : 'Desactivado'}</span>
    </button>}
    {ordinary && accepted===0 && <p role="status">Venta ordinaria aceptada. Recibirás {netBlue.replace('.',',')} BLUE netos en parking.</p>}
    {accepted > 0 && <>
      <p role="status">Bloqueo total de tus BLUE durante {accepted} días. El compromiso RED del comprador vence a los {accepted+normalDays} días.</p>
      <button type="button" onClick={edit}>Revisar o cambiar plazo</button>
    </>}
    <dialog aria-labelledby={heading} ref={dialog}>
      <h2 id={heading}>Plazo de compromiso</h2>
      <p>{title || 'Tu venta'} · {grossBlue.replace('.',',')} BLUE</p>
      <label>Días adicionales
        <select value={days} onChange={event=>{setDays(Number(event.target.value));setConfirmed(false);}}>
          {periods.map(n=><option key={n} value={n}>{n ? n+' días' : 'Venta ordinaria'}</option>)}
        </select>
      </label>
      <div aria-live="polite" aria-atomic="true">
        {option && <>
          <p>Tu comisión por venta es del {percent(quote.sellerFeeBps)} sobre el precio publicado.
            Se destina a {quote.routeToReserve ? 'la reserva de liquidez' : 'Tesorería'}.</p>
          {days ? <p>El comprador asume {option.buyerTotalRed.replace('.',',')} RED, incluidos el {percent(quote.baseFeeBps)} de comisión
            ordinaria y el {percent(option.extraBps)} adicional por plazo. Ambas comisiones van a Tesorería.</p> :
            <p>El comprador cubrirá {option.buyerTotalRed.replace('.',',')} BLUE, incluida la comisión del {percent(quote.baseFeeBps)}. Los BLUE elegibles podrán reducir su compromiso.</p>}
          <p>Al completarse el pago se cobran las comisiones una sola vez. Amortizar antes no las reduce.</p>
        </>}
        <p>Desde la confirmación del pago recibirás <strong>{netBlue.replace('.',',')} BLUE netos</strong>.</p>
        {days>0 ? <ol>
          <li>Durante {days} días quedarán totalmente bloqueados. No podrás usarlos para pagar, amortizar compromisos ni venderlos.</li>
          <li>Al cumplirse {days} días entrarán en parking normal por {normalDays} días. Podrás usarlos para pagar según las reglas del protocolo.</li>
          <li>Al cumplirse {total} días finalizará el parking del saldo restante y vencerá el compromiso RED pendiente de esta compra.</li>
        </ol> : <p>Los BLUE entran en parking ordinario por {normalDays} días sin bloqueo adicional.</p>}
      </div>
      {days>0 && <><p>Durante el bloqueo, estos BLUE no cubrirán tus vencimientos. Deberás cubrir esos compromisos con otros BLUE en parking (no bloqueados por plazos de compromiso).</p>
      <p>Si el comprador amortiza antes, se mantienen las fechas acordadas. El comprador necesita capacidad RED libre por el total con su comisión.</p></>}
      <label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
        {days ? <>Entiendo que no podré usar esos BLUE durante los primeros {days} días.</> : 'Acepto la comisión y el importe neto de la venta ordinaria.'}</label>
      <footer>
        <button type="button" onClick={()=>dialog.current.close()}>Cancelar</button>
        <button type="button" disabled={!confirmed} onClick={()=>save(days)}>Aceptar plazo</button>
      </footer>
    </dialog>
  </section>;
}
