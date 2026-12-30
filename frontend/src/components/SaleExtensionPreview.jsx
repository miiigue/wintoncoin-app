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
    {ordinary ? <button type="button" onClick={edit} style={{minHeight:'44px',touchAction:'manipulation'}}>Revisar comisión y plazo</button> : <button type="button" role="switch" aria-checked={accepted > 0} onClick={()=>accepted ? save(0) : edit()} style={{minHeight:'44px',touchAction:'manipulation'}}>
      Plazo de compromiso <span aria-hidden="true">{accepted ? 'Activado' : 'Desactivado'}</span>
    </button>}
    {ordinary && accepted===0 && <p role="status">Plazo estándar aceptado. Recibes {netBlue.replace('.',',')} BLUE netos (disponibles en {normalDays} días).</p>}
    {accepted > 0 && <>
      <p role="status">Tus BLUE estarán disponibles después de {accepted+normalDays} días. El comprador tendrá {accepted+normalDays} días para su compromiso RED.</p>
      <button type="button" onClick={edit} style={{minHeight:'44px',touchAction:'manipulation'}}>Revisar o cambiar plazo</button>
    </>}
    <dialog aria-labelledby={heading} ref={dialog}>
      <h2 id={heading}>Plazo de compromiso</h2>
      <p>{title || 'Tu venta'} · {grossBlue.replace('.',',')} BLUE</p>
      <label>Días adicionales
        <select value={days} onChange={event=>{setDays(Number(event.target.value));setConfirmed(false);}} style={{minHeight:'44px'}}>
          {periods.map(n=><option key={n} value={n}>{n ? n+' días' : 'Sin plazo extra'}</option>)}
        </select>
      </label>
      <div aria-live="polite" aria-atomic="true">
        <p><strong>Recibes:</strong> {netBlue.replace('.',',')} BLUE netos{option ? ` (comisión ${percent(quote.sellerFeeBps)})` : ''}</p>
        <p><strong>Disponibles después de:</strong> {days > 0 ? `${total} días (${days} de bloqueo + ${normalDays} de espera)` : `${normalDays} días`}</p>
        <p><strong>El comprador tendrá {total} días para su compromiso RED</strong>{option ? ` (total: ${option.buyerTotalRed.replace('.',',')} RED con comisiones)` : ''}</p>
      </div>
      <label style={{display:'flex',gap:'8px',alignItems:'flex-start',minHeight:'44px',cursor:'pointer'}}>
        <input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
        <span>{days ? `Acepto la comisión, el monto neto y que mis BLUE tendrán ${days} días de bloqueo (${total} días hasta poder venderlos).` : 'Acepto la comisión y el monto neto que recibiré.'}</span>
      </label>
      <footer>
        <button type="button" onClick={()=>dialog.current.close()} style={{minHeight:'44px',touchAction:'manipulation'}}>Cancelar</button>
        <button type="button" disabled={!confirmed} onClick={()=>save(days)} style={{minHeight:'44px',touchAction:'manipulation'}}>Guardar plazo</button>
      </footer>
    </dialog>
  </section>;
}
