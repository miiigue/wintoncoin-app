'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const esbuild = require('esbuild');

(async()=>{
    const bundle=await esbuild.build({
        stdin:{resolveDir:path.resolve(__dirname,'..'),loader:'jsx',contents:`
            import React from 'react';
            import {createRoot} from 'react-dom/client';
            import Dialog from './src/components/OperationAuthorization.jsx';
            createRoot(document.getElementById('root')).render(<Dialog/>);
        `},
        bundle:true, write:false, loader:{'.css':'empty'},
        plugins:[{name:'fixtures',setup(build){
            build.onLoad({filter:/pinOperations\.js$/},()=>({contents:`
                export function registerPinUI(fn){window.start=()=>fn({action:'buy'}).catch(()=>{});return ()=>{}}
                export function operationRequest(path,body){return window.request(path,body)}
            `}));
            build.onLoad({filter:/recoverableAccount\.js$/},()=>({contents:`
                export async function signAccountTransaction(){window.signatures++;return 'fixture'}
            `}));
        }}]
    });
    const browser=await chromium.launch({headless:true});
    try {
        const page=await browser.newPage({viewport:{width:360,height:760}});
        page.setDefaultTimeout(6000);
        await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
        await page.goto('https://fixture.invalid');
        await page.evaluate(()=>{
            const wait=window.setTimeout;
            window.setTimeout=(cb,ms,...args)=>wait(cb,ms>=3000?80:ms,...args);
            window.signatures=window.posts=window.count=0;
            window.statusMode='prepared';
            window.request=async path=>{
                if(path.endsWith('/authorize')) {
                    window.posts++;
                    if (window.timeout) throw Error('Tiempo agotado.');
                    window.statusMode='pending';
                }
                if(path.endsWith('/abandon')) window.statusMode='abandoned';
                if(window.offline && path==='/op') {window.offline=false;throw Error('offline');}
                const stale=window.statusMode==='stale';
                const prepared=window.statusMode==='prepared';
                const sent=window.count+Number(window.statusMode==='pending');
                return {
                    state:stale?'prepared':window.statusMode,operationId:'op',kind:window.sell?'sell':'buy',title:'Exchange',
                    destination:'0x123',amount:'50',stepsCount:3,chainId:'11155420',maxNetworkFeeEth:'0.1',
                    steps:Array.from({length:sent},(_,i)=>({confirmed:i<window.count})),
                    stepLabels:['Restablecer autorización','Autorizar importe exacto','Comprar BLUE'],
                    stepDetails:window.missing?undefined:['0.0',window.limit||'50.0','50.0'].map((amount,index)=>({
                        amount,permission:index!==2,token:window.sell?'BLUE':'USDT',
                        target:'0x'+(index===2?'2':window.spender||'1').repeat(40)
                    })),
                    message:stale?'Permiso modificado':window.statusMode,success:window.statusMode==='confirmed',
                    stalePlan:stale,requiresSignature:prepared,authorization:prepared?{}:null
                };
            };
        });
        await page.addScriptTag({content:bundle.outputFiles[0].text});
        await page.waitForFunction(()=>!!window.start);
        const click=name=>page.getByRole('button',{name,exact:true}).click();
        const visible=text=>page.getByText(text,{exact:false}).first().waitFor();
        const calls=()=>page.evaluate(()=>[window.signatures,window.posts]);
        await page.evaluate(()=>{window.missing=true;window.start();});
        await visible('Falta el desglose');
        assert.equal(await page.getByRole('button',{name:/Autorizar paso/}).count(),0);
        await page.evaluate(()=>{window.missing=false;});
        await click('Consultar');
        await visible('Paso 1 de 3 · Restablecer autorización');
        await visible('0.0 USDT');
        await visible('50 USDT');
        await visible('0x'+'1'.repeat(40));
        await page.evaluate(()=>{window.spender='3';});
        await click('Autorizar paso 1');
        await visible('0x'+'3'.repeat(40));
        assert.deepEqual(await calls(),[0,0]);
        await click('Autorizar paso 1');
        await visible('pending');
        await click('Cerrar');
        assert.equal(await page.evaluate(()=>sessionStorage.getItem('winton-operation-id')),'op');
        // Ocultar aviso (×) y luego intentar nueva operación debe reabrir la existente sin duplicar.
        await page.getByRole('button',{name:'Ocultar aviso',exact:true}).click();
        assert.equal(await page.getByRole('button',{name:'Ver estado',exact:true}).count(),0);
        await page.evaluate(()=>{window.start();});
        await visible('pending');
        await click('Cerrar');
        await click('Ver estado');
        await visible('pending');
        await page.evaluate(()=>{window.offline=true;window.count=1;window.statusMode='prepared';});
        await visible('Paso 2 de 3 · Autorizar importe exacto');
        await page.evaluate(()=>{window.limit='25.0';});
        await click('Autorizar paso 2');
        await visible('25.0 USDT');
        assert.deepEqual(await calls(),[1,1]);
        await page.evaluate(()=>{window.count=2;});
        await click('Autorizar paso 2');
        await visible('Paso 3 de 3 · Comprar BLUE');
        await visible('0x'+'2'.repeat(40));
        assert.deepEqual(await calls(),[1,1]);
        await page.evaluate(()=>{window.timeout=true;});
        await click('Autorizar paso 3');
        await visible('Tiempo agotado.');
        assert.equal(await page.getByRole('button',{name:/Autorizar paso/}).count(),0);
        await page.evaluate(()=>{window.statusMode='stale';});
        await click('Consultar');
        await visible('Permiso modificado');
        assert.equal(await page.getByRole('button',{name:/Autorizar paso/}).count(),0);
        await click('Abandonar pasos sin firmar');
        await visible('abandoned');
        assert.equal(await page.evaluate(()=>sessionStorage.getItem('winton-operation-id')),null);
        await click('Cerrar');
        await page.evaluate(()=>{window.timeout=false;window.statusMode='prepared';window.start();});
        await click('Autorizar paso 3');
        await visible('pending');
        await page.evaluate(()=>{window.count=3;window.statusMode='confirmed';});
        await page.getByRole('dialog').waitFor({state:'hidden'});
        assert.equal(await page.evaluate(()=>sessionStorage.getItem('winton-operation-id')),null);
        assert.deepEqual(await calls(),[3,3]);
        await page.evaluate(()=>{window.sell=true;window.missing=true;window.statusMode='prepared';window.count=0;window.start();});
        await visible('Falta el desglose');
        assert.equal(await page.getByRole('button',{name:/Autorizar paso/}).count(),0);
        await page.evaluate(()=>{window.missing=false;});
        await click('Consultar');
        await visible('0.0 BLUE');
        assert.deepEqual(await calls(),[3,3]);
        console.log('OperationAuthorization mobile permission, resume, step change, timeout, stale plan, confirmation OK');
    } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
