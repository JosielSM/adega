import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('Clientes routes to editable notes, shows active totals, and keeps receivables separate', async () => {
  const noteId = '813bca20-a9bb-4c3b-8dc0-8eddf71206bb';
  const removedOnlyId = '14b75c9e-312c-4a29-9a83-118e3ca32823';
  const state = {
    products: [], movements: [],
    customers: [
      {id:'registered',name:'Ana <Silva>',phone:'(11) 1111-1111',neighborhood:'Centro',street:'Rua <A>',street_number:'12'},
      {id:'second',name:'Álvaro Costa',phone:'+55 (92) 99212-3456'}
    ],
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
  const listeners = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      value:'',innerHTML:'',textContent:'',style:{},
      querySelector:node,
      addEventListener() {},
      focus() {this.focused=true;},
      showModal() {this.open=true;},
      close() {this.open=false;}
    });
    return nodes.get(selector);
  };
  const context = vm.createContext({
    AbortSignal, navigator:{onLine:true}, location:{hash:'#clientes'},
    document:{body:{classList:{remove() {}, contains:()=>false}},querySelector:node,querySelectorAll:()=>[]},
    window:{addEventListener(type,handler){listeners.set(type,handler);}}, setTimeout:()=>1, clearTimeout(){}, fetch:async()=>Response.json(state)
  });
  vm.runInContext(await readFile(new URL('../app.js', import.meta.url), 'utf8'), context);
  await new Promise(resolve=>setImmediate(resolve));
  vm.runInContext('resumeOpenNote = id => {globalThis.noteToEdit = id;};',context);

  assert.match(node('#content').innerHTML, /<h1>Clientes<\/h1>/);
  assert.match(node('#content').innerHTML, /id="back-to-sales" href="#vendas"[^>]*aria-keyshortcuts="F8"/);
  const openSales = node('#back-to-sales');
  openSales.click = ()=>{context.location.hash='#vendas';};
  const f8 = (options={})=>listeners.get('keydown')({key:'F8',preventDefault(){},...options});
  f8({repeat:true});
  f8({shiftKey:true});
  assert.equal(context.location.hash,'#clientes');
  node('dialog[open]').open=true;
  f8();
  assert.equal(context.location.hash,'#clientes');
  node('dialog[open]').open=false;
  f8();
  assert.equal(context.location.hash,'#vendas');
  context.location.hash='#clientes';
  assert.match(node('#content').innerHTML, /class="card customer-directory"[\s\S]*class="card customer-notes"/);
  assert.match(node('#content').innerHTML, /Buscar por nome ou telefone/);
  const directoryResults = node('#customer-directory-results');
  const directorySearch = node('#customer-directory-search');
  assert.match(directoryResults.innerHTML, /Ana &lt;Silva&gt;/);
  assert.match(directoryResults.innerHTML,/Bairro: Centro · Rua: Rua &lt;A&gt; · Número: 12/);
  assert.match(directoryResults.innerHTML, /Álvaro Costa/);
  const results = node('#customer-note-results');
  assert.match(results.innerHTML, /João &lt;Pereira&gt;.*13,50/);
  assert.match(results.innerHTML, /Ana &lt;Silva&gt;.*0,00/);
  assert.doesNotMatch(results.innerHTML, /213,50|malformed/);
  directoryResults.scrollTop=110;
  results.scrollTop=55;
  directorySearch.value='alvaro'; directorySearch.oninput();
  assert.match(directoryResults.innerHTML, /Álvaro Costa/);
  assert.doesNotMatch(directoryResults.innerHTML, /Ana &lt;Silva&gt;/);
  assert.equal(directoryResults.scrollTop,0);
  assert.equal(results.scrollTop,55);
  directorySearch.value=' (92) 99212-34 '; directorySearch.oninput();
  assert.match(directoryResults.innerHTML, /Álvaro Costa/);
  assert.doesNotMatch(directoryResults.innerHTML, /Ana &lt;Silva&gt;/);
  directorySearch.value='sem cadastro'; directorySearch.oninput();
  assert.match(directoryResults.innerHTML, /Nenhum cliente encontrado/);
  directorySearch.value='Ana'; directorySearch.oninput();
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
  vm.runInContext("globalThis.customerCommands=[];saveCommand=async(action,payload)=>{customerCommands.push({action,payload});return true;}",context);
  const customerAction = action=>node('#customer-directory').onclick({target:{closest:()=>({dataset:{customerId:'registered',customerAction:action}})}});
  customerAction('edit');
  assert.equal(node('#modal-title').textContent,'Editar cliente');
  assert.match(node('#modal-fields').innerHTML,/value="Ana &lt;Silva&gt;"/);
  assert.match(node('#modal-fields').innerHTML,/name="neighborhood"[^>]*value="Centro"/);
  assert.match(node('#modal-fields').innerHTML,/name="street"[^>]*value="Rua &lt;A&gt;"/);
  assert.match(node('#modal-fields').innerHTML,/name="street_number"[^>]*value="12"/);
  const form=node('#modal-form');
  form.elements={name:{value:'  Ana Silva  '},phone:{value:' 11912345678 '},neighborhood:{value:' Centro '},street:{value:' Rua B '},street_number:{value:' 15A '}};
  form.onsubmit({preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(directorySearch.value,'Ana');
  assert.equal(JSON.stringify(context.customerCommands[0]),JSON.stringify({
    action:'customer_save',payload:{name:'Ana Silva',phone:'11912345678',neighborhood:'Centro',street:'Rua B',street_number:'15A',id:'registered'}
  }));
  customerAction('delete');
  assert.equal(node('#modal-title').textContent,'Excluir cliente');
  assert.match(node('#modal-fields').innerHTML,/Ana &lt;Silva&gt;/);
  assert.equal(node('#cancel-modal').focused,true);
  assert.equal(context.customerCommands.length,1);
  form.onsubmit({preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(JSON.stringify(context.customerCommands[1]),JSON.stringify({action:'delete_customer',payload:{id:'registered'}}));
});
