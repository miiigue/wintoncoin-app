'use strict';
// Modelo aislado. No recibe firmas, no persiste estado y no consulta la red.
const assert = require('node:assert/strict');
const day = 86400;
function timeline(start, extra, base, now) {
  if (![0,30,60,90,120,150,180].includes(extra) ||
      ![start,base,now].every(Number.isSafeInteger) || start<0 || now<start || base<=0)
    throw RangeError('Plazo inválido');
  const unlock=start+extra*day, due=unlock+base;
  if (!Number.isSafeInteger(due)) throw RangeError('Fecha inválida');
  return {unlock,due,phase:now<unlock?'locked':now<due?'parking':'free'};
}
function run() {
  const start=1800000000;
  for(const extra of [30,60,90,120,150,180]){
    const t=d=>timeline(start,extra,30*day,start+d);
    assert.equal(t(0).due,start+(30+extra)*day);
    assert.equal(t(extra*day-1).phase,'locked');
    assert.equal(t(extra*day).phase,'parking');
    assert.equal(t((extra+30)*day-1).phase,'parking');
    assert.equal(t((extra+30)*day).phase,'free');
  }
  assert.equal(timeline(start,0,30*day,start).phase,'parking');
  for(const x of [-1,-30,31,181,30.5,'30'])assert.throws(()=>timeline(start,x,30*day,start));
  const begin=performance.now();
  let locked=0;
  for(let i=0;i<100000;i++) {
    const r=timeline(start,30*(1+i%6),30*day,start+(i%211)*day);
    if(r.phase==='locked')locked++;
  }
  console.log({boundaryChecks:31,invalidChecks:6,calculations:100000,locked,elapsedMs:performance.now()-begin});
}
if(require.main===module)run();
module.exports={timeline};
