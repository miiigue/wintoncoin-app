import React, { useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../modules/config.js';

// Informational only. Never add these amounts to any spendable balance.
export default function IncomingPayments({ onChange }) {
  const [items, setItems] = useState([]);
  const update = useRef(onChange);
  update.current = onChange;
  useEffect(() => {
    if (!['demo.wintoncoin.com','www.demo.wintoncoin.com'].includes(window.location.hostname)) return;
    const token = localStorage.getItem('token');
    if (!token) return;
    const url = new URL('/api/me/operations/incoming-payments', getApiUrl());
    if (url.origin !== 'https://wintoncoin-backend-demo.onrender.com') return;
    let timer, controller, expiry, previous = '', delay = 2000;
    function stop() {
      clearTimeout(timer);
      clearTimeout(expiry);
      controller?.abort();
      setItems([]);
    }
    async function connect() {
      if (document.hidden || localStorage.getItem('token') !== token) return;
      controller = new AbortController();
      const {signal} = controller;
      const watchdog = () => {
        clearTimeout(expiry);
        expiry = setTimeout(() => {stop(); timer = setTimeout(connect, 3000);}, 25000);
      };
      watchdog();
      try {
        const res = await fetch(url, { headers: {Authorization:'Bearer '+token}, signal,
          cache:'no-store', redirect:'error' });
        if (signal.aborted) return;
        if ([401,403,404].includes(res.status)) {stop();return;}
        if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) throw Error();
        const reader = res.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const {done,value} = await reader.read();
          if (signal.aborted) return;
          if (done) break;
          if (localStorage.getItem('token') !== token) {stop();return;}
          watchdog();
          buffer += decoder.decode(value,{stream:true});
          const frames = buffer.split('\n\n');
          buffer = frames.pop();
          for (const frame of frames) {
            if (!frame.startsWith('data: ')) continue;
            const data = JSON.parse(frame.slice(6));
            if (!Array.isArray(data)) throw Error();
            delay = 2000;
            setItems(data);
            const ids = data.filter(item=>item.settled).map(item=>item.id).join(',');
            if (ids && previous !== ids) update.current?.();
            previous = ids;
          }
        }
      } catch { /* Reconnect with backoff. A broken stream never confirms a payment. */ }
      if (!signal.aborted) {
        stop();
        timer = setTimeout(connect, delay + Math.random()*1000);
        delay = Math.min(30000,delay*2);
      }
    }
    function visibility() { stop(); if (!document.hidden) void connect(); }
    function session(e) { if (!e.key || e.key==='token') stop(); }
    window.addEventListener('storage',session);
    document.addEventListener('visibilitychange',visibility);
    void connect();
    return () => {
      document.removeEventListener('visibilitychange',visibility);
      window.removeEventListener('storage',session);
      stop();
    };
  }, []);
  if (!items.length) return null;
  return <aside role="status" aria-live="polite" style={{background:'#122b40',color:'#effaff',
    border:'1px solid #2686ad',borderRadius:14,padding:'1rem',margin:'1rem 0',overflowWrap:'anywhere'}}>
    <strong>Pagos recibidos</strong>
    {items.map(item=><div key={item.id} style={{marginTop:8}}>
      <b style={{color:item.settled?'#56efc0':'#ffd17a'}}>{item.settled?'Confirmado':'En verificación'} · {item.amount} BLUE</b>
      <div><small>Ref. {item.id.slice(0,8)}</small></div>
      {!item.settled && <small>Registro provisional. Espera la confirmación antes de entregar el producto o servicio. Este aviso no aumenta tu saldo disponible.</small>}
    </div>)}
  </aside>;
}
