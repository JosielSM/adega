import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

test('POS opens category searches in a dialog and keeps exact scans direct', async () => {
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/href="#painel"/);
  const elements = new Map();
  const timers = new Map();
  let timerId = 0;
  const el = selector => {
    if(!elements.has(selector)) elements.set(selector,{
      value:'',innerHTML:'',textContent:'',dataset:{},attributes:{},isConnected:true,focus(){document.activeElement=this;},select(){},contains(){return false;},matches(){return false;},setAttribute(name,value){this.attributes[name]=value;},
      showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}
    });
    return elements.get(selector);
  };
  const document={body:{classList:{add(){},remove(){}}},querySelector:el,querySelectorAll:()=>[]};
  const products = [
    {id:'lager',name:'Lager 350 ml',category:'Cervejas',code:'001234',stock:30,price:5,pack_size:12,pack_price:55,active:true},
    {id:'snack',name:'Amendoim',category:'Outros',code:'00123',stock:12,price:4,active:true},
    {id:'ipa',name:'IPA 600 ml',category:'Cervejas',brand:'Serra',stock:9,price:18,active:true},
    {id:'wine',name:'Merlot',category:'Vinhos',code:'009876',stock:4,price:42,active:true},
    {id:'water',name:'Natural 500 ml',category:'Águas',stock:0,price:3,active:true},
    {id:'hidden',name:'Cerveja inativa',category:'Cervejas',stock:5,price:24,active:false},
  ];
  const context = vm.createContext({
    AbortSignal, document,
    location:{hash:'#vendas'}, window:{addEventListener(){}}, navigator:{onLine:true},
    setTimeout(callback,delay){const id=++timerId;timers.set(id,{callback,delay});return id;},
    clearTimeout(id){timers.delete(id);},
    fetch:async()=>Response.json({products,movements:[]})
  });
  vm.runInContext(await readFile(new URL('../cash-ui.js',import.meta.url),'utf8'),context);
  vm.runInContext(await readFile(new URL('../app.js',import.meta.url),'utf8'),context);
  await new Promise(resolve=>setImmediate(resolve));
  const search = el('#pos-search');
  const picker = el('#pos-product-picker');
  const results = el('#pos-picker-results');
  const enter = value=>{
    search.value=value;
    search.oninput();
    search.onkeydown({key:'Enter',preventDefault(){}});
  };
  search.value='cerveja';
  search.oninput();
  assert.equal(el('#pos-category-suggestion').textContent,'Ver categoria: Cervejas');
  assert.notEqual(picker.open,true);
  enter('CERVEJA');
  assert.equal(picker.open,true);
  assert.equal(el('#pos-picker-title').textContent,'Cervejas');
  assert.match(results.innerHTML,/Lager 350 ml/);
  assert.match(results.innerHTML,/IPA 600 ml/);
  assert.doesNotMatch(results.innerHTML,/Merlot|inativa/);
  assert.match(el('#pos-cart').innerHTML,/Nenhum item adicionado/);
  el('#pos-picker-search').value='serra';
  el('#pos-picker-search').oninput();
  assert.match(results.innerHTML,/IPA 600 ml/);
  assert.doesNotMatch(results.innerHTML,/Lager/);
  results.onclick({target:{closest:()=>({dataset:{product:'ipa',mode:'unit'}})}});
  assert.equal(picker.open,false);
  assert.match(el('#pos-cart').innerHTML,/IPA 600 ml/);
  enter('001234');
  assert.match(el('#pos-cart').innerHTML,/Lager 350 ml/);
  assert.equal(picker.open,false);
  const lagerQuantity=()=>vm.runInContext("checkoutDraft.items.find(item=>item.id==='lager'&&item.mode==='unit').quantity",context);
  const flushScan=()=>{
    const pending=[...timers].find(([,timer])=>timer.delay===250);
    assert.ok(pending,'a complete barcode should schedule its inclusion');
    timers.delete(pending[0]);pending[1].callback();
  };
  assert.equal(lagerQuantity(),1);
  assert.equal(timers.size,0,'Enter must cancel the automatic scan timer');
  search.value='00123';search.oninput();
  assert.equal(timers.size,0,'a code that prefixes another code must wait for an explicit terminator');
  search.value='001234';search.oninput();
  assert.equal(el('#pos-catalog-panel').hidden,true,'an exact scan should not show unit and pack choices');
  flushScan();
  assert.equal(lagerQuantity(),2,'a reader with no suffix adds a single unit');
  assert.equal(search.value,'');
  assert.equal(document.activeElement,search);
  search.onkeydown({key:'Enter',preventDefault(){}});
  assert.equal(lagerQuantity(),2,'a late Enter suffix must not add an extra unit');
  search.value='001234';search.oninput();
  let tabPrevented=false;
  search.onkeydown({key:'Tab',preventDefault(){tabPrevented=true;}});
  assert.equal(tabPrevented,true);
  assert.equal(lagerQuantity(),3);
  assert.equal(timers.size,0,'the Tab suffix must not leave a second scan pending');
  search.value='001234';search.oninput();search.onblur();
  assert.equal(timers.size,0,'leaving the search field cancels a pending scan');
  assert.equal(lagerQuantity(),3);
  assert.equal(vm.runInContext("checkoutDraft.items.some(item=>item.id==='lager'&&item.mode==='pack')",context),false);
  enter('agua');
  assert.equal(picker.open,true);
  assert.equal(el('#pos-picker-title').textContent,'Águas');
  assert.match(results.innerHTML,/Natural 500 ml" disabled/);
  el('#pos-picker-close').onclick();
  search.value='';
  el('#pos-browse').onclick();
  assert.equal(picker.open,true);
  assert.match(el('#pos-picker-category').innerHTML,/Todas as categorias/);
  el('#pos-picker-category').value='vinhos';
  el('#pos-picker-category').onchange();
  assert.match(results.innerHTML,/Merlot/);
  assert.doesNotMatch(results.innerHTML,/Lager/);
  const pickerSearch=el('#pos-picker-search');
  pickerSearch.value='001234';pickerSearch.oninput();
  flushScan();
  assert.equal(lagerQuantity(),4,'scanning from the product picker also adds the unit directly');
  assert.equal(picker.open,false);
  assert.equal(document.activeElement,search);

  const scanMode=()=>vm.runInContext('checkoutDraft.scanMode',context);
  const packQuantity=()=>vm.runInContext("checkoutDraft.items.find(item=>item.id==='lager'&&item.mode==='pack')?.quantity || 0",context);
  const shortcut=()=>el('#pos-checkout').adegaKeydown({key:'F3',preventDefault(){}});
  assert.match(el('#content').innerHTML,/aria-label="Modo de leitura" aria-keyshortcuts="F3"/);
  assert.equal(scanMode(),'unit');
  shortcut();
  assert.equal(scanMode(),'pack');
  assert.equal(el('#pos-scan-pack').attributes['aria-pressed'],'true');
  assert.equal(el('#pos-scan-unit').attributes['aria-pressed'],'false');
  assert.equal(document.activeElement,search);
  search.value='001234';search.oninput();flushScan();
  assert.equal(packQuantity(),1,'an automatic scan adds a complete package in box mode');
  assert.equal(lagerQuantity(),4);
  assert.match(el('#pos-cart').innerHTML,/Caixa · 12 un\./);
  assert.match(el('#pos-cart').innerHTML,/55,00/);
  vm.runInContext('pointOfSale()',context);
  assert.equal(scanMode(),'pack','the selection survives rerendering the current note');
  assert.match(el('#content').innerHTML,/id="pos-scan-pack" type="button" aria-pressed="true"/);
  enter('Lager 350 ml');
  assert.equal(packQuantity(),2,'an unambiguous name search follows the selected mode');
  search.value='001234';search.oninput();search.onkeydown({key:'Tab',preventDefault(){}});
  assert.equal(packQuantity(),2,'three boxes and four units would exceed the shared stock');
  assert.match(el('#pos-feedback').textContent,/Estoque atual: 30 un/);
  enter('009876');
  assert.equal(vm.runInContext("checkoutDraft.items.some(item=>item.id==='wine')",context),false,'a product with no pack price must not fall back to unit sales');
  assert.match(el('#pos-feedback').textContent,/não possui embalagem com preço de venda/);
  el('#pos-scan-unit').onclick();
  assert.equal(scanMode(),'unit');
  assert.equal(el('#pos-scan-unit').attributes['aria-pressed'],'true');
  enter('009876');
  assert.match(el('#pos-cart').innerHTML,/Merlot/);
  shortcut();
  assert.equal(scanMode(),'pack');
  el('#pos-browse').onclick();
  assert.equal(picker.open,true);
  picker.onkeydown({key:'F3',preventDefault(){}});
  assert.equal(scanMode(),'unit','the shortcut also switches the scan mode in the product picker');
  assert.equal(el('#pos-picker-scan-mode').textContent,'Unidade');
  assert.equal(document.activeElement,pickerSearch);
  pickerSearch.value='001234';pickerSearch.oninput();flushScan();
  assert.equal(lagerQuantity(),5);
  assert.equal(picker.open,false);
  vm.runInContext('checkoutDraft=emptyCheckoutDraft();pointOfSale()',context);
  assert.equal(scanMode(),'unit','a new sale defaults to units');
});

test('interface sends commands and reuses request ID after connection failure', async () => {
  const elements = new Map();
  const el = key => {
    if (!elements.has(key)) elements.set(key, { textContent: '', innerHTML: '', style: {}, dataset: {}, focus() { this.focused=true; }, select() { this.selected=true; }, contains() { return false; }, setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); }, querySelector() { return { disabled: false, focus() {} }; }, querySelectorAll() { return []; } });
    return elements.get(key);
  };
  const calls = [];
  const storage = new Map();
  const timers = new Map();
  let timerId = 0;
  let fail = false;
  let hold = false;
  let finish;
  let commandState;
  const context = vm.createContext({
    AbortSignal, Intl, Date, JSON, Number, String, Array, Object, Set, Math, Error, navigator:{onLine:true}, crypto: webcrypto,
    document: { body: { classList: { add() {}, remove() {} } }, querySelector: el, querySelectorAll: () => [] }, location: { hash: '' },
    window: { addEventListener() {}, sessionStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)} },
    setTimeout(callback,delay) { const id=++timerId; timers.set(id,{callback,delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch: async (url, options) => {
      if (url === '/api/command') {
        calls.push(JSON.parse(options.body));
        if (fail) throw Error('Connexion interrompue');
        if (hold) return new Promise(resolve=>{finish=resolve;});
        if (commandState) return Response.json(commandState);
      }
      return Response.json({ products: [], movements: [] });
    }
  });
  vm.runInContext(await readFile(new URL('../cash-ui.js', import.meta.url), 'utf8'), context);
  vm.runInContext(await readFile(new URL('../app.js', import.meta.url), 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(el('#content').innerHTML, /<h1>Vendas<\/h1>/);
  assert.match(el('#content').innerHTML,/aria-label="Lista de clientes"/);
  assert.match(el('#content').innerHTML,/Nenhum cliente cadastrado/);
  const week = vm.runInContext(`weeklySalesChart([
    {date:'2026-01-01T02:30:00Z',quantity:6,price:5,cost:2.333333,lineTotal:25,payment:'A receber'},
    {date:'2026-01-01T03:30:00Z',quantity:1,price:5,cost:7},
    {date:'2025-12-25T20:00:00Z',quantity:1,price:99,cost:1}
  ],new Date('2026-01-01T23:00:00Z'))`,context);
  assert.equal((week.match(/class="weekly-sales-bar"/g) || []).length,7);
  assert.match(week,/datetime="2025-12-26">26\/12<\/time>[\s\S]*?Vendido<\/dt><dd>R\$\s0,00/);
  assert.match(week,/datetime="2025-12-31">31\/12<\/time>[\s\S]*?--sales-share:1[\s\S]*?Vendido<\/dt><dd>R\$\s25,00[\s\S]*?Lucro bruto<\/dt><dd class="profit">R\$\s11,00/);
  assert.match(week,/datetime="2026-01-01">01\/01<\/time>[\s\S]*?Lucro bruto<\/dt><dd class="loss">-R\$\s2,00/);
  assert.doesNotMatch(week,/99,00/);
  fail = true;
  assert.equal(await vm.runInContext("globalThis.source={};saveCommand('movement',{id:'product',type:'sale',quantity:1,price:10},source)", context), false);
  fail = false;
  assert.equal(await vm.runInContext("saveCommand('movement',{id:'product',type:'sale',quantity:1,price:10},source)", context), true);
  assert.equal(calls[0].requestId, calls[1].requestId);
  assert.equal(calls[1].payload.quantity, 1);
  hold=true;
  const stale=vm.runInContext("saveCommand('movement',{id:'previous-account-product',type:'sale',quantity:1,price:10},source)",context);
  vm.runInContext('sessionGeneration++',context);
  finish(Response.json({products:[{id:'previous-account-product'}],movements:[]}));
  assert.equal(await stale,false);
  hold=false;
  assert.equal(vm.runInContext('db.products.length',context),0,'response from prior account must never replace current data');
  const restockForm=el('#transaction-form');
  restockForm.elements={mode:{value:'unit'},quantity:{value:'1'}};
  restockForm.reset=()=>{restockForm.elements.mode.value='unit';restockForm.elements.quantity.value='1';};
  const restockSearch=el('#transaction-search');
  restockSearch.isConnected=true;
  vm.runInContext("db.products=[{id:'pack-product',name:'Bebida',code:'001234',active:true,stock:24,min:24,pack_size:6,cost:6.666667,price:8,pack_price:40}];transaction()",context);
  assert.equal(restockSearch.focused,true);
  assert.match(el('#content').innerHTML,/Atenção ao estoque/);
  assert.match(el('#content').innerHTML,/Estoque baixo/);
  el('#stock-attention-rows').onclick({target:{closest:()=>({dataset:{pickProduct:'pack-product'}})}});
  assert.equal(el('#transaction-product').value,'pack-product');
  assert.equal(el('#transaction-entry').open,true);
  assert.equal(el('#transaction-selected').textContent,'Bebida');
  assert.match(el('#restock-product-details').textContent,/Código 001234/);
  assert.equal(el('#transaction-stock').textContent,'+ 1 unidade');
  assert.equal(el('#restock-projected-stock').textContent,'25 unidades');
  assert.equal(el('#unit-price').value,6.67,'suggested unit cost must fit the cent precision of the form');
  el('#unit-price').value='7';
  restockForm.oninput({target:el('#unit-price')});
  restockForm.elements.quantity.value='3';
  restockForm.elements.mode.value='pack';
  restockForm.onchange({target:{name:'mode'}});
  assert.equal(el('#unit-price').value,40,'a repeating unit cost must not produce an invalid fractional cent package price');
  assert.equal(el('#restock-cost-label').textContent,'Custo por embalagem (R$)');
  assert.match(el('#transaction-stock').textContent,/18 unidades/);
  assert.equal(el('#restock-projected-stock').textContent,'42 unidades');
  assert.match(el('#transaction-total').textContent,/120,00/);
  restockForm.elements.mode.value='unit';
  restockForm.onchange({target:{name:'mode'}});
  assert.equal(el('#unit-price').value,'7','switching purchase modes preserves the typed cost for each mode');
  el('#cancel-transaction').onclick();
  el('#transaction-search').value='00123';
  el('#transaction-search').onkeydown({key:'Enter',preventDefault(){}});
  assert.notEqual(el('#transaction-entry').open,true);
  assert.match(el('#transaction-search-status').textContent,/sem correspondência exata/);
  el('#transaction-search').value='001234';
  el('#transaction-search').oninput();
  assert.match(el('#transaction-results').innerHTML, /<th scope="col">Código<\/th>/);
  vm.runInContext('db.products[0].stock=30',context);
  assert.equal(el('#transaction-form').adegaRefresh(),true);
  assert.equal(el('#transaction-search').value,'001234');
  assert.match(el('#transaction-results').innerHTML,/5 Caixa/);
  assert.match(el('#stock-attention-rows').innerHTML,/Nenhum produto com estoque baixo/);
  let prevented = false;
  el('#transaction-search').onkeydown({key:'Enter',preventDefault(){prevented=true;}});
  assert.equal(prevented,true);
  assert.equal(el('#transaction-product').value,'pack-product');
  assert.equal(el('#transaction-entry').open,true);
  assert.equal(restockForm.elements.quantity.value,'1','reopening a canceled purchase starts fresh');
  assert.equal(el('#unit-price').value,6.67);
  restockForm.elements.mode.value='pack';
  restockForm.onchange({target:{name:'mode'}});
  vm.runInContext('db.products[0].pack_size=12',context);
  await el('#transaction-form').onsubmit({preventDefault(){}});
  assert.match(el('#transaction-error').textContent,/embalagem mudou/);
  assert.equal(calls.length,3,'restock must not submit a changed pack size');
  vm.runInContext('db.products[0].pack_size=6',context);
  restockSearch.focused=false;
  restockSearch.selected=false;
  el('#cancel-transaction').onclick();
  assert.equal(el('#transaction-entry').open,false);
  assert.equal(restockSearch.focused,true);
  assert.equal(restockSearch.selected,true);
  vm.runInContext("showReceipt({name:'Bebida',party:'<Cliente>',payment:'Pix',quantity:2,price:8,date:new Date()})",context);
  assert.match(el('#receipt-details').innerHTML,/&lt;Cliente&gt;/);
  assert.match(el('#receipt-details').innerHTML,/16,00/);
  assert.doesNotMatch(el('#receipt-details').innerHTML,/Troco a devolver/);
  vm.runInContext("showReceipt({name:'Bebida',payment:'Dinheiro',quantity:2,price:8,date:new Date()},{tender:50})",context);
  assert.match(el('#receipt-details').innerHTML,/Documento não fiscal/);
  assert.match(el('#receipt-details').innerHTML,/Cliente não identificado/);
  vm.runInContext("showReceipt({name:'Bebida',party:'Ana',customerAddress:{neighborhood:'Centro',street:'Rua <Sul>',street_number:'15A'},payment:'Pix',quantity:1,price:8,date:new Date()},{copy:true})",context);
  assert.match(el('#receipt-details').innerHTML,/Bairro<\/dt><dd>Centro/);
  assert.match(el('#receipt-details').innerHTML,/Rua<\/dt><dd>Rua &lt;Sul&gt;/);
  assert.match(el('#receipt-details').innerHTML,/Número<\/dt><dd>15A/);
  vm.runInContext("showReceipt({name:'Bebida',payment:'Dinheiro',quantity:2,price:8,date:new Date()},{tender:50})",context);
  assert.match(el('#receipt-details').innerHTML,/Dinheiro recebido<\/dt><dd>R\$\s50,00/);
  assert.match(el('#receipt-details').innerHTML,/Troco a devolver<\/dt><dd>R\$\s34,00/);
  vm.runInContext("pointOfSale()",context);
  assert.equal(el('#pos-save-note').hidden,true);
  assert.equal(el('#pos-finish').hidden,true);
  assert.doesNotMatch(el('#content').innerHTML,/pos-suspended|pos-receivables|Pré-vendas/);
  el('#pos-search').value='00123';
  el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  assert.match(el('#pos-cart').innerHTML,/Nenhum item adicionado/);
  assert.match(el('#pos-search-status').textContent,/sem correspondência exata/);
  el('#pos-lookup').onfocusout({relatedTarget:el('#pos-search-status-dismiss')});
  assert.equal(el('#pos-catalog-panel').hidden,false);
  el('#pos-search-status-dismiss').onclick();
  assert.equal(el('#pos-search-status').textContent,'');
  el('#pos-search').value='001234';
  el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  el('#pos-search').value='001234';
  el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  assert.match(el('#pos-cart').innerHTML,/value="2"/);
  assert.match(el('#pos-total').textContent,/16,00/);
  assert.equal(el('#pos-save-note').hidden,false);
  assert.equal(el('#pos-finish').hidden,false);
  vm.runInContext("db.products[0].stock=2;db.products[0].price=10;checkoutDraft.suspendedId='saved-sale'",context);
  el('#pos-search').value='001234';el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  assert.equal(vm.runInContext('checkoutDraft.items[0].price',context),8,'failed scan must not change the price without updating the screen');
  vm.runInContext("db.cashShifts=[{id:'shift-1',opening:50,opened_at:new Date(Date.now()-10000).toISOString(),closed_at:null}];db.cashExpected=100",context);
  assert.equal(el('#pos-checkout').adegaRefresh(),true);
  assert.equal(el('#pos-shift-label').textContent,'Fechar caixa');
  assert.equal(el('#pos-shift').dataset.cashAction,'close');
  assert.doesNotMatch(el('#content').innerHTML,/Fundo de troco|Vendas do turno|Dinheiro esperado/);
  assert.match(el('#pos-total').textContent,/16,00/);
  await el('#pos-checkout').onsubmit({preventDefault(){}});
  assert.match(el('#pos-total').textContent,/20,00/);
  assert.match(el('#pos-feedback').textContent,/preços foram atualizados/);
  assert.equal(calls.length,3);
  el('#pos-cart').onclick({target:{closest:()=>({dataset:{remove:'0'}})}});
  assert.equal(vm.runInContext('checkoutDraft.suspendedId',context),'saved-sale','an emptied note retains its identity for saving the removals');
  assert.match(el('#pos-cart').innerHTML,/<tr class="pos-removed">\s+<td><del><strong>Bebida/);
  assert.match(el('#pos-total').textContent,/0,00/);
  assert.equal(el('#pos-finish').disabled,true);
  vm.runInContext(`db.movements=[
    {saleId:'sale-1',name:'Bebida',type:'sale',payment:'Pix',party:'Ana',quantity:2,price:8,date:new Date()},
    {saleId:'sale-1',name:'Água',type:'sale',payment:'Pix',party:'Ana',quantity:1,price:3,date:new Date()}
  ];db.payments=[{sale_id:'sale-1',method:'Dinheiro',amount:5,received_at:new Date()},{sale_id:'sale-1',method:'Pix',amount:14,received_at:new Date()}];showReceipt(db.movements[0]);`,context);
  assert.match(el('#receipt-details').innerHTML,/Água/);
  assert.match(el('#receipt-details').innerHTML,/19,00/);
  assert.match(el('#receipt-details').innerHTML,/Dinheiro<\/dt><dd>R\$\s5,00/);
  assert.match(el('#receipt-details').innerHTML,/Pix<\/dt><dd>R\$\s14,00/);
  assert.match(vm.runInContext('movementTable(db.movements)',context),/Dinheiro \+ Pix/);
  assert.equal(vm.runInContext('groupedMovements(db.movements).length',context),1);
  vm.runInContext("db.movements[0].payment='A receber';db.movements[0].party='Balcão';db.payments.pop();showReceipt(db.movements[0],{copy:true})",context);
  assert.match(el('#receipt-details').innerHTML,/Documento não fiscal · 2ª via/);
  assert.match(el('#receipt-details').innerHTML,/Cliente não identificado/);
  assert.match(el('#receipt-details').innerHTML,/Valor já pago<\/dt><dd>R\$\s5,00/);
  assert.match(el('#receipt-details').innerHTML,/Saldo a receber<\/dt><dd>R\$\s14,00/);
  vm.runInContext("showReceipt({name:'Cerveja',payment:'Pix',quantity:12,packCount:2,packUnits:6,packLabel:'Fardo',lineTotal:32,itemDiscount:5,orderDiscount:3,date:new Date()})",context);
  assert.match(el('#receipt-details').innerHTML,/2 × R\$\s20,00 \/ fardo/);
  assert.match(el('#receipt-details').innerHTML,/Subtotal<\/dt><dd>R\$\s40,00/);
  assert.match(el('#receipt-details').innerHTML,/Descontos dos itens<\/dt><dd>−R\$\s5,00/);
  assert.match(el('#receipt-details').innerHTML,/Desconto da venda<\/dt><dd>−R\$\s3,00/);
  assert.match(el('#receipt-details').innerHTML,/Total da venda<\/dt><dd>R\$\s32,00/);
  vm.runInContext("checkoutDraft=undefined;db.suspended=[{id:'bad-line',payload:{items:[null]}}];resumeOpenNote('bad-line')",context);
  assert.match(el('#toast').textContent,/itens inválidos/);
  for(const value of ['=1','  +1','\tTexto','\uFEFF＠nome','\n-2']){
    const output=vm.runInContext('csvCell('+JSON.stringify(value)+')',context);
    assert.ok(output.startsWith("\"'"), 'text that can be interpreted by spreadsheets is prefixed');
  }
  assert.equal(vm.runInContext('csvCell(\"Produto \\"A\\"\")',context),'"Produto ""A"""');
  const csv=vm.runInContext("movementCsv([{id:'linha',saleId:'venda-1',type:'sale',payment:'A receber',name:'Água',quantity:2,price:3,date:new Date()}])",context);
  assert.match(csv,/"Referência"/);
  assert.match(csv,/"venda-1".*"Em aberto"/);
  assert.doesNotMatch(vm.runInContext("stockBreakdown({stock:24,pack_size:12,pack_name:'<img src=x>'})",context),/<img/);
  vm.runInContext("db.accountId='store-1';db.products[0].stock=30;pointOfSale()",context);
  el('#pos-results').onclick({target:{closest:()=>({dataset:{product:'pack-product',mode:'pack'}})}});
  assert.match(el('#pos-cart').innerHTML,/Caixa · 6 un/);
  vm.runInContext('checkoutDraft=undefined;pointOfSale()',context);
  assert.match(el('#pos-cart').innerHTML,/Caixa · 6 un/);
  assert.match(el('#content').innerHTML,/Venda recuperada nesta aba\./);
  assert.match(el('#content').innerHTML,/aria-label="Fechar aviso de venda recuperada"/);
  const recoveredCart = storage.get('adega.checkout.v1');
  const [recoveryTimer] = [...timers].find(([,timer])=>timer.delay===6000);
  el('#pos-search').focused=false;
  el('#pos-dismiss-recovery').onclick();
  assert.equal(el('#pos-recovery-notice').hidden,true);
  assert.equal(el('#pos-search').focused,true);
  assert.equal(timers.has(recoveryTimer),false);
  vm.runInContext('checkoutDraft=undefined;pointOfSale()',context);
  el('#pos-recovery-notice').hidden=false;
  el('#pos-search').focused=false;
  const automaticDismiss = [...timers.values()].find(timer=>timer.delay===6000);
  automaticDismiss.callback();
  assert.equal(el('#pos-recovery-notice').hidden,true);
  assert.equal(el('#pos-search').focused,false);
  assert.equal(storage.get('adega.checkout.v1'),recoveredCart);
  assert.match(el('#pos-cart').innerHTML,/Caixa · 6 un/);
  vm.runInContext('db.products[0].pack_size=12',context);
  el('#pos-results').onclick({target:{closest:()=>({dataset:{product:'pack-product',mode:'pack'}})}});
  assert.match(el('#pos-feedback').textContent,/embalagem .* mudou/);
  assert.match(el('#pos-cart').innerHTML,/Caixa · 6 un/);
  vm.runInContext("db.accountId='store-2';checkoutDraft=undefined;pointOfSale()",context);
  assert.match(el('#pos-cart').innerHTML,/Nenhum item adicionado/);
  assert.equal(storage.size,0,'switching accounts must not restore another account’s cart');

  el('#pos-checkout').isConnected=true;
  el('#pos-checkout').elements={
    party:{value:'',focus(){}},customerId:{value:''},tender:{value:'',focus(){}},payment:{value:'Pix'}
  };
  vm.runInContext("db.products[0].pack_size=6;pointOfSale()",context);
  el('#pos-search').value='Bebida';
  el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  const beforeBlankNote=calls.length;
  await el('#pos-save-note').onclick({currentTarget:el('#pos-save-note')});
  assert.equal(calls.length,beforeBlankNote);
  assert.match(el('#pos-feedback').textContent,/Informe o nome.*nota em aberto/);
  el('#pos-feedback-dismiss').onclick();
  assert.equal(el('#pos-feedback').textContent,'');
  assert.match(el('#pos-cart').innerHTML,/Bebida/);
  el('#pos-checkout').elements.party.value='  Joana  ';
  const fakeState=vm.runInContext('db',context);
  fail=true;
  await el('#pos-save-note').onclick({currentTarget:el('#pos-save-note')});
  const firstSave=calls.at(-1);
  assert.equal(firstSave.action,'save_open_note');
  assert.equal(firstSave.payload.party,'Joana');
  assert.equal(firstSave.payload.items[0].name,'Bebida');
  assert.equal(el('#pos-save-note-label').textContent,'Confirmar salvamento');
  assert.equal(el('#pos-finish').disabled,true);
  vm.runInContext('checkoutDraft=undefined;pointOfSale()',context);
  assert.match(el('#pos-feedback').textContent,/nota pendente/);
  fail=false;
  const savedNote={id:firstSave.requestId,version:firstSave.requestId,payload:firstSave.payload};
  commandState={...fakeState,suspended:[savedNote]};
  await el('#pos-save-note').onclick({currentTarget:el('#pos-save-note')});
  assert.deepEqual(calls.at(-1),firstSave,'a lost response and reload must not create a duplicate note');
  assert.equal(el('#pos-save-note').hidden,true);
  vm.runInContext(`resumeOpenNote('${savedNote.id}');pointOfSale()`,context);
  assert.match(el('#content').innerHTML,/Editar nota em aberto/);
  el('#pos-checkout').elements.party.value='Joana';
  el('#pos-cart').onclick({target:{closest:()=>({dataset:{remove:'0'}})}});
  el('#pos-results').onclick({target:{closest:()=>({dataset:{product:'pack-product',mode:'pack'}})}});
  assert.match(el('#pos-cart').innerHTML,/Retirado/);
  const editPayload={...savedNote.payload,items:[{...firstSave.payload.items[0],mode:'pack',price:40,packSize:6,packLabel:'Caixa'}],
    removedItems:[firstSave.payload.items[0]]};
  const editedNote={...savedNote,version:webcrypto.randomUUID(),payload:editPayload};
  commandState={...fakeState,suspended:[editedNote]};
  await el('#pos-save-note').onclick({currentTarget:el('#pos-save-note')});
  const edit=calls.at(-1);
  assert.equal(edit.payload.id,savedNote.id);
  assert.equal(edit.payload.version,savedNote.version);
  assert.deepEqual(edit.payload.removedItems,editPayload.removedItems);
  vm.runInContext(`resumeOpenNote('${editedNote.id}');pointOfSale()`,context);
  assert.match(el('#pos-cart').innerHTML,/<del><strong>Bebida/);
  assert.match(el('#pos-total').textContent,/40,00/);
  const form=el('#pos-checkout');
  const editField=(name,value)=>{
    form.elements[name].value=value;
    form.oninput({target:{name,value}});
  };
  editField('payment','Dinheiro');
  assert.equal(el('#pos-tender').hidden,false);
  assert.equal(el('#pos-change-card').dataset.state,'waiting');
  editField('tender','24.60');
  assert.equal(el('#pos-change-label').textContent,'Falta receber');
  assert.match(el('#pos-change').textContent,/15,40/);
  const beforeShortPayment=calls.length;
  await form.onsubmit({preventDefault(){}});
  assert.equal(calls.length,beforeShortPayment);
  editField('tender','40');
  assert.equal(el('#pos-change-label').textContent,'Pagamento exato');
  assert.match(el('#pos-change').textContent,/0,00/);
  editField('tender','50');
  assert.equal(el('#pos-change-label').textContent,'Troco a devolver');
  assert.match(el('#pos-change').textContent,/10,00/);
  editField('payment','Pix');
  assert.equal(el('#pos-tender').hidden,true);
  commandState={...fakeState,suspended:[]};
  await el('#pos-checkout').onsubmit({preventDefault(){}});
  const checkout=calls.at(-1);
  assert.equal(checkout.action,'checkout');
  assert.equal(checkout.payload.party,'Joana');
  assert.equal(checkout.payload.cashShiftId,'shift-1','Pix checkout uses the open shift too');
  assert.equal(checkout.payload.suspendedId,savedNote.id);
  assert.equal(checkout.payload.suspendedVersion,editedNote.version);
  assert.deepEqual(checkout.payload.items.map(item=>item.mode),['pack'],'withdrawn units must be excluded from checkout');
  el('#pos-search').value='001234';
  el('#pos-search').onkeydown({key:'Enter',preventDefault(){}});
  el('#pos-checkout').elements.party.value='   ';
  await el('#pos-checkout').onsubmit({preventDefault(){}});
  assert.equal(calls.at(-1).action,'checkout');
  assert.equal(calls.at(-1).payload.party,'Cliente não identificado');
  vm.runInContext("db.customers=[{id:'cliente-1',name:'Maria Souza',phone:'9999-0000'}];pointOfSale()",context);
  assert.match(el('#content').innerHTML,/Maria Souza · 9999-0000/);
  editField('customerId','cliente-1');
  assert.equal(form.elements.party.value,'Maria Souza');
  assert.equal(form.elements.party.readOnly,true);
});
