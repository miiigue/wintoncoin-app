import React, {useState} from 'react';
import {adminRequest} from '../../modules/adminRequest.js';

const metrics=[
  ['free_blue','BLUE libres en billeteras'],['parking','BLUE en parking ordinario'],
  ['blocked','BLUE bloqueados por plazo'],['term_used','Cupo de plazo ocupado en RED'],
  ['top_pct','Mayor concentración individual del cupo usado (%)'],
  ['matured','RED vencidos'],['covered','RED cubiertos por FIFO'],['uncovered','RED vencidos sin cubrir'],
  ['reserved','USDT en garantía FIFO'],
  ...[7,30,60,90].map(d=>['due_'+d,'RED por vencer en '+d+' días'])
];
const fifo=[['waiting_usdt','USDT en órdenes de compra'],['offered_blue','BLUE ofrecidos'],
  ['mean_minutes','Antigüedad media de las compras abiertas (min)']];
function exact(x){
  if(x==null)return 'Sin datos';
  const [whole,decimal='']=String(x).split('.');
  const fraction=decimal.replace(/0+$/,'');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g,'.')+(fraction?','+fraction:'');
}
function Values({items,record}){
  return <dl style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(185px,100%),1fr))',gap:14}}>
    {items.map(([key,name])=><div key={key}><dt>{name}</dt>
      <dd style={{margin:0,fontSize:'1.15rem',overflowWrap:'anywhere'}}>{exact(record[key])}</dd></div>)}
  </dl>;
}
export default function DemoLiquidityPanel(){
  const [data,setData]=useState(null),[state,setState]=useState('idle');
  async function load(){
    setState('loading');setData(null);
    try{
      const {response,data:report}=await adminRequest('demo-liquidity',{},'La consulta de liquidez',15);
      if(!response.ok||!report.success||!report.wallets)throw Error();
      setData(report);setState('done');
    }catch{setState('failed');}
  }
  return <section style={{padding:16,border:'1px solid #475569',borderRadius:12,marginBottom:16}} aria-label="Liquidez de Demo">
    <h3>Liquidez y vencimientos</h3>
    <button type="button" disabled={state==='loading'} onClick={load}
      style={{padding:'10px 16px',background:'#1d4ed8',color:'white',borderRadius:8}}>
      {state==='loading'?'Consultando…':'Consultar indicadores de Demo'}</button>
    {state==='failed'&&<p role="alert">No se pudieron verificar los indicadores. Vuelve a consultar en unos minutos.</p>}
    {data&&<div aria-live="polite">
      <div style={{padding:14,borderRadius:10,marginTop:14,marginBottom:16,
        border:`1px solid ${data.globalParity?.available ? (data.globalParity.parityOk ? '#10b981' : '#ef4444') : '#f59e0b'}`,
        background:'rgba(15,23,42,0.72)'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:10}}>
          <strong>Paridad Global On-Chain (BLUE == RED)</strong>
          <span style={{fontSize:'0.82rem',fontWeight:600,padding:'3px 10px',borderRadius:999,
            color:data.globalParity?.available ? (data.globalParity.parityOk ? '#34d399' : '#f87171') : '#fbbf24',
            background:data.globalParity?.available ? (data.globalParity.parityOk ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)') : 'rgba(245,158,11,0.16)'}}>
            {data.globalParity?.available
              ? (data.globalParity.parityOk ? '✓ Paridad exacta 1:1' : `⚠ Discrepancia (${exact(data.globalParity.difference)})`)
              : 'Dato no disponible'}
          </span>
        </div>
        {data.globalParity?.available ? (
          <>
            <dl style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(170px,100%),1fr))',gap:12,margin:0}}>
              <div><dt>BLUE Total Supply</dt><dd style={{margin:0,fontSize:'1.15rem'}}>{exact(data.globalParity.blueTotalSupply)}</dd></div>
              <div><dt>RED Total Supply</dt><dd style={{margin:0,fontSize:'1.15rem'}}>{exact(data.globalParity.redTotalSupply)}</dd></div>
              <div><dt>BLUE en Tesorería</dt><dd style={{margin:0,fontSize:'1.15rem'}}>{data.globalParity.treasuryAvailable ? exact(data.globalParity.treasuryBlueBalance) : 'No disponible'}</dd></div>
              <div><dt>BLUE en Reserva</dt><dd style={{margin:0,fontSize:'1.15rem'}}>{data.globalParity.reserveAvailable ? exact(data.globalParity.reserveBlueBalance) : 'No disponible'}</dd></div>
            </dl>
            <p style={{margin:'10px 0 0',fontSize:'0.78rem',color:'#94a3b8',overflowWrap:'anywhere'}}>
              Bloque confirmado #{data.globalParity.blockNumber} · Hash {String(data.globalParity.blockHash||'').slice(0,14)}… · {new Date(data.globalParity.capturedAt).toLocaleString()}
            </p>
          </>
        ) : (
          <p style={{margin:0,fontSize:'0.86rem',color:'#cbd5e1'}}>No se pudo leer la paridad on-chain en este momento. No se muestran ceros ficticios.</p>
        )}
      </div>
      <p>Muestra operativa de {data.wallets.observed} billeteras en distintos bloques. {data.wallets.stale} con más de 15 minutos sin actualizar.
        Consulta del {new Date(data.wallets.captured_at).toLocaleString()}. Los plazos son acumulados y excluyen vencidos.</p>
      <Values items={metrics} record={data.wallets}/>
      <h4>Exchange FIFO</h4>
      {data.fifo?<><Values items={fifo} record={data.fifo}/><p>Bloque {data.fifo.cursor_block}. Las órdenes incluyen reservas. Evita sumar ambos importes.</p></>:
        <p>El índice de órdenes todavía no tiene una lectura reciente verificada.</p>}
      <p>Los indicadores sin datos requieren lecturas compatibles. Los BLUE libres pueden no estar a la venta.</p>
    </div>}
  </section>;
}
