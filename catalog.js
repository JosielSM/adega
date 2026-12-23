import {orderMessage,reconcileCart,catalogVariants,cartCapacity,setCartQuantity,sameCatalogOffer,normalizeDeliveryAddress} from './cart.js';
let products=[],storeName='',whatsapp='',available=false;
const cart=new Map();
const status=document.querySelector('#catalog-status'),retry=document.querySelector('#catalog-retry');
const search=document.querySelector('#catalog-search'),category=document.querySelector('#catalog-category');
const dialog=document.querySelector('#cart-dialog'),feedback=document.querySelector('#cart-feedback');
const addressFields=['delivery-neighborhood','delivery-street','delivery-number'].map(id=>document.getElementById(id));
const rememberAddress=document.querySelector('#remember-address'),savedAddressStatus=document.querySelector('#saved-address-status');
const storeSlug=new URLSearchParams(location.search).get('loja');
const addressKey=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(storeSlug || '')?'adega.delivery-address.'+storeSlug.toLowerCase():null;
function rememberDeliveryAddress(){
 if(!addressKey || !rememberAddress || !savedAddressStatus) return;
 try{
  const address=rememberAddress.checked?normalizeDeliveryAddress(Object.fromEntries(addressFields.map(input=>[input.name,input.value]))):null;
  if(address){localStorage.setItem(addressKey,JSON.stringify(address));savedAddressStatus.textContent='Endereço salvo neste dispositivo.';}
  else{localStorage.removeItem(addressKey);savedAddressStatus.textContent=rememberAddress.checked?'Complete os três campos para salvar o endereço.':'';}
 }catch{savedAddressStatus.textContent='Não foi possível salvar o endereço neste dispositivo.';}
}
if(addressKey && rememberAddress && savedAddressStatus){
 try{
  const saved=normalizeDeliveryAddress(JSON.parse(localStorage.getItem(addressKey)||'null'));
  if(saved){addressFields.forEach(input=>{input.value=saved[input.name];});rememberAddress.checked=true;savedAddressStatus.textContent='Endereço salvo neste dispositivo.';}
 }catch{ /* The order remains available when browser storage is blocked. */ }
}
if(rememberAddress) rememberAddress.onchange=rememberDeliveryAddress;
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n);
const cashInput=document.querySelector('#cash-tender'),cashExact=document.querySelector('#cash-exact'),paymentInput=document.querySelector('#delivery-payment');
let cashCents=null,checkingOrder=false,cartSession=0;
function updateCash(){
 const cash=paymentInput.value==='Dinheiro',exact=cashExact.checked;
 document.querySelector('#cash-fields').hidden=!cash;
 document.querySelector('#cash-amount-label').hidden=exact;
 cashInput.disabled=!cash||exact;cashInput.required=cash&&!exact;
 const total=[...cart.values()].reduce((sum,item)=>sum+Math.round(item.price*100)*item.quantity,0),help=document.querySelector('#cash-feedback');
 const invalid=cash&&!exact&&cashCents!==null&&cashCents<total;
 cashInput.setAttribute('aria-invalid',String(invalid));
 help.textContent=!cash?'':exact?'Seu pedido será enviado como pagamento sem troco.':cashCents===null?'Informe o valor da nota ou do dinheiro que você vai entregar.':invalid?'O valor deve ser igual ou maior que o total de '+money(total/100)+'.':'Troco estimado: '+money((cashCents-total)/100);
}
cashInput.oninput=()=>{const digits=cashInput.value.replace(/\D/g,'').slice(0,12);cashCents=digits?Number(digits):null;cashInput.value=cashCents===null?'':money(cashCents/100);updateCash();};
cashInput.onpaste=event=>{const text=event.clipboardData?.getData('text')?.trim();if(!text)return;event.preventDefault();let value=text.replace(/R\$|\s/g,'');if(value.includes(','))value=value.replace(/\./g,'').replace(',','.');const amount=Number(value);if(Number.isFinite(amount)&&amount>=0&&amount<10000000000){cashCents=Math.round(amount*100);cashInput.value=money(cashCents/100);updateCash();}};
cashExact.onchange=updateCash;paymentInput.addEventListener('change',updateCash);updateCash();
function node(tag,text,cls=''){const element=document.createElement(tag);element.textContent=text;element.className=cls;return element;}
function photoPlaceholder(){const placeholder=node('span','','beverage-no-photo');const icon=node('span','','placeholder-icon');icon.innerHTML=categoryIcon('Outros');placeholder.append(icon,node('span','Imagem em breve'));return placeholder;}
function categoryIcon(name){
 const paths=name==='Cervejas'?'<path d="M7 6h10v14H7ZM17 8h3v8h-3M10 10v6M14 10v6M7 6V4h10v2"/>':name==='Vinhos'||name==='Espumantes'?'<path d="M8 3h8l1 7a5 5 0 0 1-10 0ZM12 15v6M8 21h8M8 8h8"/>':!name?'<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>':'<path d="M10 3h4v5c0 2 4 3 4 6v6H6v-6c0-3 4-4 4-6ZM9 3h6M7 13h10M7 17h10"/>';
 return '<svg viewBox="0 0 24 24" aria-hidden="true">'+paths+'</svg>';
}
function change(product,delta){return setQuantity(product,(cart.get(product.id)?.quantity||0)+delta);}
function setQuantity(product,quantity){
 if(!setCartQuantity(cart,product,quantity)){feedback.textContent='Confira a quantidade disponível. Unidades e embalagens usam o mesmo estoque.';status.textContent=feedback.textContent;return false;}
 feedback.textContent='';renderCart();return true;
}
function renderCart(){
 const root=document.querySelector('#cart-items');root.replaceChildren();let total=0,count=0;
 for(const item of cart.values()){
  total+=Math.round(item.price*100)*item.quantity;count+=item.quantity;
  const row=node('div','','cart-item');const info=node('div','');info.append(node('strong',item.name),node('p',money(item.price)+(item.units>1?' por embalagem':' por unidade'),'note'));row.append(info);
  const controls=node('div','','quantity');
  for(const [label,text,delta] of [['Diminuir quantidade de ','−',-1],['Aumentar quantidade de ','+',1]]){const button=node('button',text);button.type='button';button.setAttribute('aria-label',label+item.name);button.onclick=()=>change(item,delta);if(delta===1)button.disabled=item.quantity>=cartCapacity(cart,item);controls.append(button);if(delta===-1){const input=node('input','');input.type='number';input.inputMode='numeric';input.min='1';input.max=String(cartCapacity(cart,item));input.step='1';input.value=String(item.quantity);input.setAttribute('aria-label','Quantidade de '+item.name);input.oninput=()=>{const max=cartCapacity(cart,item);if(Number(input.value)>max){input.value=String(max);feedback.textContent='Estoque disponível: no máximo '+max+(item.units>1?' embalagens':' unidades')+' deste item. Unidades e embalagens dividem o mesmo saldo.';}};input.onchange=()=>{if(!input.value||!setQuantity(item,Number(input.value))){input.value=String(cart.get(item.id)?.quantity||item.quantity);}};controls.append(input);}}
  const remove=node('button','Remover','remove-item');remove.onclick=()=>{cart.delete(item.id);renderCart();};remove.setAttribute('aria-label','Remover '+item.name);row.append(controls,remove);root.append(row);
 }
 if(!count)root.append(node('p','Seu carrinho está vazio. Escolha uma bebida no catálogo.'));
 document.querySelector('#cart-total').textContent='Total estimado: '+money(total/100);
 document.querySelector('#dock-total').textContent=money(total/100);
 document.querySelector('#dock-count').textContent=count?count+(count===1?' item no carrinho':' itens no carrinho'):'Seu carrinho está vazio';
 document.querySelector('#header-cart-count').textContent=String(count);
 for(const id of ['open-cart','header-cart'])document.getElementById(id).setAttribute('aria-label','Abrir carrinho, '+count+' itens, '+money(total/100));
 document.querySelector('#cart-dock').hidden=!available;
 document.querySelector('#review-order').disabled=!count||!available;
 document.querySelector('#checkout').disabled=checkingOrder||!count||!available||!/^55\d{10,11}$/.test(whatsapp);
 if(available&&!whatsapp)feedback.textContent='Esta distribuidora ainda não configurou o WhatsApp para pedidos.';
 updateCash();
}
function render(){
 const list=products.filter(p=>(p.name+' '+p.brand).toLocaleLowerCase('pt-BR').includes(search.value.toLocaleLowerCase('pt-BR'))&&(!category.value||p.category===category.value));
 const root=document.querySelector('#catalog-products');root.replaceChildren();
 for(const name of [...new Set(list.map(p=>p.category))]){
  const section=node('section','','catalog-section'),heading=node('div','','category-heading');heading.append(node('h2',name));heading.append(node('span',list.filter(p=>p.category===name).length+' opções','category-count'));section.append(heading);
  const grid=node('div','','beverage-grid');
  for(const p of list.filter(p=>p.category===name)){const card=node('article','','beverage'),media=node('div','','beverage-media');if(p.image&&p.image.startsWith('/api/catalog/image?')){const photo=node('img','','beverage-photo');photo.src=p.image;photo.alt=p.name;photo.loading='lazy';photo.decoding='async';photo.onerror=()=>{photo.remove();media.replaceChildren(photoPlaceholder());};media.append(photo);}else media.append(photoPlaceholder());card.append(media);for(const [tag,cls,text] of [['span','category',p.units>1?'Embalagem completa':'Unidade'],['h3','',p.name],['p','brand',p.brand||name],['p','price',money(p.price)]])card.append(node(tag,text,cls));
  const add=node('button','＋ Adicionar','add-cart');add.type='button';add.setAttribute('aria-label','Adicionar '+p.name+' ao carrinho');add.disabled=!whatsapp;add.onclick=()=>chooseQuantity(p);card.append(add);grid.append(card);}
  section.append(grid);root.append(section);
 }
 document.querySelectorAll('[data-category]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.category===category.value)));
 status.textContent=list.length?`${list.length} bebidas disponíveis${whatsapp?'':' · Pedidos pelo WhatsApp ainda não configurados.'}`:products.length?'Nenhuma bebida encontrada. Ajuste os filtros.':'Nenhum produto disponível no momento.';
}
async function load(){
 retry.hidden=true;
 try{const response=await fetch('/api/catalog?v=2&loja='+encodeURIComponent(new URLSearchParams(location.search).get('loja')||''),{credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(20000)});const result=await response.json();if(!response.ok)throw Error(result.error||'Catálogo indisponível.');
 available=true;storeName=result.name;whatsapp=result.whatsapp||'';products=catalogVariants(result.products);
 const changed=reconcileCart(cart,products);if(changed)feedback.textContent='O catálogo mudou. Confira os itens e valores antes de continuar.';
 document.querySelector('.brand-scene').hidden=false;window.dispatchEvent(new Event('catalog-ready'));
 document.title=result.name+' · Catálogo';document.querySelector('#store-name').textContent=result.name;
 document.querySelector('#store-logo').src=/^data:image\/(?:png|webp);base64,/.test(result.logo)?result.logo:'/assets/logo.svg';
 const selected=category.value;category.replaceChildren(new Option('Todas',''));for(const name of [...new Set(products.map(p=>p.category))])category.add(new Option(name,name));category.value=selected;
 const shortcuts=document.querySelector('#category-shortcuts');shortcuts.replaceChildren();
 for(const name of ['',...new Set(products.map(p=>p.category))]){const button=node('button','','category-shortcut');button.type='button';button.dataset.category=name;button.setAttribute('aria-pressed',String(name===category.value));const icon=node('span','','category-icon');icon.setAttribute('aria-hidden','true');icon.innerHTML=categoryIcon(name);button.append(icon,node('span',name||'Todos'));button.onclick=()=>{category.value=name;render();};shortcuts.append(button);}shortcuts.hidden=false;
 document.querySelector('#catalog-filters').hidden=false;document.querySelector('#catalog-note').hidden=false;render();renderCart();return {ok:true,changed};
 }catch(error){available=false;document.querySelector('.brand-scene').hidden=true;products=[];document.querySelector('#catalog-products').replaceChildren();document.querySelector('#catalog-filters').hidden=true;document.querySelector('#category-shortcuts').hidden=true;document.querySelector('#catalog-note').hidden=true;status.textContent=error.message;feedback.textContent='Não foi possível confirmar o catálogo. Reconecte e tente novamente.';retry.hidden=false;renderCart();return {ok:false};}
}
const quantityDialog=document.querySelector('#quantity-dialog'),quantityInput=document.querySelector('#add-quantity'),quantityError=document.querySelector('#quantity-error'),quantityButton=document.querySelector('#confirm-quantity');
let selectedOffer=null,checkingQuantity=false,quantitySession=0;
function selectedProduct(){return products.find(p=>p.id===selectedOffer?.id);}
function quantityLimit(product){return Math.max(0,cartCapacity(cart,product)-(cart.get(product.id)?.quantity||0));}
function updateQuantity(){
 const product=selectedProduct(),quantity=Number(quantityInput.value),limit=product?quantityLimit(product):0;
 const valid=!!quantityInput.value&&Number.isSafeInteger(quantity)&&quantity>0&&quantity<=limit&&available;
 quantityInput.max=String(limit);document.querySelector('#quantity-available').textContent=product?'Você pode adicionar até '+limit+(product.units>1?' embalagens.':' unidades.'):'Produto indisponível no momento.';
 document.querySelector('#quantity-subtotal').textContent='Subtotal: '+money(valid?Math.round(product.price*100)*quantity/100:0);
 quantityButton.disabled=!valid||checkingQuantity;document.querySelector('#quantity-minus').disabled=checkingQuantity||quantity<=1;document.querySelector('#quantity-plus').disabled=checkingQuantity||quantity>=limit||!limit;
 quantityError.textContent=quantityInput.value&&!valid?'Informe uma quantidade inteira entre 1 e '+limit+'.':'';
}
function showQuantityOffer(product){
 selectedOffer=product;
 document.querySelector('#quantity-product').textContent=product.name;
 document.querySelector('#quantity-price').textContent=money(product.price)+(product.units>1?' por embalagem':' por unidade');
}
function chooseQuantity(product){
 quantitySession++;
 quantityInput.value='';quantityError.textContent='';
 showQuantityOffer(product);
 updateQuantity();quantityDialog.showModal();quantityInput.focus();
}
quantityInput.oninput=updateQuantity;
for(const [id,delta] of [['quantity-minus',-1],['quantity-plus',1]])document.getElementById(id).onclick=()=>{quantityInput.value=String(Math.max(1,(Number(quantityInput.value)||0)+delta));updateQuantity();};
document.querySelector('#close-quantity').onclick=()=>quantityDialog.close();
document.querySelector('#quantity-form').onsubmit=async event=>{
 event.preventDefault();if(checkingQuantity)return;
 const before=selectedOffer,availableOffer=selectedProduct(),quantity=Number(quantityInput.value);
 if(!before||!availableOffer||!quantityInput.value||!Number.isSafeInteger(quantity)||quantity<1||quantity>quantityLimit(availableOffer)){updateQuantity();return;}
 const session=quantitySession;
 checkingQuantity=true;quantityInput.disabled=true;quantityButton.textContent='Conferindo…';updateQuantity();
 try{
  const result=await load();
  if(!quantityDialog.open || session!==quantitySession)return;
  const current=selectedProduct();
  if(!result.ok||!current){quantityError.textContent='Não foi possível confirmar este produto. Reconecte e tente novamente.';return;}
  if(!sameCatalogOffer(current,before)||result.changed){showQuantityOffer(current);quantityError.textContent='O catálogo mudou. Confira a embalagem, o preço e a quantidade antes de adicionar.';return;}
  if(quantity>quantityLimit(current)){quantityError.textContent='O estoque mudou. Há '+quantityLimit(current)+' disponíveis para adicionar.';return;}
  if(change(current,quantity)){quantityDialog.close();status.textContent=quantity+' × '+current.name+' adicionado ao carrinho.';}
 }finally{checkingQuantity=false;quantityInput.disabled=false;quantityButton.textContent='Adicionar ao carrinho';const message=quantityError.textContent;updateQuantity();if(message&&session===quantitySession)quantityError.textContent=message;}
};
search.oninput=render;category.onchange=render;retry.onclick=load;
for(const id of ['open-cart','header-cart','review-order'])document.getElementById(id).onclick=()=>{renderCart();dialog.showModal();};
dialog.addEventListener('close',()=>{cartSession++;});
document.querySelector('#close-cart').onclick=()=>dialog.close();
document.querySelector('#checkout').onclick=async event=>{
 if(checkingOrder) return;
 for(const input of addressFields){input.setCustomValidity(input.value.trim()?'':'Preencha este campo do endereço.');if(!input.reportValidity()){feedback.textContent='Preencha bairro, rua e número antes de continuar.';input.focus();return;}}
 if(rememberAddress?.checked) rememberDeliveryAddress();
 const addressText=()=>`Bairro: ${addressFields[0].value.trim()}\nRua: ${addressFields[1].value.trim()}\nNúmero: ${addressFields[2].value.trim()}`;
 const address=addressText();
 const payment=document.querySelector('#delivery-payment');
 if(!['Pix','Dinheiro','Cartão de débito','Cartão de crédito'].includes(payment.value)){feedback.textContent='Escolha a forma de pagamento antes de continuar.';payment.reportValidity();return;}
 const cashTender=payment.value==='Dinheiro'?(cashExact.checked?null:cashCents===null?undefined:cashCents/100):undefined;
 const selectedPayment=payment.value;
 const cashTotal=[...cart.values()].reduce((sum,item)=>sum+Math.round(item.price*100)*item.quantity,0);
 if(payment.value==='Dinheiro'&&!cashExact.checked&&(cashCents===null||cashCents<cashTotal)){updateCash();feedback.textContent='Informe um valor para troco igual ou maior que o total, ou escolha pagar o valor exato.';cashInput.setAttribute('aria-invalid','true');cashInput.focus();return;}
 const orderSession=cartSession;
 const selectedWhatsapp=whatsapp;
 const selectedItems=[...cart.values()].map(({id,quantity})=>({id,quantity}));
 const button=event.currentTarget;checkingOrder=true;button.disabled=true;button.textContent='Conferindo pedido…';feedback.textContent='';
 try{const result=await load();if(!result.ok||result.changed||!cart.size||!/^55\d{10,11}$/.test(whatsapp))return;
 if(!dialog.open || cartSession!==orderSession)return;
 if(whatsapp!==selectedWhatsapp){feedback.textContent='O WhatsApp da distribuidora mudou. Confira e finalize novamente.';return;}
 const response=await fetch('/api/catalog/checkout',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(20000),body:JSON.stringify({slug:new URLSearchParams(location.search).get('loja'),items:selectedItems})});
 const checked=await response.json();
 if(!response.ok){await load();feedback.textContent=checked.error||'Estoque insuficiente. Confira o carrinho.';return;}
 if(!dialog.open || cartSession!==orderSession)return;
 if(checked.whatsapp!==selectedWhatsapp){await load();feedback.textContent='O WhatsApp da distribuidora mudou. Confira e finalize novamente.';return;}
 if(checked.items.length!==cart.size||checked.items.some(item=>{
  const current=cart.get(item.id);
  return !current||!sameCatalogOffer(current,item)||current.quantity!==item.quantity;
 })){await load();feedback.textContent='O pedido mudou. Confira as embalagens, os valores e as quantidades antes de tentar novamente.';return;}
 const currentCash=payment.value==='Dinheiro'?(cashExact.checked?null:cashCents===null?undefined:cashCents/100):undefined;
 if(payment.value!==selectedPayment||currentCash!==cashTender){feedback.textContent='A forma de pagamento ou o valor para troco mudou. Confira e finalize novamente.';return;}
 if(addressText()!==address){feedback.textContent='O endereço foi alterado. Confira e finalize novamente.';return;}
 const text=orderMessage(checked.items,address,selectedPayment,cashTender);
 location.assign('https://wa.me/'+checked.whatsapp+'?text='+encodeURIComponent(text));
 }catch{feedback.textContent='Não foi possível confirmar o estoque. Reconecte e tente novamente.';}finally{checkingOrder=false;button.textContent='Finalizar pelo WhatsApp';renderCart();}
};
addressFields.forEach(input=>{
 input.oninput=()=>input.setCustomValidity('');
 input.onchange=()=>{if(rememberAddress?.checked) rememberDeliveryAddress();};
});
setInterval(()=>{if(!document.hidden&&!dialog.open&&!quantityDialog.open)load();},30000);window.addEventListener('online',load);load();
