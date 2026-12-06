import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('Clientes routes to editable notes, shows active totals, and keeps receivables separate', async () => {
  const noteId = '813bca20-a9bb-4c3b-8dc0-8eddf71206bb';
  const removedOnlyId = '14b75c9e-312c-4a29-9a83-118e3ca32823';
  const state = {
    products: [], movements: [],
    customers: [{id:'registered',name:'Ana <Silva>',phone:'(11) 1111-1111'}],
    suspended: [
      {id:noteId,created_at:'2026-11-30T10:00:00Z',payload:{
        party:'João <Pereira>',items:[{quantity:3,price:4.5}],removedItems:[{quantity:2,price:100}]
      }},
      {id:removedOnlyId,created_at:'2026-12-01T10:00:00Z',payload:{
        customerId:'registered',items:[],removedItems:[{quantity:1,price:8}]
      }},
      {id:'malformed',payload:{}}
    ]
  };
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      value:'',innerHTML:'',textContent:'',style:{},
      querySelector:node,
      addEventListener() {},
      showModal() {this.open=true;}
    });
    return nodes.get(selector);
  };
  const context = vm.createContext({
    AbortSignal, navigator:{onLine:true}, location:{hash:'#clientes'},
    document:{body:{classList:{remove() {}}},querySelector:node,querySelectorAll:()=>[]},
    window:{addEventListener() {}}, fetch:async()=>Response.json(state)
  });
  vm.runInContext(await readFile(new URL('../app.js', import.meta.url), 'utf8'), context);
  await new Promise(resolve=>setImmediate(resolve));
  vm.runInContext('resumeOpenNote = id => {globalThis.noteToEdit = id;};',context);

  assert.match(node('#content').innerHTML, /<h1>Clientes<\/h1>/);
  assert.match(node('#content').innerHTML, /Ana &lt;Silva&gt;/);
  const results = node('#customer-note-results');
  assert.match(results.innerHTML, /João &lt;Pereira&gt;.*13,50/);
  assert.match(results.innerHTML, /Ana &lt;Silva&gt;.*0,00/);
  assert.doesNotMatch(results.innerHTML, /213,50|malformed/);
  const search = node('#customer-note-search');
  search.value='joao'; search.oninput();
  assert.match(results.innerHTML, /João &lt;Pereira&gt;/);
  assert.doesNotMatch(results.innerHTML, /Ana &lt;Silva&gt;/);
  search.value='14b75c9e'; search.oninput();
  assert.match(results.innerHTML, /Ana &lt;Silva&gt;/);
  results.onclick({target:{closest:()=>({dataset:{editNote:removedOnlyId}})}});
  assert.equal(context.noteToEdit,removedOnlyId);
  node('#customer-receivables').onclick();
  assert.equal(node('#modal-title').textContent,'Vendas a receber');
  assert.doesNotMatch(node('#modal-fields').innerHTML, /813bca20|14b75c9e/);
});
