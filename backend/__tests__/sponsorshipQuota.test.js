jest.mock('../src/middleware/authMiddleware',()=>({authenticateToken:(req,res,next)=>{
 if(!req.headers.authorization)return res.sendStatus(401);
 req.user={userId:42};next();
}}));
jest.mock('../src/middleware/adminSession',()=>({trustedOrigin:()=>true}));
jest.mock('../src/services/walletOperations',()=>({WalletOperations:class{}}));
jest.mock('../src/config/db',()=>({query:jest.fn()}));
jest.mock('../src/services/marketplaceDeployment',()=>({configuration:()=>({chainId:'11155420'})}));
const express=require('express'),request=require('supertest'),db=require('../src/config/db');
const app=express();app.use('/ops',require('../src/routes/walletOperationRoutes'));
const path='/ops/sponsorship-quota?userId=77';
beforeEach(()=>db.query.mockReset());
test('anonymous cannot read usage',async()=>{
 await request(app).get(path).expect(401);
 expect(db.query).not.toHaveBeenCalled();
});
test.each([
 ['true','100','90',2,3,false],['true','100','91',2,0,true],
 ['true','100','10',5,0,false],['true','bad','0',0,0,true],
 ['true','-1','0',0,0,true],['false','100','0',0,0,true]
])('enabled %s cap %s spent %s used %s',async(enabled,cap,total,user_count,remaining,globalExhausted)=>{
 const config={enabled,daily_user_operations:'5',daily_budget_wei:cap,max_topup_wei:'10'};
 db.query.mockResolvedValueOnce({rows:Object.entries(config).map(([k,setting_value])=>({setting_key:'gas_sponsor_'+k,setting_value}))})
 .mockResolvedValueOnce({rows:[{total,user_count}]});
 const r=await request(app).get(path).set('Authorization','test').expect(200);
 expect(r.headers['cache-control']).toBe('no-store');
 const active=enabled==='true'&&cap==='100';
 expect(r.body).toEqual({success:true,enabled:active,limit:active?5:0,used:user_count,remaining,globalExhausted});
 if(active)expect(db.query).toHaveBeenLastCalledWith(expect.any(String),[42,'11155420',null]);
 else expect(db.query).toHaveBeenCalledTimes(1);
});
test('database failure does not promise coverage',async()=>{
 db.query.mockRejectedValueOnce(Error('offline'));
 const r=await request(app).get(path).set('Authorization','test').expect(503);
 expect(r.body.remaining).toBeUndefined();
});
