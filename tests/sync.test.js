import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

test('automatic sync skips hidden tabs and rejects a response started before a write', async () => {
  let tick, finish, calls = 0, renders = 0;
  const status = {};
  const context = vm.createContext({authenticated:true,busy:false,dataRevision:0,sessionGeneration:0,db:{products:[]},Date,JSON,Event,CustomEvent:class {constructor(type,options){this.type=type;this.detail=options.detail;}},
    navigator:{onLine:true},document:{hidden:false,activeElement:{matches:()=>false},querySelector:selector=>selector==='#sync-status'?status:null,querySelectorAll:()=>[],addEventListener(){}},
    window:{addEventListener(){},dispatchEvent(){}},setInterval:callback=>{tick=callback;},render:()=>{renders++;},
    api:async path=>{calls++;if(path==='state/revision') return {revision:'1'};return new Promise(resolve=>{finish=resolve;});}
  });
  vm.runInContext(await readFile(new URL('../sync.js',import.meta.url),'utf8'),context);
  context.document.hidden=true; await tick(); assert.equal(calls,0);
  context.document.hidden=false;
  const pending=tick(); await new Promise(resolve=>setImmediate(resolve)); context.dataRevision++; finish({products:[{id:'old'}]}); await pending;
  assert.equal(context.db.products.length,0); assert.equal(renders,0);
  const fresh=tick(); await new Promise(resolve=>setImmediate(resolve)); finish({products:[{id:'new'}]}); await fresh;
  assert.equal(context.db.products[0].id,'new'); assert.equal(renders,1);
});

test('state updates refresh an active sales or restock screen in place after dialogs close',async()=>{
  let tick, refreshes=0, fullReads=0;
  const status={};
  let dialogOpen=true;
  const form={adegaRefresh:()=>{refreshes++;return true;}};
  const context=vm.createContext({authenticated:true,busy:false,dataRevision:0,sessionGeneration:0,db:{products:[]},Date,JSON,CustomEvent:class {},
    navigator:{onLine:true},document:{hidden:false,activeElement:{matches:()=>true},querySelector:selector=>{
      if(selector==='#sync-status') return status;
      if(selector==='#transaction-form,#pos-checkout') return form;
      if(selector.startsWith('dialog[open]') && dialogOpen) return {};
      return null;
    },addEventListener(){}},window:{addEventListener(){},dispatchEvent(){}},setInterval:callback=>{tick=callback;},
    render:()=>assert.fail('a draft screen must not be replaced'),api:async path=>{if(path==='state/revision') return {revision:'7'};fullReads++;return {products:[{id:'current'}]};}
  });
  vm.runInContext(await readFile(new URL('../sync.js',import.meta.url),'utf8'),context);
  await tick();
  assert.equal(context.db.products[0].id,'current');
  assert.equal(refreshes,0);
  dialogOpen=false;
  await tick();
  assert.equal(refreshes,1,'the missed refresh is applied even when the next payload is unchanged');
  await tick();
  assert.equal(refreshes,1);
  assert.equal(fullReads,1,'polling unchanged state does not reload the complete history');
  context.sessionGeneration++;
  await tick();
  assert.equal(fullReads,2,'another account with the same revision still receives a fresh snapshot');
});
