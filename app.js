'use strict';
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date=s=>new Date(s).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});
const defaultCompanyIdentity = {name:'Distribuidora',logo:'assets/logo.svg'};
const unidentifiedSaleCustomer = 'Cliente não identificado';
let companyIdentity = defaultCompanyIdentity;
let db={products:[],movements:[]};
let authenticated=false;
let busy=false;
let dataRevision=0;
let renderedPage=null;
let checkoutDraft;
let sessionGeneration=0;
const checkoutStorageKey = 'adega.checkout.v1';
const salesNavigationShortcut = 'F8';
const emptyCheckoutDraft = ()=>({items:[],removedItems:[],party:'',customerId:'',payment:'Pix',tender:'',scanMode:'unit',orderDiscount:0,payments:[],splitTender:null,suspendedId:'',suspendedVersion:null,pending:null});
const hasCheckoutDraft = draft=>Boolean(draft && (draft.items.length || draft.removedItems?.length || draft.suspendedId || draft.pending));
const noteLine = item=>({id:item.id,mode:item.mode,quantity:item.quantity,price:item.price,name:item.name,packLabel:item.label,...(item.mode==='pack'?{packSize:item.packSize}:{}),...(item.discount?{discount:item.discount}:{})});
const cents = value=>Math.round(Number(value ?? 0)*100);
const lineSubtotal = item=>item.quantity*cents(item.price);
function checkoutTotals(items,orderDiscount=0){
  const subtotal=items.reduce((sum,item)=>sum+lineSubtotal(item),0);
  const discount=items.reduce((sum,item)=>sum+cents(item.discount),cents(orderDiscount));
  return {subtotal,discount,total:subtotal-discount};
}
function discountError(items,orderDiscount){
  const invalid=items.find(item=>cents(item.discount)>lineSubtotal(item));
  if(invalid) return 'Confira o desconto de '+invalid.name+'.';
  if(checkoutTotals(items,orderDiscount).total<=0) return 'O total após os descontos deve ser maior que zero.';
  return '';
}
function checkoutLineAmount(item){
  return money((lineSubtotal(item)-cents(item.discount))/100)+
    (item.discount?`<small>−${money(item.discount)} de desconto</small>`:'');
}
function paymentBalance(payments,total){
  return total-payments.reduce((sum,payment)=>sum+cents(payment.amount),0);
}
function loadCheckoutDraft(){
  if(!db.accountId) return;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(checkoutStorageKey) || 'null');
    const draft = stored?.draft;
    if(stored?.accountId===db.accountId && Array.isArray(draft?.items) && draft.items.every(item=>
      item && Number.isSafeInteger(item.quantity) && item.quantity>0 && Number.isFinite(item.price) && item.price>=0 &&
      (item.mode==='unit' || (item.mode==='pack' && Number.isSafeInteger(item.packSize) && item.packSize>=2))
    )){
      const pending = draft.pending;
      const action = pending?.action ?? 'checkout';
      if(!pending || (['checkout','save_open_note'].includes(action) && typeof pending.command?.requestId==='string' && pending.command.signature===JSON.stringify({action,payload:pending.payload}))){
        return {...emptyCheckoutDraft(),...draft,pending:pending?{...pending,action}:null};
      }
    }
    if(stored) window.sessionStorage.removeItem(checkoutStorageKey);
  } catch { /* The cart still works if storage is unavailable. */ }
}
function persistCheckoutDraft(draft,accountId){
  if(!accountId || accountId!==db.accountId || draft!==checkoutDraft) return;
  try {
    if(hasCheckoutDraft(draft)) window.sessionStorage.setItem(checkoutStorageKey,JSON.stringify({accountId,draft}));
    else window.sessionStorage.removeItem(checkoutStorageKey);
  } catch { /* A storage failure must not interrupt checkout. */ }
}
const accountChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('adega-access'):null;
function invalidateAccount(message='Sua sessão mudou em outra aba. Entre novamente.'){sessionGeneration++;authenticated=false;db={products:[],movements:[]};document.querySelector('#modal').close();login(message);}
if(accountChannel)accountChannel.onmessage=event=>{
 if(event.data==='signed-in'){
  invalidateAccount('Atualizando a sessão…');
  start();
 } else invalidateAccount();
};
async function api(path, data) {
  if(navigator.onLine===false)throw Error('Você está offline. Reconecte à internet para continuar.');
  const generation=sessionGeneration;
  const response=await fetch('/api/'+path,{method:data?'POST':'GET',headers:data?{'Content-Type':'application/json'}:{},credentials:'same-origin',signal:AbortSignal.timeout(20000),body:data?JSON.stringify(data):undefined});
  const result=await response.json();
  if(generation!==sessionGeneration)throw Error('Sessão alterada. Atualize a página e entre novamente.');
  if(!response.ok){
    if(response.status===401&&authenticated){invalidateAccount('Sessão expirada. Entre novamente.');accountChannel?.postMessage('session-changed');}
    const error = Error(result.error||'Não foi possível concluir a operação.');
    error.status = response.status;
    throw error;
  }
  return result;
}
async function saveCommand(action,payload,source){
  if(busy)return false;
  busy=true;
  dataRevision++;
  const signature=JSON.stringify({action,payload});
  if(!source.adegaCommand||source.adegaCommand.signature!==signature)source.adegaCommand={signature,requestId:crypto.randomUUID()};
  const buttons=[...document.querySelectorAll('button:not(:disabled):not(.pos-notice-dismiss)')];
  buttons.forEach(b=>b.disabled=true);
  try{
    db=await api('command',{action,payload,requestId:source.adegaCommand.requestId});
    delete source.adegaCommand;
    return true;
  }catch(error){
    const saleAction = action==='checkout' || action==='save_open_note';
    if(saleAction && [400,409].includes(error.status)) delete source.adegaCommand;
    source.adegaError = error.message;
    if(!saleAction || !source.isConnected) toast(error.message);
    return false;
  }
  finally{busy=false;buttons.forEach(b=>b.disabled=false);}
}
function login(message=''){
  checkoutDraft=undefined;
  closeReceipt();
  document.body.classList.add('auth-mode');
  document.querySelector('#auth-root').hidden=false;
  content.innerHTML='';

  window.AdegaAuth.show(message);
}
async function start(){
  if(['cadastro','recuperar','redefinir'].includes(location.hash.slice(1))){login();return;}
  content.innerHTML='';
  try{db=await api('state');authenticated=true;render();}catch(error){login(error.message);}
}
const content=document.querySelector('#content');
document.querySelector('#today').textContent=new Date().toLocaleDateString('pt-BR',{weekday:'long',day:'numeric',month:'long',year:'numeric'});
function saleNotice(id,label,role='status'){
  return `<div id="${id}-notice" class="pos-notice">
    <p id="${id}" role="${role}"></p>
    <button id="${id}-dismiss" class="secondary pos-notice-dismiss" type="button" aria-label="${label}">×</button>
  </div>`;
}
function toast(message){
  const saleToast = document.querySelector('#pos-toast');
  if(saleToast?.isConnected){
    const dialog = document.querySelector('dialog:modal');
    let text = saleToast;
    if(dialog){
      const id = 'pos-toast-'+dialog.id;
      text = dialog.querySelector('#'+id);
      if(!text){
        let stack = dialog.querySelector(':scope > .pos-notices');
        if(!stack){
          dialog.insertAdjacentHTML('beforeend','<div class="pos-notices"></div>');
          stack = dialog.lastElementChild;
        }
        stack.insertAdjacentHTML('beforeend',saleNotice(id,'Fechar aviso do caixa'));
        text = stack.querySelector('#'+id);
        dialog.addEventListener('close',()=>{
          if(dialog.open) return;
          clearTimeout(text.adegaToastTimer);
          text.textContent='';
        });
      }
    }
    const button = text.nextElementSibling;
    const dismiss = ()=>{
      clearTimeout(text.adegaToastTimer);
      const focused = document.activeElement===button;
      text.textContent='';
      if(focused){
        const target = dialog?dialog.querySelector('button:not(:disabled):not(.pos-notice-dismiss)'):document.querySelector('#pos-search');
        target?.focus({preventScroll:true});
      }
    };
    clearTimeout(text.adegaToastTimer);
    text.textContent=message;
    text.adegaToastTimer=setTimeout(dismiss,3500);
    button.onclick=dismiss;
    return;
  }
  const el=document.querySelector('#toast');
  el.textContent=message;
  el.style.display='block';
  clearTimeout(window.toastTimer);
  window.toastTimer=setTimeout(()=>el.style.display='none',3500);
}
function heading(title,subtitle,action=''){
  return `<div class="page-heading">
    <div><h1>${title}</h1><p class="subtitle">${subtitle}</p></div>
    <div class="actions">
      <a id="back-to-sales" href="#vendas" class="secondary pos-panel-action pos-icon-action" aria-keyshortcuts="${salesNavigationShortcut}">
        <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="m12 19-7-7 7-7M5 12h14"/></svg>
        Voltar para Vendas <kbd class="pos-keycap" aria-hidden="true">${salesNavigationShortcut}</kbd>
      </a>
      ${action}
    </div>
  </div>`;
}
function empty(message='Seus registros aparecerão aqui.'){return `<div class="empty"><strong>Tudo pronto para começar</strong>${message}</div>`}
function stockBreakdown(p){const size=p.pack_size||1;return size>1?Math.floor(p.stock/size)+' '+esc(p.pack_name||'Caixa')+'(s) + '+p.stock%size+' un. avulsas':p.stock+' un.';}
function movementTotal(m){return m.lineTotal??m.quantity*m.price;}
function movementQuantity(m){if(m.itemCount>1)return m.itemCount+' linhas';return m.packUnits>1?m.packCount+' '+esc(m.packLabel)+'(s) · '+m.quantity+' un.':m.quantity+' un.';}
function stock(p){return p.stock===0?'<span class="pill out">Sem estoque</span>':p.stock<=p.min?'<span class="pill low">Estoque baixo</span>':'<span class="pill">Disponível</span>'}
function saleAction(m){return `<div class="actions">${m.type==='sale'?(m.cancelledAt?`<span class="pill out">Venda cancelada</span>`:`<button class="secondary small" data-cancel-sale="${m.id}">Cancelar venda</button><button class="secondary small" data-receipt="${esc(m.id)}">Comprovante</button>`):''}${m.saleId?'':`<button class="danger small" data-delete-movement="${m.id}">Excluir movimentação</button>`}</div>`}
function deleteMovementModal(id){
 const movement=db.movements.find(m=>m.id===id);if(!movement)return;
 const modal=document.querySelector('#modal');document.querySelector('#modal-title').textContent='Excluir movimentação?';
 const effect=movement.cancelledAt?'Esta venda já foi cancelada. O estoque não será alterado novamente.':movement.type==='sale'?'As unidades voltarão ao estoque e esta venda sairá dos relatórios de receita e lucro.':'As unidades desta entrada serão retiradas do estoque e o custo será ajustado. Se houver movimentações posteriores dependentes desta entrada, a exclusão será bloqueada.';
 document.querySelector('#modal-fields').innerHTML=`<p><strong>${esc(movement.name)}</strong> · ${movementQuantity(movement)} · ${money(movementTotal(movement))}</p><p>${effect}</p><p>O registro sairá do histórico exibido. Esta ação não estorna pagamentos.</p>`;
 document.querySelector('#form-error').textContent='';document.querySelector('#modal-form button[type=submit]').textContent='Excluir movimentação';
 document.querySelector('#modal-form').onsubmit=async event=>{event.preventDefault();if(await saveCommand('delete_movement',{id},event.target)){modal.close();render();toast('Movimentação excluída. Estoque e relatórios atualizados.');}};
 modal.showModal();document.querySelector('#cancel-modal').focus();
}
content.addEventListener?.('click',event=>{const button=event.target.closest('[data-delete-movement]');if(button&&authenticated)deleteMovementModal(button.dataset.deleteMovement);});
function cancelSaleModal(id){
 const sale=db.movements.find(m=>m.id===id&&m.type==='sale'&&!m.cancelledAt);if(!sale)return;
 const modal=document.querySelector('#modal');document.querySelector('#modal-title').textContent='Cancelar venda?';
 document.querySelector('#modal-fields').innerHTML=`<p><strong>${sale.saleId?'Venda completa':esc(sale.name)}</strong> · ${money(saleLines(sale).reduce((sum,line)=>sum+movementTotal(line),0))}</p><p>${db.products.some(p=>p.id===sale.productId)?'A quantidade voltará ao estoque.':'O produto foi excluído e continuará fora do estoque disponível.'} Esta venda deixará de contar na receita e no lucro. O registro ficará marcado como cancelado.</p><p>Confirme somente se a venda foi desfeita e as bebidas permanecem ou retornaram à distribuidora. O sistema não estorna pagamentos.</p>`;
 document.querySelector('#form-error').textContent='';document.querySelector('#modal-form button[type=submit]').textContent='Confirmar cancelamento';
 document.querySelector('#modal-form').onsubmit=async event=>{event.preventDefault();if(await saveCommand('cancel_sale',{id},event.target)){modal.close();render();toast('Venda cancelada. Estoque e relatórios atualizados.');}};
 modal.showModal();document.querySelector('#cancel-modal').focus();
}
content.addEventListener?.('click',event=>{const receipt=event.target.closest('[data-receipt]');if(receipt){const sale=db.movements.find(m=>m.id===receipt.dataset.receipt&&m.type==='sale'&&!m.cancelledAt);if(sale)showReceipt(sale,{copy:true});return;}const button=event.target.closest('[data-cancel-sale]');if(button)cancelSaleModal(button.dataset.cancelSale);});
function compactList(items,limit,label){return items.slice(0,limit).join('')+(items.length>limit?`<details class="more-records"><summary>Ver mais ${items.length-limit} ${label}</summary>${items.slice(limit).join('')}</details>`:'')}
function mobileProducts(list){return `<div class="mobile-records" aria-label="Lista de produtos">${compactList(list.map(p=>`<details class="record" data-record="${esc(p.id)}"><summary><span class="record-main"><strong>${esc(p.name)}</strong><span>${money(p.price)} · ${stockBreakdown(p)}</span></span>${p.active?stock(p):'<span class="pill out">Inativo</span>'}<span class="record-chevron" aria-hidden="true">⌄</span></summary><div class="record-body"><dl><div><dt>Categoria</dt><dd>${esc(p.category)}</dd></div><div><dt>Marca</dt><dd>${esc(p.brand||'Sem marca')}</dd></div><div><dt>Código</dt><dd>${esc(p.code||'Sem código')}</dd></div><div><dt>Custo</dt><dd>${money(p.cost)}</dd></div><div><dt>Venda por unidade</dt><dd>${money(p.price)}</dd></div>${p.pack_size>1?`<div><dt>${esc(p.pack_name)} (${p.pack_size} un.)</dt><dd>${p.pack_price?money(p.pack_price):'Preço não definido'}</dd></div>`:''}<div><dt>Estoque mínimo</dt><dd>${p.min} un.</dd></div></dl><div class="actions"><button class="secondary" data-edit="${p.id}">Editar produto</button><button class="secondary" data-toggle="${p.id}">${p.active?'Inativar':'Ativar'}</button><button class="danger" data-delete="${p.id}">Excluir produto</button></div><p class="record-hint">${p.active?'Inativar mantém o histórico e impede novas movimentações.':'Ative o produto para registrar compras e vendas.'}</p></div></details>`),8,'produtos')}</div>`}
function mobileMovements(list){return `<div class="mobile-records" aria-label="Lista de movimentações">${compactList(list.map(m=>`<details class="record"><summary><span class="record-main"><strong>${esc(m.name)}</strong><span>${{sale:m.cancelledAt?'Venda cancelada':m.payment==='A receber'?'Venda em aberto':'Venda',purchase:'Compra',opening:'Estoque inicial'}[m.type]} · ${movementQuantity(m)}</span></span><strong class="record-total">${money(movementTotal(m))}</strong><span class="record-chevron" aria-hidden="true">⌄</span></summary><div class="record-body"><dl><div><dt>Data e hora</dt><dd>${date(m.date)}</dd></div>${m.itemCount>1?'':`<div><dt>Valor unitário</dt><dd>${money(m.price)}</dd></div>`}<div><dt>Quantidade</dt><dd>${movementQuantity(m)}</dd></div><div><dt>${m.type==='sale'?'Cliente':'Fornecedor'}</dt><dd>${esc(m.party||'Não informado')}</dd></div>${m.payment?`<div><dt>Pagamento</dt><dd>${esc(m.type==='sale'?salePaymentMethod(m):m.payment)}</dd></div>`:''}</dl><div class="actions">${saleAction(m)}</div><p class="record-hint">${m.cancelledAt?'Quantidade devolvida ao estoque.':'Movimentação registrada. Cancelamentos preservam o histórico.'}</p></div></details>`),3,'movimentações')}</div>`}
function groupedMovements(list){
  const sales = new Map();
  const rows = [];
  for(const movement of list){
    if(!movement.saleId){rows.push(movement);continue;}
    const existing = sales.get(movement.saleId);
    if(existing){
      existing.itemCount++;
      existing.lineTotal += movementTotal(movement);
    } else {
      const row = {...movement,itemCount:1,lineTotal:movementTotal(movement)};
      sales.set(movement.saleId,row);
      rows.push(row);
    }
  }
  for(const row of sales.values()) if(row.itemCount>1) row.name = `Venda com ${row.itemCount} itens`;
  return rows;
}
function movementTable(list){list=groupedMovements(list);if(!list.length)return empty('Registre uma compra ou venda para acompanhar suas movimentações.');return mobileMovements(list)+`<div class="table-wrap desktop-records"><table><thead><tr><th>PRODUTO / DATA</th><th>TIPO</th><th>QUANTIDADE</th><th>TOTAL</th><th>PAGAMENTO</th><th>AÇÕES / STATUS</th></tr></thead><tbody>${list.map(m=>`<tr><td class="product-name">${esc(m.name)}<small>${date(m.date)}${m.party?' · '+esc(m.party):''}</small></td><td><span class="pill ${m.type==='sale'?'':'low'}">${{sale:m.cancelledAt?'Venda cancelada':m.payment==='A receber'?'Venda em aberto':'Venda',purchase:'Compra',opening:'Estoque inicial'}[m.type]}</span></td><td>${movementQuantity(m)}</td><td>${money(movementTotal(m))}</td><td>${esc(m.type==='sale'?salePaymentMethod(m) || '—':'—')}</td><td>${saleAction(m)}</td></tr>`).join('')}</tbody></table></div>`}
function products(){
  let query = content.querySelector('.products-page #search')?.value ?? '';
  let category = content.querySelector('.products-page #category-filter')?.value ?? '';
  const previousList = content.querySelector('#product-table');
  const scrollTop = previousList?.scrollTop ?? 0;
  const scrollLeft = previousList?.scrollLeft ?? 0;
  content.innerHTML = `<div class="products-page">
    ${heading('Produtos e estoque','Todas as suas bebidas, organizadas em um só lugar.','<button id="new-product" type="button">＋ Cadastrar produto</button>')}
    <div class="card product-catalog">
      <div class="card-head"><h2 id="product-catalog-title">Catálogo de bebidas</h2><span class="badge">${db.products.length} produtos</span></div>
      <div class="toolbar">
        <input id="search" aria-label="Buscar produto" placeholder="Buscar por nome, código ou marca…">
        <select id="category-filter" aria-label="Categoria"><option value="">Todas as categorias</option>${categories.map(c=>`<option>${c}</option>`).join('')}</select>
      </div>
      <div id="product-table" role="region" tabindex="0" aria-labelledby="product-catalog-title"></div>
    </div>
  </div>`;
  const search = content.querySelector('#search');
  const filter = content.querySelector('#category-filter');
  const results = content.querySelector('#product-table');
  search.value = query;
  filter.value = category;
  content.querySelector('#new-product').onclick = ()=>productModal();
  search.oninput = filter.onchange = ()=>{
    if(query===search.value && category===filter.value) return;
    query = search.value;
    category = filter.value;
    productRows();
    results.scrollTop = 0;
  };
  productRows();
  results.scrollTop = scrollTop;
  results.scrollLeft = scrollLeft;
}
const categories=['Cervejas','Vinhos','Destilados','Espumantes','Refrigerantes','Águas','Energéticos','Sucos','Outros'];
function productRows(){
  const results = content.querySelector('#product-table');
  if(!results) return;
  const query = content.querySelector('#search').value.toLowerCase();
  const category = content.querySelector('#category-filter').value;
  const list = db.products.filter(p=>(p.name+' '+p.code+' '+p.brand).toLowerCase().includes(query) && (!category || p.category===category));
  results.innerHTML = list.length?mobileProducts(list)+`<table class="desktop-records" aria-labelledby="product-catalog-title">
    <thead><tr><th>PRODUTO</th><th>MARCA</th><th>CÓDIGO DE BARRAS</th><th>CATEGORIA</th><th>CUSTO / UN.</th><th>VENDA / UN.</th><th>ESTOQUE</th><th>STATUS</th><th>AÇÕES</th></tr></thead>
    <tbody>${list.map(p=>`<tr>
      <td class="product-name">${esc(p.name)}</td><td>${esc(p.brand || '—')}</td><td>${esc(p.code || '—')}</td>
      <td>${esc(p.category)}</td><td>${money(p.cost)}</td>
      <td>${money(p.price)}${p.pack_size>1?`<br><small>${esc(p.pack_name)} (${p.pack_size} un.): ${p.pack_price?money(p.pack_price):'sem preço'}</small>`:''}</td>
      <td>${stockBreakdown(p)}<br><small>Mínimo: ${p.min}</small></td><td>${p.active?stock(p):'<span class="pill out">Inativo</span>'}</td>
      <td><div class="actions"><button class="secondary small" data-edit="${p.id}">Editar</button><button class="secondary small" data-toggle="${p.id}">${p.active?'Inativar':'Ativar'}</button><button class="danger small" data-delete="${p.id}">Excluir produto</button></div></td>
    </tr>`).join('')}</tbody>
  </table>`:empty('Cadastre uma bebida ou ajuste os filtros para começar.');
  results.querySelectorAll('[data-delete]').forEach(button=>button.onclick=()=>deleteProductModal(button.dataset.delete));
  results.querySelectorAll('[data-edit]').forEach(button=>button.onclick=()=>productModal(button.dataset.edit));
  results.querySelectorAll('[data-toggle]').forEach(button=>button.onclick=async()=>{
    const p=db.products.find(p=>p.id===button.dataset.toggle);
    if(p && await saveCommand('set_active',{id:p.id,active:!p.active},button)) productRows();
  });
}
function deleteProductModal(id){
 const product=db.products.find(p=>p.id===id);if(!product)return;
 const modal=document.querySelector('#modal');
 document.querySelector('#modal-title').textContent='Excluir produto?';
 document.querySelector('#modal-fields').innerHTML=`<p><strong>${esc(product.name)}</strong></p><p>O produto será removido da lista de produtos e do catálogo. Seu saldo deixará de contar no estoque disponível. Compras, vendas e relatórios anteriores serão preservados.</p>`;
 document.querySelector('#form-error').textContent='';
 const submit=document.querySelector('#modal-form button[type=submit]');submit.textContent='Confirmar exclusão';
 document.querySelector('#modal-form').onsubmit=async event=>{event.preventDefault();if(await saveCommand('delete_product',{id},event.target)){modal.close();products();toast('Produto excluído. Histórico preservado.');}};
 modal.showModal();document.querySelector('#cancel-modal').focus();
}
function field(label,name,value='',type='text',extra=''){return `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`}
function closeReceipt(){
  document.querySelector('#sale-receipt').close();
  document.querySelector('#receipt-details').innerHTML = '';
}
function saleLines(sale){
  return sale.saleId?db.movements.filter(line=>line.saleId===sale.saleId):[sale];
}
function latestReceiptSale(){
  return db.movements.findLast(line=>line.type==='sale' && !line.cancelledAt);
}
function salePaymentMethod(sale,payments=receivedFor(sale.saleId)){
  return sale.payment==='A receber' || !payments.length ? sale.payment : [...new Set(payments.map(payment=>payment.method))].join(' + ');
}
function cashChangeCents(tender,totalCents){
  const amount=Number(tender);
  return tender==null || tender==='' || !Number.isFinite(amount) || amount<0?null:Math.round(amount*100)-totalCents;
}
function receiptRows(rows){
  return rows.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('');
}
function customerAddressRows(address){
  return [['Bairro',address?.neighborhood],['Rua',address?.street],['Número',address?.street_number]]
    .filter(([,value])=>typeof value==='string' && value.trim());
}
function receiptItems(lines){
  return lines.map(line=>{
    const quantity = line.packCount || line.quantity;
    const packed = line.packUnits>1;
    const gross = (cents(movementTotal(line))+cents(line.itemDiscount)+cents(line.orderDiscount))/100;
    const unitPrice = money(gross/quantity);
    const unit = packed?esc((line.packLabel || 'emb.').toLowerCase()):'un.';
    return `<li>
      <strong class="receipt-item-name">${esc(line.name)}</strong>
      <div class="receipt-item-values">
        <span>${quantity} × ${unitPrice} / ${unit}</span>
        <strong>${money(gross)}</strong>
      </div>
      ${packed?`<small>${line.packUnits} un. por embalagem</small>`:''}
      ${line.itemDiscount?`<small>Desconto do item −${money(line.itemDiscount)}</small>`:''}
    </li>`;
  }).join('');
}
function showReceipt(sale,{tender,copy=false}={}){
  const lines = saleLines(sale);
  const totalCents = lines.reduce((sum,line)=>sum+cents(movementTotal(line)),0);
  const itemDiscount = lines.reduce((sum,line)=>sum+cents(line.itemDiscount),0);
  const orderDiscount = lines.reduce((sum,line)=>sum+cents(line.orderDiscount),0);
  const payments = receivedFor(sale.saleId);
  const pending = sale.payment==='A receber';
  const paidMethods = new Map();
  for(const {method,amount} of payments){
    paidMethods.set(method,(paidMethods.get(method) || 0)+cents(amount));
  }
  if(!paidMethods.size && cashPaymentMethods.includes(sale.payment)) paidMethods.set(sale.payment,totalCents);
  const paidCents = [...paidMethods.values()].reduce((sum,amount)=>sum+amount,0);
  const paymentRows = [...paidMethods].map(([method,amount])=>[method,money(amount/100)]);
  if(pending) paymentRows.push(['Valor já pago',money(paidCents/100)],['Saldo a receber',money(Math.max(0,totalCents-paidCents)/100)]);
  if(sale.paidAt) paymentRows.push(['Quitado em',date(sale.paidAt)]);
  const cashPortion = paidMethods.get('Dinheiro') || 0;
  const change = cashPortion>0?cashChangeCents(tender,cashPortion):null;
  const reference = sale.saleId || sale.id;
  const customer = sale.party?.trim();
  const customerName = !customer || (customer==='Balcão' && !sale.customerId)?unidentifiedSaleCustomer:customer;
  const summary = [['Subtotal',money((totalCents+itemDiscount+orderDiscount)/100)]];
  if(itemDiscount) summary.push(['Descontos dos itens','−'+money(itemDiscount/100)]);
  if(orderDiscount) summary.push(['Desconto da venda','−'+money(orderDiscount/100)]);
  document.querySelector('#receipt-details').innerHTML = `
    <div class="receipt-header">
      <strong class="receipt-company">${esc(companyIdentity.name)}</strong>
      <h2 id="receipt-title">${pending?'Comprovante de venda a receber':'Comprovante de venda'}</h2>
      <p class="receipt-document-type">Documento não fiscal${copy?' · 2ª via':''}</p>
    </div>
    <dl class="receipt-rows receipt-meta">
      ${reference?`<div><dt>Venda</dt><dd title="${esc(reference)}">#${esc(reference.slice(0,8).toUpperCase())}</dd></div>`:''}
      ${receiptRows([['Data e hora',date(sale.date)],['Cliente',customerName],...customerAddressRows(sale.customerAddress)])}
    </dl>
    <h3 class="receipt-section-title">Itens da compra</h3>
    <ul class="receipt-items">${receiptItems(lines)}</ul>
    <dl class="receipt-rows receipt-summary">
      ${receiptRows(summary)}
      <div class="receipt-total"><dt>Total da venda</dt><dd>${money(totalCents/100)}</dd></div>
    </dl>
    <div class="receipt-payment">
      <h3 class="receipt-section-title">Pagamento</h3>
      ${paymentRows.length?`<dl class="receipt-rows">${receiptRows(paymentRows)}</dl>`:'<p>Forma de pagamento não informada.</p>'}
    </div>
    ${change!==null && change>=0?`<dl class="receipt-cash">
      <div><dt>Dinheiro recebido</dt><dd>${money(tender)}</dd></div>
      <div class="receipt-change"><dt>${change===0?'Pagamento exato':'Troco a devolver'}</dt><dd>${money(change/100)}</dd></div>
    </dl>`:''}
    <p class="receipt-footer">Obrigado pela preferência!</p>`;
  const dialog = document.querySelector('#sale-receipt');
  const width = document.querySelector('#receipt-width');
  const updateReceiptWidth = ()=>{dialog.dataset.width=width.value;};
  width.onchange = updateReceiptWidth;
  updateReceiptWidth();
  document.querySelector('#print-receipt').onclick = ()=>{updateReceiptWidth();window.print();};
  dialog.showModal();
}


function customers(){
  const readPanel = panel=>{
    const results = content.querySelector('#customer-'+panel+'-results');
    return {
      query:content.querySelector('#customer-'+panel+'-search')?.value ?? '',
      top:results?.scrollTop ?? 0,
      left:results?.scrollLeft ?? 0
    };
  };
  const directoryView = readPanel('directory');
  const notesView = readPanel('note');
  const registered = db.customers || [];
  const nameById = new Map(registered.map(customer=>[customer.id,customer.name]));
  const notes = (db.suspended || []).filter(note=>typeof note?.id==='string' && Array.isArray(note.payload?.items)).map(note=>{
    const {party,customerId,items,orderDiscount} = note.payload;
    const knownTotal = items.every(item=>Number.isSafeInteger(item?.quantity) && item.quantity>0 && Number.isFinite(item.price) && item.price>0);
    const total = knownTotal?checkoutTotals(items,orderDiscount).total/100:null;
    const name = typeof party==='string'?party.trim():'';
    return {id:note.id,name:name || nameById.get(customerId) || unidentifiedSaleCustomer,lines:items.length,total,updated:note.updated_at || note.created_at};
  }).sort((a,b)=>new Date(b.updated)-new Date(a.updated));
  content.innerHTML = `<div class="customers-page">
    ${heading('Clientes','Consulte e edite as notas em aberto de cada cliente.','<button id="customer-receivables" class="secondary" type="button">Recebimentos</button>')}
    <div class="customers-workspace">
      <div id="customer-directory" class="card customer-directory" aria-labelledby="customer-directory-title">
        <div class="card-head">
          <h2 id="customer-directory-title">Clientes cadastrados</h2>
          <button id="customer-register" type="button" class="secondary small">Cadastrar cliente</button>
        </div>
        <div class="toolbar"><label class="customers-search">Buscar por nome ou telefone<input id="customer-directory-search" type="search" autocomplete="off"></label></div>
        <div id="customer-directory-results" class="customer-panel-results" role="region" tabindex="0" aria-label="Resultados de clientes cadastrados"></div>
      </div>
      <div class="card customer-notes" aria-labelledby="open-notes-title">
        <div class="card-head"><h2 id="open-notes-title">Notas em aberto</h2></div>
        <div class="toolbar"><label class="customers-search">Buscar por cliente ou número da nota<input id="customer-note-search" type="search" autocomplete="off"></label></div>
        <div id="customer-note-results" class="customer-panel-results" role="region" tabindex="0" aria-label="Resultados de notas em aberto"></div>
      </div>
    </div>
  </div>`;
  const directoryResults = content.querySelector('#customer-directory-results');
  const noteResults = content.querySelector('#customer-note-results');
  const normalized = value=>value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  const digits = value=>String(value ?? '').replace(/\D/g,'');
  const paintDirectory = query=>{
    const term = normalized(query.trim());
    const phoneTerm = /^[\d+().\s-]+$/.test(term)?digits(term):'';
    const matches = registered.filter(customer=>normalized(customer.name).includes(term)
      || (phoneTerm && digits(customer.phone).includes(phoneTerm)));
    directoryResults.innerHTML = matches.length?`<ul class="customer-directory-list" role="list">
      ${matches.map(customer=>`<li>
        <div class="customer-directory-details">
          <strong>${esc(customer.name)}</strong>
          ${customer.phone?`<small>${esc(customer.phone)}</small>`:''}
          ${customerAddressRows(customer).length?`<small>${customerAddressRows(customer).map(([label,value])=>esc(label+': '+value)).join(' · ')}</small>`:''}
        </div>
        <div class="customer-directory-actions">
          <button class="secondary small" type="button" data-customer-id="${esc(customer.id)}" data-customer-action="edit" aria-label="Editar cliente ${esc(customer.name)}">Editar</button>
          <button class="danger small" type="button" data-customer-id="${esc(customer.id)}" data-customer-action="delete" aria-label="Excluir cliente ${esc(customer.name)}">Excluir</button>
        </div>
      </li>`).join('')}
    </ul>`:`<p class="customers-empty" role="status">${term?'Nenhum cliente encontrado.':'Nenhum cliente cadastrado.'}</p>`;
  };
  const paintNotes = query=>{
    const term = normalized(query.trim());
    const matches = notes.filter(note=>normalized(note.name).includes(term) || note.id.toLowerCase().includes(term));
    noteResults.innerHTML = matches.length?`<table aria-labelledby="open-notes-title"><thead><tr>
      <th scope="col">Nota</th><th scope="col">Cliente</th><th scope="col">Última alteração</th><th scope="col">Itens</th><th scope="col">Total</th><th scope="col">Ações</th>
    </tr></thead><tbody>${matches.map(note=>`<tr>
      <td>${esc(note.id.slice(0,8))}</td><td class="product-name">${esc(note.name)}</td><td>${note.updated?date(note.updated):'—'}</td><td>${note.lines}</td><td><strong>${note.total===null?'—':money(note.total)}</strong></td>
      <td><button class="secondary small" type="button" aria-label="Editar nota de ${esc(note.name)}" data-edit-note="${esc(note.id)}">Editar nota</button></td>
    </tr>`).join('')}</tbody></table>`:`<p class="customers-empty" role="status">${term?'Nenhuma nota encontrada para esta busca.':'Nenhuma nota em aberto.'}</p>`;
  };
  const bindSearch = (selector,results,view,paint)=>{
    const input = content.querySelector(selector);
    let query = view.query;
    input.value = query;
    paint(query);
    results.scrollTop = view.top;
    results.scrollLeft = view.left;
    input.oninput = ()=>{
      if(input.value===query) return;
      query = input.value;
      paint(query);
      results.scrollTop = 0;
    };
  };
  bindSearch('#customer-directory-search',directoryResults,directoryView,paintDirectory);
  bindSearch('#customer-note-search',noteResults,notesView,paintNotes);
  noteResults.onclick = event=>{
    const button = event.target.closest('[data-edit-note]');
    if(button) resumeOpenNote(button.dataset.editNote);
  };
  content.querySelector('#customer-directory').onclick = event=>{
    const button = event.target.closest('[data-customer-action]');
    const customer = button && registered.find(row=>row.id===button.dataset.customerId);
    if(!customer) return;
    if(button.dataset.customerAction==='edit') customerModal(customer);
    else deleteCustomerModal(customer);
  };
  content.querySelector('#customer-register').onclick = ()=>customerModal();
  content.querySelector('#customer-receivables').onclick = receivablesModal;
}

function customerModal(customer){
  const body = `<div class="form-grid">
    ${field('Nome','name',customer?.name ?? '','text','required maxlength="150" autofocus')}
    ${field('Telefone (opcional)','phone',customer?.phone ?? '','tel','maxlength="30"')}
    <fieldset class="customer-address-form wide">
      <legend>Endereço (opcional)</legend>
      <div class="customer-address-fields">
        ${field('Bairro','neighborhood',customer?.neighborhood ?? '','text','maxlength="100" autocomplete="address-level3"')}
        ${field('Rua','street',customer?.street ?? '','text','maxlength="150" autocomplete="address-line1"')}
        ${field('Número','street_number',customer?.street_number ?? '','text','maxlength="20"')}
      </div>
    </fieldset>
  </div>`;
  counterModal(customer?'Editar cliente':'Cadastrar cliente',body,customer?'Salvar alterações':'Cadastrar cliente',async(form,modal)=>{
    const error = document.querySelector('#form-error');
    error.textContent = '';
    const name = form.elements.name.value.trim();
    if(!name){error.textContent='Informe o nome do cliente.';form.elements.name.focus();return;}
    const payload = {name,phone:form.elements.phone.value.trim(),
      neighborhood:form.elements.neighborhood.value.trim(),street:form.elements.street.value.trim(),
      street_number:form.elements.street_number.value.trim(),...(customer?{id:customer.id}:{})};
    if(await saveCommand('customer_save',payload,form)){
      modal.close();
      render();
      toast(customer?'Cliente atualizado.':'Cliente cadastrado.');
    } else error.textContent=form.adegaError;
  });
}
function deleteCustomerModal(customer){
  const body = `<div class="customer-delete-prompt"><p>Excluir o cadastro de <strong>${esc(customer.name)}</strong>?</p>
    <p>As notas e as vendas anteriores ficam disponíveis com o nome que foi registrado.</p></div>`;
  counterModal('Excluir cliente',body,'Excluir cliente',async(form,modal)=>{
    const error = document.querySelector('#form-error');
    error.textContent = '';
    if(await saveCommand('delete_customer',{id:customer.id},form)){
      modal.close();
      render();
      toast('Cadastro do cliente excluído.');
    } else error.textContent=form.adegaError;
  });
  document.querySelector('#cancel-modal').focus();
}
function receivedFor(saleId){
  return saleId?(db.payments || []).filter(payment=>payment.sale_id===saleId):[];
}
function outstanding(sale){
  return (Math.round(movementTotal(sale)*100)-receivedFor(sale.saleId).reduce((sum,p)=>sum+Math.round(p.amount*100),0))/100;
}
function receivablesModal(){
  const modal = document.querySelector('#modal');
  const form = document.querySelector('#modal-form');
  const fields = document.querySelector('#modal-fields');
  const shift = (db.cashShifts || []).find(row=>!row.closed_at);
  const pending = groupedMovements([...db.movements].reverse().filter(m=>m.saleId&&m.payment==='A receber'&&!m.cancelledAt));
  document.querySelector('#modal-title').textContent = 'Vendas a receber';
  document.querySelector('#form-error').textContent = '';
  const submit = form.querySelector('button[type=submit]');
  submit.hidden = false;
  submit.textContent = 'Registrar recebimento';
  fields.innerHTML = `<label>Buscar por cliente ou referência<input id="open-sales-search" type="search" autocomplete="off"></label>
    <div id="open-sales-results" class="table-wrap"></div>
    <p id="open-sales-summary" role="status"></p>
    ${field('Valor a receber (R$)','amount','','number','required min="0.01" step="0.01"')}
    <label>Forma de recebimento<select name="method"><option>Pix</option><option>Dinheiro</option><option>Cartão de débito</option><option>Cartão de crédito</option></select></label>`;
  const search = fields.querySelector('#open-sales-search');
  const results = fields.querySelector('#open-sales-results');
  const paint = ()=>{
    const term = search.value.trim().toLowerCase();
    const rows = pending.filter(m=>[m.party,m.saleId].some(value=>value.toLowerCase().includes(term)));
    results.innerHTML = rows.length?`<table><thead><tr><th>Selecionar</th><th>Cliente</th><th>Data</th><th>Saldo</th></tr></thead><tbody>${rows.map(m=>`<tr>
      <td><input type="radio" name="ticket" value="${esc(m.saleId)}" aria-label="Venda de ${esc(m.party)}, ${money(outstanding(m))}"></td>
      <td>${esc(m.party)}<small> · ${esc(m.saleId.slice(0,8))}</small></td><td>${date(m.date)}</td><td>${money(outstanding(m))}</td>
    </tr>`).join('')}</tbody></table>`:'<p>Nenhuma venda a receber encontrada.</p>';
  };
  search.oninput = ()=>{paint();form.elements.amount.value='';fields.querySelector('#open-sales-summary').textContent='';};
  results.onchange = event=>{
    const selected=pending.find(row=>row.saleId===event.target.value);
    if(!selected) return;
    const amount=outstanding(selected);
    form.elements.amount.value=amount.toFixed(2);
    form.elements.amount.max=amount;
    const sameCustomer=row=>selected.customerId?row.customerId===selected.customerId:!row.customerId && row.party.toLowerCase()===selected.party.toLowerCase();
    const balance=pending.filter(sameCustomer).reduce((sum,row)=>sum+outstanding(row),0);
    fields.querySelector('#open-sales-summary').textContent='Saldo total a receber deste cliente: '+money(balance);
  };
  paint();
  form.onsubmit = async event=>{
    event.preventDefault();
    const id = fields.querySelector('input[name=ticket]:checked')?.value;
    if(!id){document.querySelector('#form-error').textContent='Selecione uma venda a receber.';return;}
    const amount=form.elements.amount.valueAsNumber;
    if(!Number.isFinite(amount) || amount<=0) return;
    const payment=form.elements.method.value;
    if(payment==='Dinheiro' && !shift){document.querySelector('#form-error').textContent='Abra o caixa antes de receber em dinheiro.';return;}
    if(await saveCommand('receive_sale',{id,payment,amount,...(payment==='Dinheiro'?{cashShiftId:shift.id}:{})},form)){
      modal.close();
      const sale = db.movements.find(m=>m.saleId===id);
      document.querySelector('#pos-checkout')?.adegaRefresh?.();
      if(sale) showReceipt(sale);
      toast('Recebimento registrado.');
    } else document.querySelector('#form-error').textContent=form.adegaError;
  };
  modal.showModal();
}


function counterModal(title,body,submitLabel,onSubmit){
  const modal=document.querySelector('#modal');
  const form=document.querySelector('#modal-form');
  document.querySelector('#modal-title').textContent=title;
  document.querySelector('#modal-fields').innerHTML=body;
  document.querySelector('#form-error').textContent='';
  const submit = form.querySelector('button[type=submit]');
  submit.hidden=false;
  submit.textContent=submitLabel;
  form.onsubmit=event=>{event.preventDefault();onSubmit(form,modal);};
  modal.showModal();
}
function recoverNoteLine(line){
  if(!line || !['unit','pack'].includes(line.mode) || typeof line.id!=='string' || !Number.isSafeInteger(line.quantity) || line.quantity<1) return null;
  const product=db.products.find(p=>p.id===line.id);
  const isPack=line.mode==='pack';
  const price=Number(line.price ?? (isPack?product?.pack_price:product?.price) ?? 0);
  const packSize=Number(isPack?(line.packSize ?? product?.pack_size ?? 2):1);
  if(!Number.isFinite(price) || price<0 || !Number.isSafeInteger(packSize) || packSize<(isPack?2:1)) return null;
  return {id:line.id,mode:line.mode,quantity:line.quantity,price,packSize,discount:line.discount || 0,name:line.name || product?.name || 'Produto indisponível',label:line.packLabel || line.label || (isPack?(product?.pack_name || 'Caixa'):'Unidade')};
}
function resumeOpenNote(id){
  if(busy) return;
  const draft=checkoutDraft ?? loadCheckoutDraft();
  const note=(db.suspended || []).find(row=>row.id===id);
  const editingSameNote = draft?.suspendedId===id;
  const versionChanged = editingSameNote && note && (draft.suspendedVersion ?? null)!==(note.version ?? null);
  if(!editingSameNote || versionChanged){
    if(hasCheckoutDraft(draft)){
      if(!editingSameNote || draft.pending){
        toast('Volte a Vendas para salvar, finalizar ou cancelar a nota atual.');
        return;
      }
      if(!window.confirm('A nota foi atualizada. Descartar as alterações locais e abrir a versão mais recente?')) return;
    }
    if(!Array.isArray(note?.payload?.items)){toast('Nota em aberto indisponível.');return;}
    const {items,removedItems,party,payment,customerId,orderDiscount}=note.payload;
    const restoredItems=items.map(recoverNoteLine);
    if(restoredItems.some(item=>!item)){toast('Esta nota tem itens inválidos. Confira os dados no atendimento.');return;}
    checkoutDraft={
      ...emptyCheckoutDraft(),items:restoredItems,removedItems:Array.isArray(removedItems)?removedItems:[],party:String(party || ''),
      payment:[...cashPaymentMethods,'Dividido','A receber'].includes(payment)?payment:'Pix',orderDiscount:orderDiscount ?? 0,
      customerId:(db.customers || []).some(c=>c.id===customerId)?customerId:'',suspendedId:id,suspendedVersion:note.version ?? null
    };
  } else checkoutDraft=draft;
  persistCheckoutDraft(checkoutDraft,db.accountId);
  if(location.hash==='#vendas') render();
  else location.hash='vendas';
}

function pointOfSale(){
  let shift = (db.cashShifts || []).find(row=>!row.closed_at);
  const accountId = db.accountId;
  const recovered = checkoutDraft?null:loadCheckoutDraft();
  const draft = checkoutDraft ??= recovered || emptyCheckoutDraft();
  draft.scanMode = draft.scanMode==='pack'?'pack':'unit';
  const showRecoveryNotice = Boolean(recovered && !draft.pending);
  const keys = {
    help:'F1', search:'F2', browse:'Shift+F2', scanMode:'F3', quantity:'F4', discount:'Shift+F4',
    customers:salesNavigationShortcut, save:'Shift+F8', finish:'F9', shift:'Shift+F9'
  };
  const keycap = (key,decorative=true)=>`<kbd class="pos-keycap"${decorative?' aria-hidden="true"':''}>${key.replace('+',' + ')}</kbd>`;
  const shortcutHelp = [
    [keys.help,'Consultar atalhos', 'Shift+F1'],
    [keys.search,'Voltar ao campo de código de barras ou busca'],
    [keys.browse,'Abrir a busca de produtos'],
    [keys.scanMode,'Alternar leitura por unidade ou caixa/fardo'],
    [keys.quantity,'Editar quantidade do último item'],
    [keys.discount,'Abrir descontos da venda'],
    [keys.customers,'Abrir Clientes ou voltar para Vendas'],
    [keys.save,'Deixar a nota em aberto'],
    [keys.finish,'Finalizar a venda'],
    [keys.shift,'Abrir ou fechar o caixa'],
    ['Esc','Voltar à busca ou fechar uma janela']
  ];
  const storeDraft = ()=>persistCheckoutDraft(draft,accountId);
  const syncDraftCustomer = ()=>{
    if(!draft.customerId || draft.pending) return;
    const customer = (db.customers || []).find(row=>row.id===draft.customerId);
    if(customer && customer.name===draft.party) return;
    if(customer) draft.party=customer.name;
    else draft.customerId='';
    storeDraft();
  };
  syncDraftCustomer();
  const customerOptions = ()=>{
    const customers=db.customers || [];
    return '<option value="">Digitar nome</option>'+(customers.length
      ? customers.map(c=>`<option value="${esc(c.id)}">${esc(c.name)}${c.phone?' · '+esc(c.phone):''}</option>`).join('')
      : '<option disabled>Nenhum cliente cadastrado</option>');
  };
  let displayedCustomers = customerOptions();
  const {name:brandName, logo:brandLogo} = companyIdentity;
  content.innerHTML = `<form id="pos-checkout" class="pos-terminal" aria-label="Vendas">
    <div class="pos-workspace">
      <div class="pos-brand">
        <img id="pos-brand-logo" src="${esc(brandLogo)}" alt="${esc(brandName)}" width="240" height="240">
      </div>
      <div class="pos-items">
        <div class="pos-panel-title">
          <div class="pos-panel-heading">
            <h1>${draft.suspendedId?'Editar nota em aberto':'Vendas'}</h1><span id="pos-count" aria-live="polite">0 itens</span>
          </div>
          <div class="pos-panel-actions">
            <a id="pos-customers" href="#clientes" class="secondary pos-panel-action pos-icon-action" aria-keyshortcuts="${keys.customers}">
              <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><circle cx="12" cy="7" r="4"/><path d="M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2"/></svg>
              Clientes ${keycap(keys.customers)}
            </a>
            <button id="pos-shortcuts-open" class="secondary pos-panel-action" type="button" aria-haspopup="dialog" aria-controls="pos-shortcuts" aria-keyshortcuts="${keys.help} Shift+F1">Atalhos ${keycap(keys.help)}</button>
          </div>
        </div>
        <div id="pos-cart" class="table-wrap" tabindex="0" aria-label="Itens da venda" aria-keyshortcuts="${keys.quantity}"></div>
      </div>
    </div>
    <div class="pos-console">
      <div class="pos-lookup" id="pos-lookup">
        <label for="pos-search">Código de barras, nome ou categoria ${keycap(keys.search)}</label>
        <div class="pos-lookup-controls">
          <input id="pos-search" type="search" autocomplete="off" spellcheck="false" aria-keyshortcuts="${keys.search}" placeholder="Escaneie para adicionar ou digite para buscar">
          <div class="pos-scan-mode" role="group" aria-label="Modo de leitura" aria-keyshortcuts="${keys.scanMode}">
            <button id="pos-scan-unit" type="button" aria-pressed="${draft.scanMode==='unit'}">Unidade</button>
            <button id="pos-scan-pack" type="button" aria-pressed="${draft.scanMode==='pack'}">Caixa / fardo</button>
            ${keycap(keys.scanMode)}
          </div>
          <button class="secondary" id="pos-browse" type="button" aria-haspopup="dialog" aria-controls="pos-product-picker" aria-keyshortcuts="${keys.browse}">Buscar produtos ${keycap(keys.browse)}</button>
        </div>
        <div class="pos-catalog-panel" id="pos-catalog-panel" hidden>
          <button class="secondary" id="pos-category-suggestion" type="button" aria-haspopup="dialog" aria-controls="pos-product-picker" hidden></button>
          <div id="pos-results" class="table-wrap" tabindex="0" aria-label="Resultados da busca de produtos"></div>
        </div>
      </div>
      <div class="pos-total"><span>Total a pagar</span><strong id="pos-total" aria-live="polite">${money(0)}</strong></div>
      <div class="pos-payment-fields">
        <label>Cliente cadastrado<select name="customerId" aria-label="Lista de clientes" data-picker-placeholder="Lista de clientes">${displayedCustomers}</select></label>
        ${field('Nome do cliente','party',draft.party,'text','maxlength="150" autocomplete="off" placeholder="Digite o nome"')}
        <label>Pagamento<select name="payment"><option>Pix</option><option>Dinheiro</option><option>Cartão de débito</option><option>Cartão de crédito</option><option value="Dividido">Pagamento dividido</option><option>A receber</option></select></label>
      </div>
      <div class="pos-totals" role="group" aria-label="Detalhes do pagamento">
        <dl id="pos-discount-summary" class="pos-money-details" hidden>
          <div><dt>Subtotal</dt><dd id="pos-subtotal"></dd></div>
          <div><dt>Descontos</dt><dd id="pos-discount-total"></dd></div>
        </dl>
        <div id="pos-tender" hidden>
          ${field('Valor recebido (R$)','tender',draft.tender,'number','min="0" step="0.01" inputmode="decimal"')}
          <div id="pos-change-card" role="status" aria-atomic="true">
            <span id="pos-change-label">Troco a devolver</span><strong id="pos-change">—</strong>
          </div>
        </div>
        <div id="pos-split-controls" hidden>
          <span id="pos-split-status" role="status"></span>
          <button id="pos-split" class="secondary small" type="button" aria-haspopup="dialog">Informar pagamentos</button>
        </div>
      </div>
      <div class="pos-action-bar">
        <div class="pos-tools actions" role="group" aria-label="Funções do caixa">
          <button class="secondary pos-icon-action pos-shortcut-action" id="pos-shift" type="button" aria-haspopup="dialog" aria-controls="modal" aria-keyshortcuts="${keys.shift}" data-cash-action="${shift?'close':'open'}">
            <svg class="pos-shift-open-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="1"/><path d="M8 11V7a4 4 0 0 1 8 0M12 15v2"/></svg>
            <svg class="pos-shift-close-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="1"/><path d="M8 11V7a4 4 0 0 1 8 0v4m-4 4v2"/></svg>
            <span id="pos-shift-label">${shift?'Fechar caixa':'Abrir caixa'}</span>
            ${keycap(keys.shift)}
          </button>
          <button class="secondary pos-icon-action" id="pos-withdrawal" type="button" aria-haspopup="dialog" aria-controls="modal">
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="M13 16H3V4h18v8M18 12v9m-3-3 3 3 3-3"/><circle cx="11" cy="10" r="2"/></svg>
            Sangria de caixa
          </button>
          <button class="secondary pos-icon-action" id="pos-last-receipt" type="button" aria-haspopup="dialog" aria-controls="sale-receipt" title="Segunda via do último comprovante">
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="m6 3 2 2 2-2 2 2 2-2 2 2 2-2v18l-2-2-2 2-2-2-2 2-2-2-2 2V3m3 6h6m-6 4h6"/></svg>
            Segunda via
          </button>
        </div>
        <div class="pos-final actions">
          <button id="pos-discount" class="secondary pos-icon-action pos-shortcut-action" type="button" aria-haspopup="dialog" aria-keyshortcuts="${keys.discount}" hidden>
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="M19 5 5 19"/><circle cx="7" cy="7" r="2"/><circle cx="17" cy="17" r="2"/></svg>
            <span>Desconto</span>
            ${keycap(keys.discount)}
          </button>
          <button id="pos-clear" class="pos-icon-action" type="button" hidden>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>
            ${draft.suspendedId?'Cancelar edição':'Cancelar nota'}
          </button>
          <button id="pos-save-note" class="secondary pos-icon-action pos-shortcut-action" type="button" aria-keyshortcuts="${keys.save}" hidden>
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="M11 21H5V3h9l4 4v4M14 3v5h4M8 11h4"/><circle cx="17.5" cy="17.5" r="4.5"/><path d="M17.5 15v2.5h2"/></svg>
            <span id="pos-save-note-label">Deixar em aberto</span>
            ${keycap(keys.save)}
          </button>
          <button id="pos-finish" class="pos-icon-action pos-shortcut-action" type="submit" aria-keyshortcuts="${keys.finish}" hidden>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>
            <span id="pos-finish-label">Finalizar venda</span>
            ${keycap(keys.finish)}
          </button>
        </div>
      </div>
    </div>
  </form>
  <div class="pos-notices">
    ${saleNotice('pos-feedback','Fechar aviso da venda','alert')}
    ${saleNotice('pos-search-status','Fechar aviso da busca')}
    ${saleNotice('pos-toast','Fechar aviso do caixa')}
    ${showRecoveryNotice?`<div id="pos-recovery-notice" class="pos-notice">
      <p role="status">Venda recuperada nesta aba.</p>
      <button id="pos-dismiss-recovery" class="secondary pos-notice-dismiss" type="button" aria-label="Fechar aviso de venda recuperada">×</button>
    </div>`:''}
  </div>
  <dialog id="pos-shortcuts" aria-labelledby="pos-shortcuts-title">
    <div class="modal-heading">
      <h2 id="pos-shortcuts-title">Atalhos do caixa</h2>
      <form method="dialog"><button class="icon-button" aria-label="Fechar atalhos" autofocus>×</button></form>
    </div>
    <dl class="pos-shortcut-list">
      ${shortcutHelp.map(([key,label,alternative])=>`<div>
        <dt>${keycap(key,false)}${alternative?' ou '+keycap(alternative,false):''}</dt><dd>${label}</dd>
      </div>`).join('')}
    </dl>
  </dialog>
  <dialog id="pos-product-picker" class="pos-product-picker" aria-labelledby="pos-picker-title">
    <div class="pos-picker-heading">
      <h2 id="pos-picker-title">Buscar produtos</h2>
      <button class="icon-button" id="pos-picker-close" type="button" aria-label="Fechar busca de produtos">×</button>
    </div>
    <div class="pos-picker-filters">
      <label>Buscar produto · <span id="pos-picker-scan-mode">${draft.scanMode==='pack'?'Caixa / fardo':'Unidade'}</span> ${keycap(keys.scanMode)}<input id="pos-picker-search" type="search" autocomplete="off" spellcheck="false" placeholder="Nome, marca ou código"></label>
      <label>Categoria<select id="pos-picker-category"></select></label>
    </div>
    <p id="pos-picker-status" role="status"></p>
    <div id="pos-picker-results" class="table-wrap" tabindex="0" aria-label="Produtos encontrados"></div>
    <div class="pos-notices">${saleNotice('pos-picker-feedback','Fechar aviso da busca de produtos','alert')}</div>
  </dialog>`;

  const find = selector=>document.querySelector(selector);
  const search = find('#pos-search');
  const scanUnit = find('#pos-scan-unit');
  const scanPack = find('#pos-scan-pack');
  const form = find('#pos-checkout');
  const shortcutsButton = find('#pos-shortcuts-open');
  const shortcutsDialog = find('#pos-shortcuts');
  const customersLink = find('#pos-customers');
  const finishButton = find('#pos-finish');
  const results = find('#pos-results');
  const lookup = find('#pos-lookup');
  const catalogPanel = find('#pos-catalog-panel');
  const browse = find('#pos-browse');
  const categorySuggestion = find('#pos-category-suggestion');
  const picker = find('#pos-product-picker');
  const pickerSearch = find('#pos-picker-search');
  const pickerCategory = find('#pos-picker-category');
  const pickerStatus = find('#pos-picker-status');
  const pickerFeedback = find('#pos-picker-feedback');
  const pickerResults = find('#pos-picker-results');
  const cart = find('#pos-cart');
  const feedback = find('#pos-feedback');
  const searchStatus = find('#pos-search-status');
  const searchDismiss = find('#pos-search-status-dismiss');
  for(const [button,text,focus] of [
    [find('#pos-feedback-dismiss'),feedback,search],
    [searchDismiss,searchStatus,search],
    [find('#pos-picker-feedback-dismiss'),pickerFeedback,pickerSearch],
  ]){
    button.onclick = ()=>{
      text.textContent='';
      focus.focus({preventScroll:true});
    };
  }
  if(showRecoveryNotice){
    const recoveryNotice = find('#pos-recovery-notice');
    const dismissRecovery = find('#pos-dismiss-recovery');
    const hideRecoveryNotice = (restoreFocus=false)=>{
      const moveFocus = restoreFocus || document.activeElement===dismissRecovery;
      recoveryNotice.hidden = true;
      if(moveFocus) search.focus();
    };
    const recoveryTimer = setTimeout(hideRecoveryNotice,6000);
    dismissRecovery.onclick = ()=>{
      clearTimeout(recoveryTimer);
      hideRecoveryNotice(true);
    };
  }
  const items = draft.items;
  const shiftButton = find('#pos-shift');
  const shiftLabel = find('#pos-shift-label');
  const lastReceipt = find('#pos-last-receipt');
  const updateLastReceipt = ()=>{lastReceipt.disabled=!latestReceiptSale();};
  updateLastReceipt();
  form.adegaRefresh = ()=>{
    updateLastReceipt();
    if(results.contains(document.activeElement)) return false;
    if(!catalogPanel.hidden) paintResults();
    shift = (db.cashShifts || []).find(row=>!row.closed_at);
    shiftButton.dataset.cashAction = shift?'close':'open';
    shiftLabel.textContent = shift?'Fechar caixa':'Abrir caixa';
    const updatedCustomers = customerOptions();
    if(updatedCustomers!==displayedCustomers && !draft.pending){
      syncDraftCustomer();
      const select = form.elements.customerId;
      select.innerHTML = updatedCustomers;
      select.value = draft.customerId;
      form.elements.party.value = draft.party;
      form.elements.party.readOnly = Boolean(draft.customerId);
      displayedCustomers = updatedCustomers;
    }
    return updatedCustomers===displayedCustomers;
  };
  if(form.elements){
    form.elements.payment.value = draft.payment;
    form.elements.customerId.value = draft.customerId;
    form.elements.party.readOnly = Boolean(draft.customerId);
  }
  const normalized = value=>String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  const activeProducts = ()=>db.products.filter(product=>product.active);

  form.oninput = event=>{
    if(event.target.matches?.('[data-quantity]')) event.target.setCustomValidity('');
    if(!['tender','party','payment','customerId'].includes(event.target.name)) return;
    if(event.target.name==='tender'){draft.tender=event.target.value;updateTotal();}
    if(event.target.name==='party') draft.party = event.target.value;
    if(event.target.name==='payment'){
      draft.payment = event.target.value;
      updateTotal();
    }
    if(event.target.name==='customerId'){
      draft.customerId = event.target.value;
      const customer = (db.customers || []).find(c=>c.id===draft.customerId);
      if(customer) draft.party = customer.name;
      form.elements.party.value = draft.party;
      form.elements.party.readOnly = Boolean(customer);
    }
    storeDraft();
  };
  shiftButton.onclick=cashShiftModal;
  find('#pos-withdrawal').onclick=cashWithdrawalModal;
  find('#pos-discount').onclick=openDiscounts;
  find('#pos-split').onclick=openSplitPayment;
  lastReceipt.onclick=()=>{
    const sale=latestReceiptSale();
    if(!sale) return;
    showReceipt(sale,{copy:true});
  };
  find('#pos-clear').onclick=()=>{
    if(busy || draft.pending || !hasCheckoutDraft(draft)) return;
    if(!window.confirm(draft.suspendedId?'Cancelar a edição e descartar as alterações desde o último salvamento?':'Cancelar a nota atual e descartar os itens?')) return;
    const editingNote=Boolean(draft.suspendedId);
    resetDraft();
    if(editingNote) location.hash='clientes';
    else render();
  };
  find('#pos-save-note').onclick=async event=>{
    if(busy || !hasCheckoutDraft(draft) || (draft.pending && draft.pending.action!=='save_open_note')) return;
    if(!draft.pending){
      for(const input of cart.querySelectorAll('[data-quantity]')){
        if(input.valueAsNumber!==items[input.dataset.quantity].quantity && !commitCartQuantity(input)){
          input.reportValidity();
          return;
        }
      }
    }
    const party=draft.pending?.payload.party ?? form.elements.party.value.trim();
    if(!party){feedback.textContent='Informe o nome do cliente para deixar a nota em aberto.';form.elements.party.focus();return;}
    if(!draft.pending && items.length && (draft.orderDiscount || items.some(item=>item.discount))){
      const error=discountError(items,draft.orderDiscount);
      if(error){feedback.textContent=error;return;}
    }
    const payload=draft.pending?.payload ?? {
      party,customerId:draft.customerId || null,payment:draft.payment,items:items.map(noteLine),removedItems:draft.removedItems,
      ...(draft.orderDiscount?{orderDiscount:draft.orderDiscount}:{}),
      ...(draft.suspendedId?{id:draft.suspendedId,version:draft.suspendedVersion}:{})
    };
    if(await submitSaleAction('save_open_note',payload,event.currentTarget)){
      if(form.isConnected) render();
      toast('Nota salva em Clientes → Notas em aberto.');
    }
  };
  const focusSearch = ()=>{
    setLookupOpen(false);
    search.focus();
    search.select?.();
  };
  const commitFocusedQuantity = ()=>{
    const focused = document.activeElement;
    if(!focused?.matches('[data-quantity]') || commitCartQuantity(focused)) return true;
    focused.reportValidity();
    return false;
  };
  function selectScanMode(mode){
    if(busy || draft.pending || !commitFocusedQuantity()) return;
    cancelBarcode();
    draft.scanMode=mode;
    scanUnit.setAttribute('aria-pressed',String(mode==='unit'));
    scanPack.setAttribute('aria-pressed',String(mode==='pack'));
    find('#pos-picker-scan-mode').textContent=mode==='pack'?'Caixa / fardo':'Unidade';
    storeDraft();
    if(picker.open){pickerSearch.focus();pickerSearch.select?.();}
    else focusSearch();
  }
  const toggleScanMode = ()=>selectScanMode(draft.scanMode==='pack'?'unit':'pack');
  scanUnit.onclick = ()=>selectScanMode('unit');
  scanPack.onclick = ()=>selectScanMode('pack');
  picker.onkeydown = event=>{
    if(event.key!==keys.scanMode || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if(!event.repeat) toggleScanMode();
  };
  customersLink.onclick = event=>{
    if(!commitFocusedQuantity()) event.preventDefault();
  };
  shortcutsButton.onclick = ()=>shortcutsDialog.showModal();
  shortcutsDialog.onclose = ()=>shortcutsButton.focus({preventScroll:true});
  const shortcuts = new Map([
    [keys.help,()=>shortcutsButton.click()],
    ['Shift+F1',()=>shortcutsButton.click()],
    [keys.search,focusSearch],
    ['Escape',focusSearch],
    [keys.browse,()=>browse.click()],
    [keys.scanMode,toggleScanMode],
    [keys.quantity,()=>{
      if(!draft.pending) [...cart.querySelectorAll('[data-quantity]')].at(-1)?.focus();
    }],
    [keys.discount,()=>find('#pos-discount').click()],
    [keys.customers,()=>customersLink.click()],
    [keys.save,()=>{
      const save=find('#pos-save-note');
      if(!save.hidden) save.click();
    }],
    [keys.finish,()=>{
      if(!finishButton.hidden && !finishButton.disabled && commitFocusedQuantity()) form.requestSubmit(finishButton);
    }],
    [keys.shift,()=>shiftButton.click()],
  ]);
  form.adegaKeydown = event=>{
    const action = shortcuts.get(event.shiftKey?'Shift+'+event.key:event.key);
    if(action){
      event.preventDefault();
      if(!event.repeat && !busy) action();
    }
  };

  function setLookupOpen(open){
    catalogPanel.hidden = !open;
  }
  lookup.onfocusout = event=>{
    if(event.relatedTarget && event.relatedTarget!==searchDismiss && !lookup.contains(event.relatedTarget)) setLookupOpen(false);
  };

  function productCategories(){
    const options = new Map();
    for(const product of activeProducts()){
      const label = String(product.category ?? '').trim();
      const key = normalized(label);
      if(label && !options.has(key)) options.set(key,label);
    }
    return options;
  }
  function matchingCategory(query){
    if(!query || /^\d+$/.test(query)) return '';
    const options = productCategories();
    if(options.has(query)) return query;
    const singular = value=>value.replace(/s$/,'');
    const candidates = [...options.keys()].filter(key=>singular(key)===singular(query));
    return candidates.length===1?candidates[0]:'';
  }
  function matches(term){
    return activeProducts().filter(product=>[product.name,product.code,product.brand].some(value=>normalized(value).includes(term)));
  }
  function resultTable(products){
    return products.length?`<table><thead><tr><th scope="col">Produto</th><th scope="col">Estoque</th><th scope="col">Preço unit.</th><th scope="col">Adicionar</th></tr></thead>
      <tbody>${products.map(product=>`<tr>
        <td><strong>${esc(product.name)}</strong><small>${[product.brand,product.code].filter(Boolean).map(esc).join(' · ')}</small></td>
        <td>${esc(product.stock)} un.</td><td>${money(product.price)}</td>
        <td><button type="button" class="secondary small" data-product="${esc(product.id)}" data-mode="unit" aria-label="Adicionar unidade de ${esc(product.name)}"${product.stock<1?' disabled':''}>Unidade</button>
        ${product.pack_size>1 && product.pack_price?`<button type="button" class="secondary small" data-product="${esc(product.id)}" data-mode="pack" aria-label="Adicionar embalagem de ${esc(product.name)}"${product.stock<product.pack_size?' disabled':''}>${esc(product.pack_name || 'Caixa')} · ${money(product.pack_price)}</button>`:''}</td>
      </tr>`).join('')}</tbody></table>`:'';
  }
  function paintResults(){
    const term = normalized((search.value || '').trim());
    const category = matchingCategory(term);
    const products = matches(term);
    const visible = products.slice(0,40);
    categorySuggestion.hidden = !category;
    categorySuggestion.textContent = category?'Ver categoria: '+productCategories().get(category):'';
    searchStatus.textContent = !category && !products.length?'Nenhum produto encontrado.':
      products.length>visible.length?`${products.length} produtos. Refine a busca para ver mais.`:'';
    results.innerHTML = visible.length?resultTable(visible):'';
  }
  function paintPicker(){
    const category = pickerCategory.value;
    const products = matches(normalized(pickerSearch.value.trim()))
      .filter(product=>!category || normalized(String(product.category ?? '').trim())===category)
      .sort((a,b)=>a.name.localeCompare(b.name,'pt-BR'));
    find('#pos-picker-title').textContent = productCategories().get(category) || 'Buscar produtos';
    pickerStatus.textContent = products.length?(products.length===1?'1 produto':`${products.length} produtos`):'';
    pickerFeedback.textContent = products.length?'':'Nenhum produto encontrado. Tente outro nome ou categoria.';
    pickerResults.innerHTML = products.length?resultTable(products):'';
    pickerResults.scrollTop = 0;
  }
  function openProductPicker(category){
    if(picker.open || busy) return;
    const options = [...productCategories()].sort((a,b)=>a[1].localeCompare(b[1],'pt-BR'));
    pickerCategory.innerHTML = '<option value="">Todas as categorias</option>'+
      options.map(([key,label])=>`<option value="${esc(key)}">${esc(label)}</option>`).join('');
    pickerCategory.value = category;
    pickerSearch.value = category?'':(search.value || '').trim();
    setLookupOpen(false);
    paintPicker();
    picker.showModal();
    pickerSearch.focus();
  }
  const openCurrentCategory = ()=>openProductPicker(matchingCategory(normalized((search.value || '').trim())));
  browse.onclick = categorySuggestion.onclick = openCurrentCategory;
  find('#pos-picker-close').onclick = ()=>picker.close();
  picker.onclose = ()=>{search.focus();search.select?.();};
  pickerCategory.onchange = paintPicker;
  function paintCart(){
    const removed=draft.removedItems.map(recoverNoteLine).filter(Boolean);
    cart.innerHTML = items.length || removed.length?`<table><thead><tr><th scope="col">Produto</th><th scope="col">Qtd. ${keycap(keys.quantity)}</th><th scope="col">Preço unit.</th><th scope="col">Subtotal</th><th scope="col">Ação</th></tr></thead>
      <tbody>${items.map((item,index)=>`<tr><td><strong>${esc(item.name)}</strong><small>${esc(item.label)}${item.mode==='pack'?` · ${esc(item.packSize)} un.`:''}</small></td>
        <td><input type="number" min="1" step="1" required value="${item.quantity}" data-quantity="${index}" title="F4 para editar a quantidade do último item" aria-label="Quantidade de ${esc(item.name)} em ${esc(item.label)}"></td>
        <td class="pos-unit-price">${money(item.price)}</td>
        <td data-line-total>${checkoutLineAmount(item)}</td>
        <td><button type="button" class="secondary small" data-remove="${index}" aria-label="Remover ${esc(item.name)} em ${esc(item.label)}">×</button></td></tr>`).join('')}
        ${removed.map(item=>`<tr class="pos-removed">
          <td><del><strong>${esc(item.name)}</strong> · ${esc(item.label)}</del></td><td><del>${item.quantity}</del></td>
          <td class="pos-unit-price"><del>${money(item.price)}</del></td><td><del>${money(item.quantity*item.price)}</del></td>
          <td><span>Retirado</span></td>
        </tr>`).join('')}</tbody></table>`:'<p>Nenhum item adicionado.</p>';
    updateTotal();
  }
  function updateTotal(){
    const {subtotal,discount,total}=checkoutTotals(items,draft.orderDiscount);
    const invalidDiscount=discount && discountError(items,draft.orderDiscount);
    find('#pos-total').textContent = invalidDiscount?'—':money(total/100);
    find('#pos-discount-summary').hidden = !discount;
    find('#pos-subtotal').textContent = money(subtotal/100);
    find('#pos-discount-total').textContent = '−'+money(discount/100);
    const discountButton=find('#pos-discount');
    scanUnit.disabled=scanPack.disabled=busy || Boolean(draft.pending);
    discountButton.hidden = !items.length;
    discountButton.disabled = busy || Boolean(draft.pending);
    const cashPayment=draft.payment==='Dinheiro';
    find('#pos-tender').hidden = !cashPayment;
    if(form.elements) form.elements.tender.disabled = !cashPayment || busy || Boolean(draft.pending);
    const changeCard=find('#pos-change-card');
    const change=cashPayment && items.length && !invalidDiscount?cashChangeCents(draft.tender,total):null;
    const changeState=change===null?'waiting':change<0?'short':change===0?'exact':'due';
    changeCard.dataset.state=changeState;
    find('#pos-change-label').textContent={waiting:'Troco a devolver',short:'Falta receber',exact:'Pagamento exato',due:'Troco a devolver'}[changeState];
    find('#pos-change').textContent=change===null?'—':money(Math.abs(change)/100);
    const split=draft.payment==='Dividido';
    find('#pos-split-controls').hidden = !split || !items.length;
    find('#pos-split').disabled = busy || Boolean(draft.pending);
    if(split){
      const balance=paymentBalance(draft.payments,total);
      const cash=draft.payments.find(payment=>payment.method==='Dinheiro');
      const splitChange=cash?cashChangeCents(draft.splitTender ?? cash.amount,cents(cash.amount)):null;
      find('#pos-split-status').textContent=invalidDiscount?'Confira os descontos.':
        balance>0?'Falta distribuir '+money(balance/100):
        balance<0?'Ajuste '+money(-balance/100)+' nos pagamentos.':
        splitChange>0?'Troco a devolver '+money(splitChange/100):'Pagamentos conferidos';
    }
    const hasNote=hasCheckoutDraft(draft);
    const clear=find('#pos-clear');
    clear.hidden=!hasNote || Boolean(draft.pending);
    const save=find('#pos-save-note');
    save.hidden=!hasNote;
    save.disabled=busy || draft.pending?.action==='checkout';
    find('#pos-save-note-label').textContent=draft.pending?.action==='save_open_note'?'Confirmar salvamento':'Deixar em aberto';
    find('#pos-count').textContent = items.reduce((sum,item)=>sum+item.quantity,0)+' itens';
    const finish=find('#pos-finish');
    finish.hidden=!hasNote;
    finish.disabled=busy || !items.length || draft.pending?.action==='save_open_note';
    find('#pos-finish-label').textContent=draft.pending?.action==='checkout'?'Confirmar situação da venda':draft.payment==='A receber'?'Finalizar a receber':'Finalizar venda';
  }
  const amountAttributes='min="0" max="999999999999.99" step="0.01" inputmode="decimal"';
  function openDiscounts(){
    if(busy || draft.pending || !items.length) return;
    const body=`<div id="pos-discount-editor">
      <div class="table-wrap pos-discount-lines"><table>
        <thead><tr><th scope="col">Produto</th><th scope="col">Subtotal</th><th scope="col">Desconto (R$)</th></tr></thead>
        <tbody>${items.map((item,index)=>`<tr>
          <td>${esc(item.name)}<small>${item.quantity} × ${esc(item.label)}</small></td><td>${money(lineSubtotal(item)/100)}</td>
          <td><input name="discount-${index}" type="number" aria-label="Desconto de ${esc(item.name)} em ${esc(item.label)}"
            ${amountAttributes} value="${esc(item.discount || '')}"></td>
        </tr>`).join('')}</tbody>
      </table></div>
      ${field('Desconto na venda (R$)','orderDiscount',draft.orderDiscount || '','number',amountAttributes)}
      <dl class="pos-money-details" aria-live="polite">
        <div><dt>Subtotal</dt><dd id="discount-preview-subtotal"></dd></div>
        <div><dt>Descontos</dt><dd id="discount-preview-discount"></dd></div>
        <div><dt>Total a pagar</dt><dd id="discount-preview-total"></dd></div>
      </dl>
    </div>`;
    const readDiscounts=editor=>items.map((item,index)=>({...item,discount:Number(editor.elements['discount-'+index].value)}));
    counterModal('Descontos da venda',body,'Aplicar descontos',(editor,modal)=>{
      const updated=readDiscounts(editor);
      const orderDiscount=Number(editor.elements.orderDiscount.value);
      const error=discountError(updated,orderDiscount);
      if(error){find('#form-error').textContent=error;return;}
      items.forEach((item,index)=>{item.discount=updated[index].discount;});
      draft.orderDiscount=orderDiscount;
      storeDraft();
      modal.close();
      feedback.textContent='';
      paintCart();
    });
    const editor=find('#modal-form');
    const preview=()=>{
      const updated=readDiscounts(editor);
      const orderDiscount=Number(editor.elements.orderDiscount.value);
      const totals=checkoutTotals(updated,orderDiscount);
      find('#discount-preview-subtotal').textContent=money(totals.subtotal/100);
      find('#discount-preview-discount').textContent='−'+money(totals.discount/100);
      find('#discount-preview-total').textContent=discountError(updated,orderDiscount)?'—':money(totals.total/100);
      find('#form-error').textContent='';
    };
    find('#pos-discount-editor').oninput=preview;
    preview();
  }
  function openSplitPayment(){
    if(busy || draft.pending || !items.length) return;
    const error=discountError(items,draft.orderDiscount);
    if(error){feedback.textContent=error;return;}
    const {total}=checkoutTotals(items,draft.orderDiscount);
    const body=`<div id="pos-split-editor">
      <p>Distribua o total entre pelo menos duas formas de pagamento.</p>
      <div class="form-grid">${cashPaymentMethods.map((method,index)=>field(method+' (R$)','portion-'+index,
        draft.payments.find(payment=>payment.method===method)?.amount ?? '','number',amountAttributes)).join('')}</div>
      <div id="pos-split-tender" hidden>
        ${field('Dinheiro entregue (R$)','cashTender',draft.splitTender ?? '','number',amountAttributes+' placeholder="Valor exato"')}
      </div>
      <dl class="pos-money-details" aria-live="polite">
        <div><dt>Total a pagar</dt><dd>${money(total/100)}</dd></div>
        <div><dt id="split-balance-label">Falta distribuir</dt><dd id="split-balance"></dd></div>
        <div id="split-change-row" hidden><dt id="split-change-label">Troco a devolver</dt><dd id="split-change"></dd></div>
      </dl>
    </div>`;
    const readPayments=editor=>cashPaymentMethods.map((method,index)=>({method,amount:Number(editor.elements['portion-'+index].value)}))
      .filter(payment=>payment.amount>0);
    counterModal('Pagamento dividido',body,'Confirmar pagamentos',(editor,modal)=>{
      const payments=readPayments(editor);
      if(payments.length<2 || paymentBalance(payments,total)!==0){
        find('#form-error').textContent='Distribua o valor total entre pelo menos duas formas de pagamento.';
        return;
      }
      const cash=payments.find(payment=>payment.method==='Dinheiro');
      const tender=cash?(editor.elements.cashTender.value===''?null:editor.elements.cashTender.valueAsNumber):null;
      if(cash && tender!==null && cents(tender)<cents(cash.amount)){
        find('#form-error').textContent='O dinheiro entregue deve cobrir a parte em dinheiro.';
        return;
      }
      draft.payments=payments;
      draft.splitTender=tender;
      storeDraft();
      modal.close();
      feedback.textContent='';
      updateTotal();
    });
    const editor=find('#modal-form');
    const preview=()=>{
      const payments=readPayments(editor);
      const balance=paymentBalance(payments,total);
      const cash=payments.find(payment=>payment.method==='Dinheiro');
      const tender=editor.elements.cashTender;
      tender.disabled=!cash;
      find('#pos-split-tender').hidden=!cash;
      find('#split-change-row').hidden=!cash;
      const change=cash?(cashChangeCents(tender.value,cents(cash.amount)) ?? 0):0;
      find('#split-change-label').textContent=change<0?'Falta em dinheiro':'Troco a devolver';
      find('#split-change').textContent=money(Math.abs(change)/100);
      find('#split-balance-label').textContent=balance<0?'Valor acima do total':'Falta distribuir';
      find('#split-balance').textContent=money(Math.abs(balance)/100);
      find('#form-error').textContent='';
    };
    find('#pos-split-editor').oninput=preview;
    preview();
  }
  function setQuantity(item, quantity){
    const product = activeProducts().find(p=>p.id===item.id);
    const factor = line=>line.mode==='pack'?line.packSize:1;
    if(product && item.mode==='pack' && Number(product.pack_size)!==item.packSize){
      feedback.textContent = `A embalagem de ${item.name} mudou. Remova o item e adicione a embalagem atualizada.`;
      return false;
    }
    const reserved = items.filter(line=>line!==item && line.id===item.id).reduce((sum,line)=>sum+line.quantity*factor(line),0);
    if(!product || !Number.isSafeInteger(quantity) || quantity<1 || reserved+quantity*factor(item)>product.stock){
      feedback.textContent = `Confira a quantidade de ${item.name}. Estoque atual: ${product?.stock ?? 0} un.`;
      return false;
    }
    item.quantity = quantity;
    feedback.textContent = '';
    return true;
  }
  function addProduct(product,mode){
    if(!product || busy || draft.pending) return false;
    feedback.textContent = '';
    if(mode==='pack' && (!Number.isSafeInteger(Number(product.pack_size)) || Number(product.pack_size)<2 || !(Number(product.pack_price)>0))){
      feedback.textContent=`${product.name} não possui embalagem com preço de venda cadastrado. Selecione Unidade (F3).`;
      return false;
    }
    let item = items.find(line=>line.id===product.id && line.mode===mode);
    const existing = Boolean(item);
    const price = Number(mode==='pack'?product.pack_price:product.price);
    if(!(price>0)){feedback.textContent='Confira o preço cadastrado do produto.';return false;}
    if(!existing && items.length>=100){feedback.textContent='A venda pode ter até 100 linhas.';return false;}
    item ??= {id:product.id,mode,name:product.name,label:mode==='pack'?product.pack_name || 'Caixa':'Unidade',packSize:mode==='pack'?Number(product.pack_size):1,price,quantity:0};
    if(!setQuantity(item,item.quantity+1)){
      if(!picker.open){search.focus();search.select?.();}
      return false;
    }
    if(!existing) items.push(item);
    storeDraft();
    paintCart();
    cart.scrollTop = cart.scrollHeight;
    search.value = '';
    setLookupOpen(false);
    if(!picker.open) search.focus();
    return true;
  }
  function addLookupProduct(product,mode){
    const added = addProduct(product,mode);
    if(picker.open){
      if(added) picker.close();
      else{
        pickerFeedback.textContent = feedback.textContent || 'Não foi possível adicionar o produto. Verifique a venda e tente novamente.';
        feedback.textContent='';
      }
    }
    return added;
  }
  function exactBarcode(term){
    if(!term) return null;
    const products = activeProducts().filter(product=>normalized(product.code)===term);
    return products.length===1?products[0]:null;
  }
  let barcodeTimer;
  function cancelBarcode(){
    if(barcodeTimer===undefined) return;
    clearTimeout(barcodeTimer);
    barcodeTimer=undefined;
  }
  function addScannedProduct(input,product){
    if(!addLookupProduct(product,draft.scanMode)) input.select?.();
  }
  // Readers can send the code without a suffix. Wait for the input to settle,
  // and never auto-confirm a code that is also a prefix of another product code.
  function scheduleBarcode(input,event){
    cancelBarcode();
    if(event?.isComposing || busy || draft.pending) return false;
    const term = normalized(input.value.trim());
    if(!exactBarcode(term) || activeProducts().some(product=>{
      const code=normalized(product.code);
      return code!==term && code.startsWith(term);
    })) return false;
    barcodeTimer=setTimeout(()=>{
      barcodeTimer=undefined;
      if(!input.isConnected || document.activeElement!==input || normalized(input.value.trim())!==term) return;
      const product=exactBarcode(term);
      if(product) addScannedProduct(input,product);
    },250);
    return true;
  }
  search.onblur = pickerSearch.onblur = cancelBarcode;
  search.oninput = event=>{
    if(scheduleBarcode(search,event)){
      searchStatus.textContent='';
      setLookupOpen(false);
      return;
    }
    paintResults();
    setLookupOpen(Boolean(search.value.trim()));
  };
  pickerSearch.oninput = event=>{
    scheduleBarcode(pickerSearch,event);
    paintPicker();
  };
  pickerSearch.onkeydown = event=>{
    if(event.isComposing || !['Enter','Tab'].includes(event.key)) return;
    if(event.key==='Tab' && event.shiftKey) return;
    const product=exactBarcode(normalized(pickerSearch.value.trim()));
    if(!product) return;
    event.preventDefault();
    cancelBarcode();
    addScannedProduct(pickerSearch,product);
  };
  search.onkeydown = event=>{
    if(event.isComposing || !['Enter','Tab'].includes(event.key)) return;
    if(event.key==='Tab' && event.shiftKey) return;
    const term = normalized(search.value.trim());
    const product = exactBarcode(term);
    if(event.key==='Tab' && !product) return;
    event.preventDefault();
    cancelBarcode();
    if(!term) return;
    if(product){addScannedProduct(search,product);return;}
    const found = matches(term);
    const code = found.filter(product=>normalized(product.code)===term);
    const category = matchingCategory(term);
    if(category && !code.length) openProductPicker(category);
    else if(found.length===1 && !/^[0-9]+$/.test(term)) addScannedProduct(search,found[0]);
    else {
      paintResults();
      setLookupOpen(true);
      searchStatus.textContent = /^[0-9]+$/.test(term) && !code.length
        ? 'Código sem correspondência exata. Confira a leitura ou selecione um produto.'
        : found.length?'Selecione o produto na tabela.':'Nenhum produto encontrado.';
      search.select?.();
    }
  };
  results.onclick = pickerResults.onclick = event=>{
    const button = event.target.closest('[data-product]');
    if(!button) return;
    const product = activeProducts().find(p=>p.id===button.dataset.product);
    cancelBarcode();
    addLookupProduct(product,button.dataset.mode);
  };
  function commitCartQuantity(input){
    const item = items[input.dataset.quantity];
    if(!item || busy || draft.pending) return true;
    const valid = setQuantity(item,input.valueAsNumber);
    input.setCustomValidity(valid?'':feedback.textContent);
    if(!valid) return false;
    storeDraft();
    input.closest('tr').querySelector('[data-line-total]').innerHTML = checkoutLineAmount(item);
    updateTotal();
    return true;
  }
  cart.onchange = event=>commitCartQuantity(event.target);
  cart.onclick = event=>{
    const button = event.target.closest('[data-remove]');
    if(!button || busy || draft.pending) return;
    const index=Number(button.dataset.remove);
    if(!items[index]) return;
    if(draft.removedItems.length>=200){feedback.textContent='A nota atingiu o limite de 200 linhas retiradas.';return;}
    draft.removedItems.push(noteLine(items[index]));
    items.splice(index,1);
    if(!items.length) draft.orderDiscount=0;
    storeDraft();
    feedback.textContent = '';
    paintCart();
    search.focus();
  };
  form.onsubmit = async event=>{
    event.preventDefault();
    if(busy || !items.length || (draft.pending && draft.pending.action!=='checkout')) return;
    if(!draft.pending){
      for(const input of cart.querySelectorAll('[data-quantity]')){
        if(!commitCartQuantity(input)){input.reportValidity();return;}
      }
      const revisedPrices = items.map(item=>{
        const product = activeProducts().find(p=>p.id===item.id);
        return Number(item.mode==='pack'?product?.pack_price:product?.price);
      });
      if(revisedPrices.some(price=>!(price>0))){
        feedback.textContent = 'Confira os itens. Uma unidade ou embalagem não tem mais preço de venda.';
        return;
      }
      if(revisedPrices.some((price,index)=>price!==items[index].price)){
        items.forEach((item,index)=>{item.price = revisedPrices[index];});
        storeDraft();
        paintCart();
        feedback.textContent = 'Os preços foram atualizados. Confira o total antes de confirmar a venda.';
        form.querySelector('#pos-finish').focus();
        return;
      }
    }
    setLookupOpen(false);
    const party = draft.pending?.payload.party ?? (form.elements.party.value.trim() || unidentifiedSaleCustomer);
    const payment = draft.pending?.payload.payment ?? form.elements.payment.value;
    if(!draft.pending && !shift){feedback.textContent='Abra o caixa antes de finalizar a venda.';shiftButton.focus();return;}
    let tender=null;
    if(!draft.pending){
      const error=discountError(items,draft.orderDiscount);
      if(error){feedback.textContent=error;find('#pos-discount').focus();return;}
      const {total}=checkoutTotals(items,draft.orderDiscount);
      if(payment==='Dinheiro'){
        tender=draft.tender?Number(draft.tender):null;
        if(tender===null || !Number.isFinite(tender) || cents(tender)<total){
          feedback.textContent='Informe um valor recebido igual ou superior ao total.';form.elements.tender.focus();return;
        }
      }
      if(payment==='Dividido'){
        if(draft.payments.length<2 || paymentBalance(draft.payments,total)!==0){
          openSplitPayment();
          return;
        }
        const cash=draft.payments.find(payment=>payment.method==='Dinheiro');
        if(cash) tender=draft.splitTender ?? cash.amount;
      }
    }
    const payload = draft.pending?.payload ?? {
      party,payment,tender,suspendedId:draft.suspendedId,suspendedVersion:draft.suspendedVersion,customerId:draft.customerId,cashShiftId:shift.id,
      ...(payment==='Dividido'?{payments:draft.payments}:{}),
      ...(draft.orderDiscount?{orderDiscount:draft.orderDiscount}:{}),
      items:items.map(({id,mode,quantity,price,packSize,discount})=>({
        id,mode,quantity,price,...(mode==='pack'?{packSize}:{}),...(discount?{discount}:{})
      }))
    };
    const command = await submitSaleAction('checkout',payload,form);
    if(!command) return;
    if(form.isConnected) render();
    const lines = db.movements.filter(m=>m.saleId===command.requestId);
    if(lines.length) showReceipt(lines[0],{tender:payload.tender});
    toast(payment==='A receber'?'Venda a receber registrada.':'Venda registrada.');
  };
  function resetDraft(){
    Object.assign(draft,emptyCheckoutDraft());
    storeDraft();
  }
  async function submitSaleAction(action,payload,source){
    if(draft.pending) source.adegaCommand=draft.pending.command;
    const submission=saveCommand(action,payload,source);
    const command=source.adegaCommand;
    draft.pending={action,payload,command};
    storeDraft();
    const savingNote=action==='save_open_note';
    setCheckoutEditing(false);
    updateTotal();
    feedback.textContent=savingNote?'Salvando nota…':'Confirmando venda…';
    const saved=await submission;
    if(checkoutDraft!==draft) return null;
    if(saved){
      resetDraft();
      // Navigation can replace the source form during the request.
      if(!form.isConnected && find('#pos-checkout')) render();
      return command;
    }
    draft.pending=source.adegaCommand?{action,payload,command}:null;
    storeDraft();
    if(form.isConnected){
      setCheckoutEditing(!draft.pending);
      updateTotal();
      feedback.textContent=draft.pending
        ? (savingNote?'Conexão interrompida. Confirme o salvamento da mesma nota.':'Conexão interrompida. Confirme a situação da mesma venda.')
        : source.adegaError;
    } else if(find('#pos-checkout')) render();
    return null;
  }
  function setCheckoutEditing(enabled){
    for(const control of form.querySelectorAll('.pos-payment-fields input, select, #pos-cart input, [data-remove]')) control.disabled = !enabled;
    form.elements.tender.disabled = !enabled || draft.payment!=='Dinheiro';
  }
  paintResults();
  paintCart();
  if(draft.pending){
    setCheckoutEditing(false);
    feedback.textContent = draft.pending.action==='save_open_note'?'Confirme o salvamento da nota pendente.':'Verifique a situação da venda pendente.';
  }
  search.focus();
}


function stockAttentionRows(){
  const low=db.products.filter(product=>product.active && product.stock<=product.min)
    .sort((a,b)=>a.stock-b.stock || a.name.localeCompare(b.name,'pt-BR'));
  if(!low.length) return '<p class="stock-attention-empty">Nenhum produto com estoque baixo.</p>';
  return `<ul class="stock-attention-list" role="list">
    ${low.map(product=>`<li>
      <div class="stock-attention-item-title"><strong>${esc(product.name)}</strong>${stock(product)}</div>
      <div class="stock-attention-item-details">
        <dl><div><dt>Atual</dt><dd>${stockBreakdown(product)}</dd></div><div><dt>Mínimo</dt><dd>${product.min} un.</dd></div></dl>
        <button type="button" class="secondary small" data-pick-product="${esc(product.id)}" aria-label="Repor estoque de ${esc(product.name)}">Repor</button>
      </div>
    </li>`).join('')}
  </ul>`;
}
function transaction(){
  const type = 'purchase';
  const list = db.products.filter(p=>p.active);
  const normalize = value=>String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  const queryElement = selector=>document.querySelector(selector);
  content.innerHTML = `<div class="restock-page">
    ${heading('Repor estoque','Encontre o produto para registrar a entrada.')}
    <div class="restock-workspace">
      ${list.length?`<div class="card transaction-picker">
        <div class="transaction-picker-search">
          <label>Pesquisar produto<input type="search" id="transaction-search" autocomplete="off" placeholder="Escaneie o código ou digite nome, marca ou categoria"></label>
          <p id="transaction-search-status" role="status"></p>
        </div>
        <div id="transaction-results" class="restock-panel-results" role="region" tabindex="0" aria-label="Resultados da pesquisa"></div>
      </div>`:`<div class="card">${empty('Abra Produtos e estoque para cadastrar o primeiro produto.')}</div>`}
      <div class="card restock-attention">
        <div class="card-head"><h2 id="stock-attention-title">Atenção ao estoque</h2></div>
        <div id="stock-attention-rows" class="restock-panel-results" role="region" tabindex="0" aria-labelledby="stock-attention-title">${stockAttentionRows()}</div>
      </div>
    </div>
  </div>
  ${list.length?`<dialog id="transaction-entry" aria-labelledby="transaction-title" aria-describedby="transaction-selected">
      <div class="restock-heading">
        <h2 id="transaction-title">Repor estoque</h2>
        <button id="close-transaction" class="icon-button" type="button" aria-label="Fechar reposição">×</button>
      </div>
      <form id="transaction-form">
        <input name="product" type="hidden" id="transaction-product">
        <div class="restock-body">
          <div class="restock-product">
            <span>Produto selecionado</span>
            <h3 id="transaction-selected"></h3>
            <p id="restock-product-details"></p>
          </div>
          <div class="restock-grid">
            <div class="restock-fields">
              <fieldset class="purchase-choice" id="restock-mode-choice">
                <legend>Como você comprou?</legend>
                <label><input name="mode" type="radio" value="unit" checked><span><strong>Unidades avulsas</strong></span></label>
                <label><input name="mode" type="radio" value="pack"><span><strong id="restock-pack-name"></strong><small id="restock-pack-detail"></small></span></label>
              </fieldset>
              <div class="restock-amounts">
                <label><span id="restock-quantity-label">Quantidade de unidades</span><input name="quantity" type="number" value="1" required min="1" step="1" id="quantity" inputmode="numeric"></label>
                <label><span id="restock-cost-label">Custo por unidade (R$)</span><input name="price" type="number" required min="0.01" step="0.01" id="unit-price" inputmode="decimal"></label>
              </div>
              ${field('Fornecedor (opcional)','party','','text','maxlength="150" autocomplete="off"')}
              <label id="restock-cash-choice" hidden><input type="checkbox" name="paidFromCash" disabled><span>Pagar com dinheiro do caixa</span></label>
            </div>
            <div class="restock-summary">
              <h3>Resumo da reposição</h3>
              <dl aria-live="polite">
                <div><dt>Estoque atual</dt><dd id="restock-current-stock">—</dd></div>
                <div><dt>Entrada</dt><dd id="transaction-stock">—</dd></div>
                <div class="restock-projected"><dt>Estoque após a entrada</dt><dd id="restock-projected-stock">—</dd></div>
                <div class="restock-total"><dt>Total da compra</dt><dd id="transaction-total">—</dd></div>
              </dl>
            </div>
          </div>
        </div>
        <div class="restock-actions">
          <p id="transaction-error" role="alert"></p>
          <div class="modal-actions"><button id="cancel-transaction" type="button" class="secondary">Cancelar</button><button type="submit">Registrar entrada</button></div>
        </div>
      </form>
    </dialog>`:''}`;
  if(!list.length) return;

  const dialog = queryElement('#transaction-entry');
  const form = queryElement('#transaction-form');
  const close = ()=>{if(!busy) dialog.close();};
  queryElement('#close-transaction').onclick = queryElement('#cancel-transaction').onclick = close;
  dialog.oncancel = event=>{if(busy) event.preventDefault();};
  const prod = queryElement('#transaction-product');
  const price = queryElement('#unit-price');
  const search = queryElement('#transaction-search');
  const focusSearch = ()=>{
    search.focus({preventScroll:true});
    search.select?.();
  };
  dialog.onclose = ()=>{if(search.isConnected) focusSearch();};
  const results = queryElement('#transaction-results');
  const alerts = queryElement('#stock-attention-rows');
  const status = queryElement('#transaction-search-status');
  const error = queryElement('#transaction-error');
  let purchasePackSize = 1;
  let purchasePrices;
  let purchaseShift;
  form.adegaRefresh = ()=>{
    if(results.contains(document.activeElement) || alerts.contains(document.activeElement)) return false;
    displayResults();
    alerts.innerHTML = stockAttentionRows();
    return true;
  };
  const selectedProduct = ()=>db.products.find(p=>p.id===prod.value && p.active);
  const unitCount = count=>count===1?'1 unidade':`${count} unidades`;
  const packSize = ()=>form.elements.mode.value==='pack'?purchasePackSize:1;
  function total(){
    const selected = selectedProduct();
    const count = Number(form.elements.quantity.value);
    const validCount = Number.isSafeInteger(count) && count>0;
    const units = count*packSize();
    const cost = Number(price.value);
    const validCost = Number.isFinite(cost) && cost>0;
    queryElement('#restock-current-stock').textContent = selected?unitCount(selected.stock):'—';
    queryElement('#transaction-stock').textContent = validCount?`+ ${unitCount(units)}`:'—';
    queryElement('#restock-projected-stock').textContent = selected && validCount?unitCount(selected.stock+units):'—';
    queryElement('#transaction-total').textContent = validCount && validCost?money(cents(cost)*count/100):'—';
  }
  function updateMode(){
    const mode = form.elements.mode.value;
    const packed = mode==='pack';
    queryElement('#restock-quantity-label').textContent = packed?'Quantidade de embalagens':'Quantidade de unidades';
    queryElement('#restock-cost-label').textContent = packed?'Custo por embalagem (R$)':'Custo por unidade (R$)';
    price.value = purchasePrices[mode];
    total();
  }
  function matchingProducts(){
    const query = normalize((search.value || '').trim());
    return db.products.filter(p=>p.active && [p.name,p.brand,p.code,p.category].some(value=>normalize(value).includes(query)));
  }
  function displayResults(){
    const matches = matchingProducts();
    status.textContent = matches.length?`${matches.length} produto(s) encontrado(s).`:'Nenhum produto encontrado.';
    results.innerHTML = matches.length?`<table><thead><tr>
      <th scope="col">Produto</th><th scope="col">Marca</th><th scope="col">Código</th><th scope="col">Estoque</th><th scope="col">Custo / un.</th><th scope="col">Ação</th>
    </tr></thead><tbody>${matches.map(p=>`<tr><th scope="row">${esc(p.name)}</th><td>${esc(p.brand||'—')}</td><td>${esc(p.code||'—')}</td><td>${stockBreakdown(p)}</td><td>${money(p.cost)}</td><td><button type="button" class="secondary small" data-pick-product="${esc(p.id)}" aria-label="Selecionar ${esc(p.name)}">Selecionar</button></td></tr>`).join('')}</tbody></table>`:'';
  }
  function selectProduct(product){
    if(!product || busy) return;
    form.reset();
    prod.value = product.id;
    purchasePackSize = Number(product.pack_size) || 1;
    purchasePrices = {unit:cents(product.cost)/100,pack:cents(product.cost*purchasePackSize)/100};
    queryElement('#restock-mode-choice').hidden = purchasePackSize<=1;
    queryElement('#restock-pack-name').textContent = product.pack_name || 'Caixa';
    queryElement('#restock-pack-detail').textContent = unitCount(purchasePackSize)+' por embalagem';
    purchaseShift = (db.cashShifts || []).find(row=>!row.closed_at);
    const paidFromCash = form.elements.paidFromCash;
    if(paidFromCash){
      paidFromCash.disabled = !purchaseShift;
      paidFromCash.checked = false;
      queryElement('#restock-cash-choice').hidden = !purchaseShift;
    }
    queryElement('#transaction-selected').textContent = product.name;
    queryElement('#restock-product-details').textContent = [product.brand,product.code && `Código ${product.code}`].filter(Boolean).join(' · ');
    error.textContent = '';
    updateMode();
    if(!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    const quantity = queryElement('#quantity');
    quantity.focus();
    quantity.select();
  }
  results.onclick = alerts.onclick = event=>{
    const button = event.target.closest('[data-pick-product]');
    if(button) selectProduct(db.products.find(p=>p.id===button.dataset.pickProduct && p.active));
  };
  search.oninput = ()=>{
    displayResults();
    results.scrollTop = 0;
  };
  search.onkeydown = event=>{
    if(event.key!=='Enter' || event.isComposing) return;
    event.preventDefault();
    const query = search.value.trim();
    if(!query) return;
    const matches = matchingProducts();
    const term = normalize(query);
    const exact = matches.filter(p=>normalize(p.code)===term);
    if(exact.length===1) selectProduct(exact[0]);
    else if(matches.length===1 && !/^[0-9]+$/.test(term)) selectProduct(matches[0]);
    else if(exact.length>1) status.textContent = 'Mais de um produto tem este código. Selecione o produto na tabela.';
    else if(/^[0-9]+$/.test(term)) status.textContent = 'Código sem correspondência exata. Confira a leitura ou selecione um produto da tabela.';
  };
  displayResults();
  focusSearch();
  form.onchange = event=>{if(event.target.name==='mode') updateMode();};
  form.oninput = event=>{
    if(event.target===price) purchasePrices[form.elements.mode.value] = price.value;
    if(event.target===price || event.target.name==='quantity') total();
  };
  form.onsubmit = async event=>{
    event.preventDefault();
    if(busy) return;
    const product = selectedProduct();
    if(!product){error.textContent = 'O produto não está mais disponível para reposição.';return;}
    const quantity = Number(form.elements.quantity.value);
    const unit = Number(price.value);
    if(!Number.isSafeInteger(quantity) || quantity<1 || !Number.isFinite(unit) || unit<=0) return;
    const mode = form.elements.mode.value;
    const factor = packSize();
    if(mode==='pack' && Number(product.pack_size)!==factor){
      error.textContent = 'A embalagem mudou. Feche a reposição e selecione o produto novamente.';
      return;
    }
    const party = form.elements.party.value.trim();
    const cashShiftId = form.elements.paidFromCash?.checked?purchaseShift?.id:undefined;
    const payload = {id:product.id,type,quantity,mode,price:unit,party,payment:'',...(mode==='pack'?{packSize:factor}:{}),...(cashShiftId?{cashShiftId}:{})};
    error.textContent = '';
    if(await saveCommand('movement',payload,form)){
      if(!form.isConnected || location.hash!=='#compras') return;
      dialog.close();
      form.reset();
      displayResults();
      alerts.innerHTML = stockAttentionRows();
      toast('Reposição registrada e estoque atualizado.');
    } else error.textContent = form.adegaError;
  };
}


function csvCell(value){
 const text=String(value ?? '');
 const normalized=text.normalize('NFKC');
 const guarded=/^[\p{White_Space}\p{Cf}\p{Cc}]*[=+@-]|^[\t\r\n]/u.test(normalized) ? "'"+text : text;
 return '"'+guarded.replace(/"/g,'""')+'"';
}
function movementCsv(list){
 const header=['Referência','Data','Tipo','Status','Produto','Quantidade em unidades','Valor unitário','Total','Cliente/Fornecedor','Pagamento'];
 const rows=list.map(m=>{
  const type={sale:'Venda',purchase:'Compra',opening:'Estoque inicial'}[m.type];
  const status=m.cancelledAt?'Cancelada':m.payment==='A receber'?'Em aberto':'Confirmada';
  return [m.saleId || m.id,date(m.date),type,status,m.name,m.quantity,m.price,movementTotal(m),m.party,m.type==='sale'?salePaymentMethod(m):m.payment];
 });
 return '\uFEFF'+[header,...rows].map(row=>row.map(csvCell).join(';')).join('\r\n');
}
function movementHistory(){content.innerHTML=heading('Movimentações','O histórico de entradas e saídas da sua distribuidora.','<button class="secondary" id="export-csv">Exportar CSV ↓</button>')+`<div class="card"><div class="card-head"><h2>Histórico completo</h2><span class="badge">${db.movements.length} registros</span></div><div class="toolbar"><select id="type-filter" aria-label="Tipo de movimentação"><option value="">Todos os tipos</option><option value="sale">Vendas</option><option value="purchase">Compras</option><option value="opening">Estoque inicial</option></select><input type="date" id="from-date" aria-label="Data inicial"><input type="date" id="to-date" aria-label="Data final"></div><div id="history-table"></div></div>`;const filter=()=>{const type=document.querySelector('#type-filter').value;const from=document.querySelector('#from-date').value;const to=document.querySelector('#to-date').value;return [...db.movements].reverse().filter(m=>{const day=new Date(m.date);const local=[day.getFullYear(),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0')].join('-');return(!type||m.type===type)&&(!from||local>=from)&&(!to||local<=to)})};document.querySelectorAll('.toolbar input,.toolbar select').forEach(el=>el.onchange=()=>document.querySelector('#history-table').innerHTML=movementTable(filter()));document.querySelector('#history-table').innerHTML=movementTable(filter());document.querySelector('#export-csv').onclick=()=>download('Distribuidora-movimentacoes.csv',movementCsv(filter()),'text/csv;charset=utf-8') }
function download(name,data,type){const url=URL.createObjectURL(new Blob([data],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function reportOverview(sales){
  const sold = sales.reduce((sum,sale)=>sum+movementTotal(sale),0);
  const profit = sales.reduce((sum,sale)=>sum+movementTotal(sale)-sale.quantity*sale.cost,0);
  const units = db.products.reduce((sum,product)=>sum+product.stock,0);
  const stockCost = db.products.reduce((sum,product)=>sum+product.stock*product.cost,0);
  const metrics = [
    {title:'Valor vendido',value:money(sold),detail:'Total das vendas registradas, incluindo vendas a receber.',tone:'blue'},
    {title:'Lucro bruto',value:money(profit),detail:'Valor vendido menos o custo dos produtos vendidos.',tone:'green',trend:profit<0?'negative':null},
    {title:'Unidades em estoque',value:units.toLocaleString('pt-BR'),detail:'Saldo atual de unidades dos produtos cadastrados.',tone:'slate'},
    {title:'Valor do estoque',value:money(stockCost),detail:'Custo de aquisição das unidades em estoque.',tone:'amber'},
  ];
  return `<dl class="report-metrics report-overview-metrics">${metrics.map(metric=>`
    <div class="report-metric" data-tone="${metric.tone}"${metric.trend?` data-trend="${metric.trend}"`:''}>
      <dt>${metric.title}</dt>
      <dd>${metric.value}</dd>
      <dd class="report-metric-description">${metric.detail}</dd>
    </div>`).join('')}</dl>`;
}
function weeklySalesChart(sales,now=new Date()){
  // Use UTC to step between calendar dates in the store's reporting time zone.
  const cursor = new Date(cashDay(now)+'T00:00:00Z');
  cursor.setUTCDate(cursor.getUTCDate()-6);
  const days = new Map();
  for(let index=0;index<7;index++){
    days.set(cursor.toISOString().slice(0,10),{sold:0,cost:0});
    cursor.setUTCDate(cursor.getUTCDate()+1);
  }
  for(const sale of sales){
    const day = days.get(cashDay(sale.date));
    if(!day) continue;
    day.sold += cents(movementTotal(sale));
    day.cost += sale.quantity*(sale.cost ?? 0);
  }
  const peak = Math.max(1,...Array.from(days.values(),day=>day.sold));
  return `<div class="card report-card" data-tone="blue" role="region" aria-labelledby="weekly-sales-title">
    <div class="report-card-heading">
      <h3 id="weekly-sales-title">Vendas nos últimos 7 dias</h3>
      <p>Compare o valor vendido e o lucro bruto de cada dia.</p>
    </div>
    <ol class="weekly-sales-days" role="list">
      ${Array.from(days,([key,{sold,cost}])=>{
        const grossProfit = sold/100-cost;
        const [,month,day] = key.split('-');
        return `<li class="weekly-sales-day">
          <time datetime="${key}">${day}/${month}</time>
          <div class="weekly-sales-track">
            <div class="weekly-sales-bar" style="--sales-share:${sold/peak}">
              <dl class="weekly-sales-values">
                <div><dt>Vendido</dt><dd>${money(sold/100)}</dd></div>
                <div><dt>Lucro bruto</dt><dd class="${grossProfit<0?'loss':'profit'}">${money(grossProfit)}</dd></div>
              </dl>
            </div>
          </div>
        </li>`;
      }).join('')}
    </ol>
  </div>`;
}
function reports(){
  const sales = db.movements.filter(m=>m.type==='sale'&&!m.cancelledAt);
  const ranking = [...new Set(sales.map(m=>m.productId))].map(id=>({
    name:db.products.find(p=>p.id===id)?.name || sales.find(m=>m.productId===id).name,
    total:sales.filter(m=>m.productId===id).reduce((sum,m)=>sum+m.quantity,0)
  })).filter(product=>product.total).sort((a,b)=>b.total-a.total).slice(0,5);
  content.innerHTML = `<div class="reports-page">
    ${heading('Relatórios','Acompanhe o caixa e as vendas da distribuidora.')}
    ${cashReportPanel()}
    <div class="report-section-heading">
      <h2 id="report-overview-title">Resumo geral</h2>
      <p>Vendas de todo o histórico e posição atual do estoque.</p>
    </div>
    ${reportOverview(sales)}
    ${weeklySalesChart(sales)}
    <div class="card report-card report-ranking" data-tone="green" role="region" aria-labelledby="report-ranking-title">
      <div class="report-card-heading">
        <h3 id="report-ranking-title">Bebidas mais vendidas</h3>
        <p>Produtos com mais unidades vendidas no histórico.</p>
      </div>
      ${ranking.length?`<ul class="report-ranking-list" role="list">
        ${ranking.map(product=>`<li class="bar-row">
          <div class="bar-label"><span>${esc(product.name)}</span><b>${product.total.toLocaleString('pt-BR')} un.</b></div>
          <div class="bar" aria-hidden="true"><span style="width:${product.total/ranking[0].total*100}%"></span></div>
        </li>`).join('')}
      </ul>`:empty('Registre vendas para visualizar os destaques.')}
    </div>
  </div>`;
  connectCashReport();
}
function animatePage(){if(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)return;for(const element of [content]){if(element.hidden||!element.animate)continue;element.getAnimations().forEach(animation=>animation.cancel());element.animate([{opacity:.35,transform:'translateY(8px)'},{opacity:1,transform:'translateY(0)'}],{duration:280,easing:'cubic-bezier(.2,.7,.2,1)'});}}
document.querySelector('#close-modal').onclick=document.querySelector('#cancel-modal').onclick=()=>document.querySelector('#modal').close();
function render(){
  if(!authenticated){login();return;}
  const page=location.hash.slice(1)||'vendas';
  if(page==='painel'){location.replace('#compras');return;}
  document.body.classList.remove('auth-mode');
  document.querySelector('#auth-root').hidden=true;
  document.querySelectorAll('nav a').forEach(a=>a.classList.toggle('active',a.hash==='#'+page));
  const view={produtos:products,vendas:pointOfSale,compras:transaction,clientes:customers,historico:movementHistory,relatorios:reports}[page]||pointOfSale;
  view();
  if(page!==renderedPage){renderedPage=page;animatePage();}
}
document.querySelector('#profile-signout').onclick=async()=>{
  if(busy)return;
  const draft=checkoutDraft ??= loadCheckoutDraft();
  if(draft?.pending){toast('Confirme a situação da nota em Vendas antes de sair.');return;}
  if(hasCheckoutDraft(draft) && !window.confirm('Sair da conta e descartar as alterações não salvas da nota?')) return;
  const button = document.querySelector('#profile-signout');
  button.disabled=true;
  button.textContent='Saindo…';
  sessionGeneration++;
  try{
    await api('logout',{});
    if(draft){Object.assign(draft,emptyCheckoutDraft());persistCheckoutDraft(draft,db.accountId);}
    accountChannel?.postMessage('session-changed');
    authenticated=false;
    db={products:[],movements:[]};
    document.querySelector('#modal').close();
    location.hash='login';
    login();
    toast('Você saiu da sua conta.');
  }catch(error){toast(error.message);}
  finally{button.disabled=false;button.textContent='Sair da conta';}
};
window.addEventListener('beforeunload',event=>{
 if(!authenticated || !hasCheckoutDraft(checkoutDraft)) return;
 event.preventDefault();
 event.returnValue = '';
});
window.addEventListener('keydown',event=>{
  if(event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const checkout = document.querySelector('#pos-checkout');
  const back = event.key===salesNavigationShortcut && !event.shiftKey
    ? document.querySelector('#back-to-sales') : null;
  if(!checkout && !back) return;
  if(document.body.classList.contains('menu-open') || document.querySelector('dialog[open]')?.open) return;
  if(back){
    event.preventDefault();
    if(!event.repeat && !busy) back.click();
  } else checkout?.adegaKeydown?.(event);
});
window.addEventListener('hashchange',render);start();
