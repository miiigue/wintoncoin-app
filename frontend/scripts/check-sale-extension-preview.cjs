'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const esbuild=require('esbuild');
(async()=>{
  const bundle=await esbuild.build({stdin:{resolveDir:path.resolve(__dirname,'..'),loader:'jsx',contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import Preview from './src/components/SaleExtensionPreview.jsx';
    const root=createRoot(document.getElementById('root'));
    window.changes=[];
    window.renderQuote=(id,netBlue)=>root.render(<Preview quote={{id,title:'Zapatos',grossBlue:'100',netBlue,normalDays:30}} onChange={value=>window.changes.push(value)}/>);
    window.renderQuote('one','98');
  `},bundle:true,write:false,outdir:'out'});
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage({viewport:{width:360,height:720}});
    page.setDefaultTimeout(3000);
    await page.route('**/*',route=>route.abort());
    await page.setContent('<main id="root"></main>');
    for(const file of bundle.outputFiles) {
      if(file.path.endsWith('.css')) await page.addStyleTag({content:file.text});
      if(file.path.endsWith('.js')) await page.addScriptTag({content:file.text});
    }
    const toggle=page.getByRole('switch'), dialog=page.getByRole('dialog');
    const check=page.getByRole('checkbox'), accept=page.getByRole('button',{name:'Aceptar plazo'});
    await toggle.click();
    assert.match(await dialog.innerText(),/98 BLUE netos/);
    for(const days of [30,60,90,120,150,180]){
      await page.getByRole('combobox').selectOption(String(days));
      assert.equal(await accept.isDisabled(),true);
      assert.ok((await dialog.innerText()).includes('Al cumplirse '+(days+30)+' días'));
      await check.check();
      assert.ok(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth));
    }
    await accept.click();
    await page.getByText('Revisar o cambiar plazo').click();
    await page.getByRole('combobox').selectOption('30');
    await page.keyboard.press('Escape');
    assert.match(await page.getByRole('status').innerText(),/210 días/);
    assert.deepEqual(await page.evaluate(()=>window.changes),[{quoteId:'one',extensionDays:180}]);
    await page.evaluate(()=>window.renderQuote('two','100'));
    await page.waitForFunction(()=>window.changes.at(-1)?.extensionDays===0);
    await page.locator('[role=switch][aria-checked=false]').waitFor();
    await toggle.click();
    await check.check();
    await accept.click();
    await toggle.click();
    assert.deepEqual(await page.evaluate(()=>window.changes.at(-1)),{quoteId:'two',extensionDays:0});
    await page.evaluate(()=>window.renderQuote('bad','101'));
    await toggle.waitFor({state:'detached'});
    console.log('SaleExtensionPreview mobile OK');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
