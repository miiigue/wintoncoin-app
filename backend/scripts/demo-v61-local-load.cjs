'use strict';
// HTTP loopback only. Measures the schedule calculation, not settlement.
const http=require('node:http');
const assert=require('node:assert/strict');
const {timeline}=require('./demo-v61-term-model.cjs');
const server=http.createServer((req,res)=>{
  const extra=Number(req.url.slice(1));
  const schedule=timeline(1800000000,extra,2592000,1800000000);
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(schedule));
});
server.listen(0,'127.0.0.1',async()=>{
  const agent=new http.Agent({keepAlive:true,maxSockets:64});
  const request=i=>new Promise((resolve,reject)=>{
    const start=performance.now(),extra=30*(1+i%6);
    http.get({host:'127.0.0.1',port:server.address().port,path:'/'+extra,agent},res=>{
      let data='';
      res.on('data',chunk=>data+=chunk);
      res.on('error',reject);
      res.on('end',()=>{
        try{
          const body=JSON.parse(data);
          assert.equal(res.statusCode,200);
          assert.equal(body.due,1800000000+(extra+30)*86400);
          assert.equal(body.phase,'locked');
          resolve(performance.now()-start);
        }catch(error){reject(error);}
      });
    }).on('error',reject);
  });
  try{
    for(const workers of [8,32,64]){
      const samples=[];
      const start=performance.now();
      await Promise.all(Array.from({length:workers},async(_,n)=>{
        for(let i=n;i<6000;i+=workers)samples.push(await request(i));
      }));
      const elapsed=performance.now()-start;
      samples.sort((a,b)=>a-b);
      console.log({workers,requests:samples.length,rps:Math.round(samples.length*1000/elapsed),
        p95Ms:samples[Math.ceil(samples.length*.95)-1].toFixed(2)});
    }
  }finally{agent.destroy();server.close();}
});
