import React, { useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../modules/config.js';

export default function RedDuePreferences() {
  const [data, setData] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(null);
  const demo = ['demo.wintoncoin.com','www.demo.wintoncoin.com'].includes(window.location.hostname);
  async function refresh(save) {
    if (!demo || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const timer = setTimeout(() => controller.abort(), 12000);
    setBusy(true);
    setMessage('');
    try {
      const token = localStorage.getItem('token');
      const headers = token ? {Authorization:'Bearer '+token} : {};
      const response = await fetch(getApiUrl()+'/api/notifications/red-due', {
        credentials:'include', cache:'no-store', signal:controller.signal,
        headers:save ? {...headers,'Content-Type':'application/json'} : headers,
        method:save?'PUT':'GET',
        body:save ? JSON.stringify({version:data.version,push:data.push,email:data.email}) : undefined
      });
      if (!response.ok) throw Error();
      const fresh = await response.json();
      if (request.current !== controller) return;
      setData(fresh);
      if (save) setMessage('Preferencias guardadas.');
    } catch {
      if (request.current === controller) setMessage('No pudimos confirmar tus preferencias. Vuelve a consultarlas.');
    } finally {
      clearTimeout(timer);
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  }
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);
  if (!demo) return null;
  return <details onToggle={event => { if (event.currentTarget.open && !data) refresh(false); }}>
    <summary style={{padding:'1rem 0',cursor:'pointer'}}>Recordatorios de vencimiento RED</summary>
    {data && <>
      <p>{data.consent}</p>
      <p>Los avisos en la plataforma se mantienen. Para recibirlos en el dispositivo necesitas habilitar sus notificaciones.</p>
      {['push','email'].map(key => <label key={key} style={{display:'block',padding:'.75rem 0'}}>
        <input type="checkbox" disabled={busy} checked={data[key]} onChange={e=>{
          setData({...data,[key]:e.target.checked});setMessage('Cambios sin guardar.');
        }}/> {key==='push'?'Notificación del dispositivo':'Correo electrónico'}
        {!data.enabled[key] && ' · Envíos desactivados en Demo'}
      </label>)}
      <button type="button" disabled={busy} onClick={()=>refresh(true)}>Guardar preferencias</button>{' '}
    </>}
    <button type="button" disabled={busy} onClick={()=>refresh(false)}>Volver a consultar</button>
    <p role="status">{busy?'Consultando…':message}</p>
  </details>;
}
