import React, { useRef, useState } from 'react';
import { administerContract } from '../../modules/ownerWalletAdministration.js';

export default function SalePolicy({ parameters, refresh, onOperation }) {
  const policy = parameters.salePolicy;
  // Nota: los valores de policy.* llegan desde salePolicy.js ya convertidos a porcentaje (%).
  const [form,setForm] = useState({
    value:String(Number(parameters.commissionRateBps)/100),seller:String(policy.sellerFeeBps),
    step:String(policy.stepBps),ceiling:String(policy.ceilingBps),cap:String(policy.capBps),route:policy.routeToReserve
  });
  const busy=useRef(false);
  const [waiting,setWaiting]=useState(false);
  const [notice,setNotice]=useState('');
  const stepNum=Number(form.step);
  const ceilingNum=Number(form.ceiling);
  const maxSurcharge=Number.isFinite(stepNum)&&Number.isFinite(ceilingNum)
    ? Math.min(6*stepNum,ceilingNum).toFixed(2)
    : '0.00';
  const pendingProposal=policy?.pending && policy.pending.eta ? policy.pending : null;
  const pendingEtaMs=pendingProposal?Number(pendingProposal.eta)*1000:NaN;
  const pendingEtaDate=Number.isFinite(pendingEtaMs)&&pendingEtaMs>0?new Date(pendingEtaMs):null;
  const pendingEtaLabel=pendingEtaDate&&!Number.isNaN(pendingEtaDate.getTime())?pendingEtaDate.toISOString():'fecha por confirmar';
  const field=(name,label,max,min=0)=><label style={{display:'grid',marginBottom:10}}>{label} (%)
    <input required type="number" min={min} max={max} step="0.01" value={form[name]}
      onChange={e=>setForm({...form,[name]:e.target.value})} />
  </label>;
  async function submit(event) {
    event.preventDefault();
    if(busy.current)return;
    const action=event.nativeEvent.submitter?.value;
    if(!action)return;
    const actionLabels={
      commission:`Proponer comisión general del pagador: ${form.value} %`,
      activateCommission:`Activar comisión general del pagador: ${form.value} % (requiere 48 h desde la propuesta)`,
      proposeSalePolicy:`Proponer condiciones de ventas a plazo: vendedor ${form.seller} %, adicional ${form.step} % cada 30d, tope ${form.ceiling} %, cupo ${form.cap} %, destino comisión vendedor: ${form.route?'Reserva de liquidez':'Tesorería'}`,
      activateSalePolicy:`Activar condiciones de ventas a plazo: vendedor ${form.seller} %, adicional ${form.step} % cada 30d, tope ${form.ceiling} %, cupo ${form.cap} %, destino comisión vendedor: ${form.route?'Reserva de liquidez':'Tesorería'}`
    };
    const summary=actionLabels[action]||`Ejecutar acción administrativa: ${action}`;
    if(typeof window!=='undefined' && !window.confirm(`Confirma antes de firmar con la billetera propietaria:\n\n${summary}\n\n¿Deseas continuar?`))return;
    busy.current=true;setWaiting(true);
    try{
      const result=await administerContract(action,form,setNotice);
      onOperation(result);
      setNotice(result.pending?'Pendiente de confirmación. Verifica la referencia antes de repetir.':
        result.success?(['commission','proposeSalePolicy'].includes(action)?
          'Propuesta confirmada. Revisa los valores y activa el cambio después de 48 horas.':'Cambio confirmado.'):
          'No se confirmó el cambio. Consulta el estado de la operación.');
      await refresh();
    }catch{setNotice('Revisa los valores, la propuesta pendiente y el plazo de 48 horas. Verifica la operación antes de repetir.');}
    finally{busy.current=false;setWaiting(false);}
  }
  const btnGroupStyle={display:'flex',flexWrap:'wrap',gap:10,marginTop:10};
  const btnStyle={minHeight:44,padding:'8px 14px'};
  return <section style={{padding:16,gridColumn:'1 / -1'}}>
    <h3>Comisiones y capacidad para ventas a plazo</h3>
    <p>Los cambios requieren propuesta y activación por separado. Espera 48 horas entre ambas firmas y vuelve a introducir los mismos valores para activar.</p>
    {pendingProposal && <p role="note">Propuesta pendiente detectada · Activación habilitada desde {pendingEtaLabel}.</p>}
    <form onSubmit={submit}><fieldset disabled={waiting}>
      <legend>Comisión general vigente del pagador · {Number(parameters.commissionRateBps)/100} %</legend>
      {field('value','Pagador',10)}
      <div style={btnGroupStyle}>
        <button style={btnStyle} value="commission">Proponer comisión general</button>
        <button style={btnStyle} value="activateCommission">Activar comisión general</button>
      </div>
    </fieldset></form>
    <form onSubmit={submit}><fieldset disabled={waiting}>
      <legend>Ventas con plazo adicional</legend>
      {field('seller','Vendedor',10)}
      {field('step','Adicional cada 30 días',20)}
      {field('ceiling','Máximo adicional',20)}
      {field('cap','Porcentaje del límite RED habilitado',100,0.01)}
      <label><input type="checkbox" checked={form.route} onChange={e=>setForm({...form,route:e.target.checked})}/>
        Destinar la comisión del vendedor a la reserva de liquidez</label>
      <p>La comisión del vendedor va a {form.route?'la reserva de liquidez':'Tesorería'} en ventas ordinarias y a plazo.
        Tesorería recibe siempre la comisión del comprador y el adicional por plazo. Se mantiene el bloqueo del plazo elegido.</p>
      <p>Con 180 días adicionales el comprador pagaría un recargo del {maxSurcharge} % sobre el precio, además de la comisión general.</p>
      <div style={btnGroupStyle}>
        <button style={btnStyle} value="proposeSalePolicy">Proponer condiciones</button>
        <button style={btnStyle} value="activateSalePolicy">Activar condiciones</button>
      </div>
    </fieldset></form>
    <p role="status">{notice}</p>
  </section>;
}
