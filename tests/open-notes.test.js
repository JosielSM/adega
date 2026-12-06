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
    state=(await db.query('select public.adega_customer_save($1::jsonb,$2) as state',[
      JSON.stringify({name:'Ana da Silva'}),randomUUID()])).rows[0].state;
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
  }finally{
    await db.close();
  }
});
