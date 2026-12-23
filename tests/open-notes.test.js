import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('open notes preserve their identity and withdrawn lines without affecting stock until checkout',async()=>{
  const db=new PGlite();
  try{
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant usage on schema auth to authenticated,anon;
    `);
    const migrations=new URL('../supabase/migrations/',import.meta.url);
    for(const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')).sort()){
      await db.exec(await readFile(new URL(file,migrations),'utf8'));
    }
    const owner=randomUUID(),other=randomUUID();
    await db.query('insert into auth.users values($1),($2)',[owner,other]);
    async function useAccount(id){
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
      await db.exec('set role authenticated');
    }
    const command=async(action,payload,request=randomUUID())=>(await db.query(
      'select public.adega_command($1,$2::jsonb,$3) as state',[action,JSON.stringify(payload),request])).rows[0].state;
    const counter=async(action,payload,request=randomUUID())=>(await db.query(
      'select public.adega_counter_command($1,$2::jsonb,$3) as state',[action,JSON.stringify(payload),request])).rows[0].state;
    const save=(payload,request)=>counter('save_open_note',payload,request);
    const checkout=async(payload,request=randomUUID())=>(await db.query(
      'select public.adega_checkout($1::jsonb,$2) as state',[JSON.stringify(payload),request])).rows[0].state;
    const read=async()=>(await db.query('select public.adega_state() as state')).rows[0].state;

    await useAccount(owner);
    let state=await command('create_product',{name:'Água',brand:'',code:'',category:'Águas',cost:2,price:5,stock:20,min:0});
    const active={id:state.products[0].id,mode:'unit',quantity:1,price:5,packSize:1,name:'Água',packLabel:'Unidade'};
    const removed={...active,quantity:2};
    const address={neighborhood:'Centro',street:'Rua das Flores',street_number:'123'};
    state=(await db.query('select public.adega_customer_save($1::jsonb,$2) as state',[
      JSON.stringify({name:'Ana da Silva',...address}),randomUUID()])).rows[0].state;
    const customerId=state.customers[0].id;
    await assert.rejects(save({party:' ',items:[active]}),/nome do cliente/);
    await assert.rejects(save({party:'Ana',items:[],removedItems:[]}),/ao menos um produto/);
    await assert.rejects(save({party:'Ana',items:[active],removedItems:[{...removed,quantity:-2}]}),/Confira os itens/);
    await assert.rejects(save({party:'Ana',items:[active],removedItems:Array(201).fill(removed)}),/200 retiradas/);

    const initialId=randomUUID();
    const initial={party:'Nome local',customerId,payment:'Dinheiro',items:[],removedItems:[removed]};
    state=await save(initial,initialId);
    const created=state.suspended[0];
    assert.equal(created.id,initialId);
    assert.equal(created.version,initialId);
    assert.equal(created.created_at,created.updated_at);
    assert.deepEqual(created.payload,{party:'Ana da Silva',customerId,payment:'Dinheiro',items:[],removedItems:[removed]});
    assert.equal(state.products[0].stock,20);
    state=await save(initial,initialId);
    assert.equal(state.suspended.length,1);

    const edit={id:initialId,version:created.version,customerId,items:[active],removedItems:[removed]};
    await assert.rejects(save({...edit,removedItems:[]}),/manter o histórico/);
    state=await save(edit);
    const edited=state.suspended[0];
    assert.equal(edited.id,created.id);
    assert.equal(edited.created_at,created.created_at);
    assert.notEqual(edited.version,created.version);
    assert.deepEqual(edited.payload.items,[active]);
    assert.deepEqual(edited.payload.removedItems,[removed]);
    assert.equal(state.products[0].stock,20);
    assert.equal((await save(initial,initialId)).suspended[0].version,edited.version);

    await assert.rejects(save(edit),/nota em aberto mudou/);
    const billing={party:'Ana',customerId,items:[active],payment:'Pix',suspendedId:initialId};
    await assert.rejects(checkout({...billing,suspendedVersion:created.version}),/nota em aberto mudou/);
    await assert.rejects(checkout(billing),/nota em aberto mudou/);
    await assert.rejects(counter('discard_suspended',{id:initialId}),/nota em aberto mudou/);

    await useAccount(other);
    assert.deepEqual((await read()).suspended,[]);
    await assert.rejects(save({...edit,version:edited.version}),/Nota em aberto não encontrada/);
    await assert.rejects(save({customerId,party:'Ana',items:[active]}),/Cliente não encontrado/);
    await assert.rejects(db.query('select public.adega_checkout_v17($1::jsonb,$2)',[
      JSON.stringify(billing),randomUUID()]),/permission denied/);
    await assert.rejects(db.query('select public.adega_counter_command_v17($1,$2::jsonb,$3)',[
      'discard_suspended',JSON.stringify({id:initialId}),randomUUID()]),/permission denied/);

    await useAccount(owner);
    const saleId=randomUUID(),finalized={...billing,suspendedVersion:edited.version};
    state=await checkout(finalized,saleId);
    assert.deepEqual(state.suspended,[]);
    assert.equal(state.products[0].stock,19);
    const registered=state.movements.filter(movement=>movement.saleId===saleId);
    assert.equal(registered.length,1);
    assert.equal(registered[0].quantity,1);
    assert.equal(registered[0].customerId,customerId);
    assert.deepEqual(registered[0].customerAddress,address);
    assert.equal((await checkout(finalized,saleId)).products[0].stock,19);
    await assert.rejects(checkout(finalized),/Nota em aberto não encontrada/);

    const olderId=randomUUID();
    state=await counter('suspend_sale',{party:'Cliente antigo',items:[active]},olderId);
    const older=state.suspended[0];
    assert.equal(older.version,null);
    state=await save({id:olderId,version:null,party:older.payload.party,items:[active],removedItems:[]});
    assert.equal(state.suspended[0].id,olderId);
    assert.equal(state.suspended[0].payload.party,'Cliente antigo');
    assert.notEqual(state.suspended[0].version,null);

    const splitId=randomUUID(),discountedNoteId=randomUUID();
    const opened=await counter('cash_open',{amount:100});
    const shiftId=opened.cashShifts.find(shift=>!shift.closed_at).id;
    const discountedItems=[{...active,quantity:2,discount:1},active];
    const note={party:'Ana',payment:'Dividido',items:discountedItems,orderDiscount:0.03};
    state=await save(note,discountedNoteId);
    assert.deepEqual(state.suspended.find(row=>row.id===discountedNoteId).payload.items,discountedItems);
    assert.equal(state.suspended.find(row=>row.id===discountedNoteId).payload.orderDiscount,0.03);

    const payments=[{method:'Pix',amount:8},{method:'Dinheiro',amount:5.97}];
    const split={...note,payments,tender:10,cashShiftId:shiftId,suspendedId:discountedNoteId,suspendedVersion:discountedNoteId};
    await assert.rejects(checkout({...split,payments:[payments[0],{method:'Pix',amount:5.97}]}),/Confira as formas/);
    await assert.rejects(checkout({...split,payments:[payments[0],{method:'Dinheiro',amount:5}]}),/soma dos pagamentos/);
    await assert.rejects(checkout({...split,tender:5.96}),/dinheiro recebido/);
    await assert.rejects(checkout({...split,items:[{...active,discount:5.01}]}),/excede o subtotal/);
    await assert.rejects(checkout({...split,orderDiscount:14}),/maior que zero/);
    state=await read();
    assert.equal(state.products[0].stock,19);
    assert.equal(state.payments.length,0);
    assert.ok(state.suspended.some(row=>row.id===discountedNoteId));

    state=await checkout(split,splitId);
    const lines=state.movements.filter(movement=>movement.saleId===splitId);
    assert.deepEqual(lines.map(line=>line.lineTotal).sort(),[4.99,8.98]);
    assert.equal(lines.find(line=>line.quantity===2).itemDiscount,1);
    assert.deepEqual(lines.map(line=>line.orderDiscount).sort(),[0.01,0.02]);
    assert.equal(state.cashExpected,105.97);
    assert.equal(state.products[0].stock,16);
    assert.equal(state.suspended.some(row=>row.id===discountedNoteId),false);
    state=await checkout(split,splitId);
    assert.deepEqual(state.payments.map(({method,amount})=>({method,amount})).sort((a,b)=>b.amount-a.amount),payments);
    assert.equal(state.products[0].stock,16);

    const report=(await db.query(`select public.adega_cash_report(
      (now() at time zone 'America/Sao_Paulo')::date,
      (now() at time zone 'America/Sao_Paulo')::date+1) as report`)).rows[0].report;
    assert.deepEqual(report.receipts,[{method:'Dinheiro',amount:5.97},{method:'Pix',amount:13}]);
    assert.deepEqual(report.sales,{count:2,total:18.97,grossProfit:10.97});
    state=(await db.query('select public.adega_cancel_sale($1,$2) as state',[lines[0].id,randomUUID()])).rows[0].state;
    assert.equal(state.cashExpected,105.97);
    assert.equal(state.cashRefunds.find(refund=>refund.id===splitId).amount,5.97);
    assert.equal(state.products[0].stock,19);

    const saveCustomer=async(payload,request=randomUUID())=>(await db.query(
      'select public.adega_customer_save($1::jsonb,$2) as state',[JSON.stringify(payload),request])).rows[0].state;
    const deleteCustomer=async(id,request=randomUUID())=>(await db.query(
      'select public.adega_delete_customer($1,$2) as state',[id,request])).rows[0].state;
    const receive=async(id,amount)=>(await db.query(
      'select public.adega_receive_sale($1::jsonb,$2) as state',
      [JSON.stringify({id,amount,payment:'Pix'}),randomUUID()])).rows[0].state;
    state=await saveCustomer({name:'Ana da Silva'});
    const otherCustomer=state.customers.find(customer=>customer.id!==customerId);
    const linkedNoteId=randomUUID();
    await save({customerId,items:[active],payment:'Pix'},linkedNoteId);
    const linkedSaleId=randomUUID(),otherSaleId=randomUUID();
    const receivable={party:'Ana da Silva',items:[active],payment:'A receber',cashShiftId:shiftId};
    await checkout({...receivable,customerId},linkedSaleId);
    await checkout({...receivable,customerId:otherCustomer.id},otherSaleId);
    await receive(linkedSaleId,2);

    const updateId=randomUUID(),change={id:customerId,name:'  Ana Atualizada  ',phone:'  92999999999  '};
    state=await saveCustomer(change,updateId);
    assert.deepEqual(state.customers.find(customer=>customer.id===customerId),{id:customerId,name:'Ana Atualizada',phone:'92999999999',...address});
    assert.deepEqual((await saveCustomer(change,updateId)).customers,state.customers);
    await assert.rejects(saveCustomer({...change,name:'Outra alteração'},updateId),/Identificador de operação já utilizado/);
    await assert.rejects(saveCustomer({...change,name:'  '}),/nome de cliente/);
    await assert.rejects(saveCustomer({...change,phone:'9'.repeat(31)}),/telefone/);
    await assert.rejects(saveCustomer({...change,street:42}),/bairro, a rua e o número/);
    await assert.rejects(saveCustomer({...change,street_number:'1'.repeat(21)}),/bairro, a rua e o número/);
    const updatedAddress={neighborhood:'São Jorge',street:'Rua Nova',street_number:'S/N'};
    state=await saveCustomer({...change,...updatedAddress});
    assert.deepEqual(state.customers.find(customer=>customer.id===customerId),{id:customerId,name:'Ana Atualizada',phone:'92999999999',...updatedAddress});
    assert.equal(state.suspended.find(row=>row.id===linkedNoteId).payload.party,'Ana da Silva');
    assert.equal(state.movements.find(row=>row.saleId===linkedSaleId).party,'Ana da Silva');
    assert.deepEqual(state.movements.find(row=>row.saleId===linkedSaleId).customerAddress,address);
    assert.equal(state.movements.find(row=>row.saleId===otherSaleId).customerAddress,null);

    await useAccount(other);
    await assert.rejects(saveCustomer(change),/Cliente não encontrado/);
    await assert.rejects(deleteCustomer(customerId),/Cliente não encontrado/);
    await useAccount(owner);

    const deleteId=randomUUID();
    state=await deleteCustomer(customerId,deleteId);
    assert.deepEqual(state.customers,[otherCustomer]);
    const unlinked=state.suspended.find(row=>row.id===linkedNoteId);
    assert.equal(unlinked.version,deleteId);
    assert.deepEqual(unlinked.payload,{party:'Ana da Silva',customerId:null,payment:'Pix',items:[active],removedItems:[]});
    assert.equal(state.movements.find(row=>row.saleId===linkedSaleId).customerId,customerId);
    assert.equal(state.movements.find(row=>row.saleId===otherSaleId).customerId,otherCustomer.id);
    assert.deepEqual((await db.query('select customer_id,historical_customer_id from public.adega_movements where sale_id=$1',[linkedSaleId])).rows[0],
      {customer_id:null,historical_customer_id:customerId});
    assert.deepEqual(state.movements.find(row=>row.saleId===linkedSaleId).customerAddress,address);
    assert.equal(state.payments.find(row=>row.sale_id===linkedSaleId).amount,2);
    assert.deepEqual((await deleteCustomer(customerId,deleteId)).customers,[otherCustomer]);
    await assert.rejects(deleteCustomer(otherCustomer.id,deleteId),/Identificador de operação já utilizado/);
    await assert.rejects(save({id:linkedNoteId,version:linkedNoteId,...unlinked.payload}),/nota em aberto mudou/);
    await save({id:linkedNoteId,version:deleteId,...unlinked.payload});
    state=await receive(linkedSaleId,3);
    assert.equal(state.movements.find(row=>row.saleId===linkedSaleId).payment,'Pix');
    assert.equal(state.movements.find(row=>row.saleId===otherSaleId).payment,'A receber');
  }finally{
    await db.close();
  }
});
