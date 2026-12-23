import test from 'node:test';
import assert from 'node:assert/strict';
import {orderMessage,reconcileCart,cartCapacity,setCartQuantity,normalizeDeliveryAddress} from '../cart.js';
test('WhatsApp draft includes only products, quantities, values and total',()=>{
 const text=orderMessage([{name:'Bebida A',brand:'Marca',price:10.10,quantity:3},{name:'Bebida B',price:5.50,quantity:2}]);
 assert.match(text,/3 × Bebida A/);assert.match(text,/Total a pagar:.*41,30/);
 assert.doesNotMatch(text,/Olá|Observações|confirme|Obrigado|Marca/);
});
test('cart rechecks availability and price before checkout',()=>{
 const cart=new Map([['a',{id:'a',price:10,quantity:2}],['b',{id:'b',price:5,quantity:1}]]);
 assert.equal(reconcileCart(cart,[{id:'a',name:'A',price:12,stockUnits:10}]),true);
 assert.equal(cart.has('b'),false);assert.equal(cart.get('a').price,12);assert.equal(cart.get('a').quantity,2);
 assert.equal(reconcileCart(cart,[{id:'a',name:'A',price:12,stockUnits:10}]),false);
});
test('cart requires rechecking changed packaging even when price and quantity are unchanged',()=>{
 const oldPack={id:'a:pack',name:'Cerveja · Caixa com 6 un.',price:30,units:6,stockUnits:48,quantity:2};
 const cart=new Map([[oldPack.id,oldPack]]);
 const resized={...oldPack,name:'Cerveja · Caixa com 12 un.',units:12};
 assert.equal(reconcileCart(cart,[resized]),true);
 assert.equal(cart.get(oldPack.id).quantity,2);
 assert.equal(cart.get(oldPack.id).units,12);
 assert.equal(reconcileCart(cart,[{...resized,stockUnits:36}]),false);
});

test('delivery address is included in WhatsApp draft with line breaks',()=>{
 const text=orderMessage([{name:'Skol',price:15,quantity:2}],' Rua A, 123\nCentro, Manaus - AM\nCasa 2 ');
 assert.match(text,/Total a pagar:.*30,00/);
 assert.match(text,/\*Endereço de entrega\*\nRua A, 123\nCentro, Manaus - AM\nCasa 2$/);
});

test('saved delivery addresses contain only the three valid, trimmed fields',()=>{
 assert.deepEqual(normalizeDeliveryAddress({neighborhood:' Centro ',street:' Rua A ',number:' S/N ',extra:'ignored'}),{neighborhood:'Centro',street:'Rua A',number:'S/N'});
 for(const address of [null,{neighborhood:'Centro',street:'Rua A',number:''},{neighborhood:'Centro',street:'Rua A',number:123},{neighborhood:'Centro',street:'Rua A',number:'1'.repeat(21)}])assert.equal(normalizeDeliveryAddress(address),null);
});

test('typed quantities can exceed 99 and share the available stock across units and packages',()=>{
 const cart=new Map(),unit={id:'a:unit',productId:'a',stockUnits:240,units:1,price:5},pack={...unit,id:'a:pack',units:12,price:50};
 assert.equal(setCartQuantity(cart,unit,120),true);assert.equal(cart.get(unit.id).quantity,120);
 assert.equal(cartCapacity(cart,pack),10);assert.equal(setCartQuantity(cart,pack,10),true);
 assert.equal(setCartQuantity(cart,unit,121),false);assert.equal(setCartQuantity(cart,pack,11),false);
 for(const quantity of [-1,1.5,NaN,Infinity])assert.equal(setCartQuantity(cart,unit,quantity),false);
 assert.equal(setCartQuantity(cart,unit,0),true);assert.equal(cart.has(unit.id),false);
 assert.equal(cartCapacity(cart,pack),20);
});

test('WhatsApp order includes the chosen payment method together with address and total',()=>{
 for(const payment of ['Pix','Dinheiro','Cartão de débito','Cartão de crédito']){
  const text=orderMessage([{name:'Bebida',price:5,quantity:3}],'Bairro: Centro\nRua: A\nNúmero: 10',payment);
  assert.ok(text.endsWith('💳 *Forma de pagamento*\n'+payment));
  assert.match(text,/15,00/);assert.match(text,/Bairro: Centro/);
 }
});

test('cash orders include the tender amount and exact change in cents',()=>{
 const items=[{name:'Bebida',price:19.90,quantity:3}];
 const text=orderMessage(items,'Rua A','Dinheiro',100);
 assert.match(text,/Total a pagar:.*59,70/);
 assert.match(text,/Troco para:.*100,00/);
 assert.match(text,/Troco a devolver:.*40,30/);
 assert.match(orderMessage(items,'','Dinheiro',59.70),/Troco a devolver:.*0,00/);
 assert.match(orderMessage(items,'','Dinheiro',null),/Sem troco/);
 for(const value of [50,0,-10,NaN,Infinity,'100'])assert.throws(()=>orderMessage(items,'','Dinheiro',value),/igual ou maior/);
 for(const method of ['Pix','Cartão de débito','Cartão de crédito'])assert.doesNotMatch(orderMessage(items,'',method,100),/Troco para|Troco a devolver|Sem troco/);
});
