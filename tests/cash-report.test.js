import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('period report separates sales, receipts, drawer entries and closing snapshots across Brasília midnight',async()=>{
  const db=new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant usage on schema auth to authenticated,anon;
    `);
    const folder=new URL('../supabase/migrations/',import.meta.url);
    for(const file of (await readdir(folder)).filter(name=>name.endsWith('.sql')).sort())
      await db.exec(await readFile(new URL(file,folder),'utf8'));
    const owner=randomUUID(),other=randomUUID(),product=randomUUID(),shift=randomUUID(),onCredit=randomUUID();
    await db.query('insert into auth.users values($1),($2)',[owner,other]);
    await db.query(`insert into public.adega_products(id,owner_id,name,category,cost,price,stock)
       values ($1,$2,'Cerveja','Cervejas',3,10,20)`,[product,owner]);
    await db.query(`insert into public.adega_cash_shifts(id,owner_id,opening,opened_at,closed_at,expected,counted)
       values ($1,$2,100,'2026-12-07 02:30Z','2026-12-07 22:00Z',125,124)`,[shift,owner]);
    await db.query(`insert into public.adega_cash_shifts(owner_id,opening,opened_at,closed_at,expected,counted)
       select $1,30,t,t+interval '5 minutes',30,30
       from generate_series('2026-12-10 13:00Z'::timestamptz,'2026-12-10 20:00Z',interval '10 minutes') t`,[owner]);
    await db.query(`insert into public.adega_movements(owner_id,product_id,name,type,quantity,price,cost,payment,sale_id,created_at,cancelled_at)
      values ($1,$2,'Cerveja','sale',1,10,3,'Dinheiro',gen_random_uuid(),'2026-12-07 02:59Z',null),
       ($1,$2,'Cerveja','sale',2,10,3,'Dinheiro',gen_random_uuid(),'2026-12-07 03:00Z',null),
       ($1,$2,'Cerveja','sale',1,15,3,'Pix',gen_random_uuid(),'2026-12-07 16:00Z',null),
       ($1,$2,'Cerveja','sale',1,18,3,'A receber',$3,'2026-12-06 22:00Z',null),
       ($1,$2,'Cerveja','sale',1,11,3,'Dinheiro',gen_random_uuid(),'2026-12-07 17:00Z','2026-12-07 17:30Z')`,[owner,product,onCredit]);
    await db.query(`insert into public.adega_sale_payments(id,owner_id,sale_id,amount,method,received_at,cash_shift_id)
       values (gen_random_uuid(),$1,$2,8,'Dinheiro','2026-12-07 18:00Z',$3)`,[owner,onCredit,shift]);
    await db.query(`insert into public.adega_cash_entries(id,owner_id,shift_id,kind,amount,reason,created_at)
       values (gen_random_uuid(),$1,$2,'withdrawal',3,'Sangria','2026-12-07 21:00Z')`,[owner,shift]);
    async function useAccount(id){
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
      await db.exec('set role authenticated');
    }
    const report=async(start,end)=>(await db.query('select public.adega_cash_report($1,$2) as result',[start,end])).rows[0].result;
    await useAccount(owner);
    const day=await report('2026-12-07','2026-12-08');
    assert.deepEqual(day.sales,{count:2,total:35,grossProfit:26});
    assert.deepEqual(day.receipts,[{method:'Dinheiro',amount:28},{method:'Pix',amount:15}]);
    assert.deepEqual(day.entries,[{kind:'withdrawal',amount:3}]);
    assert.equal(day.withdrawals[0].reason,'Sangria');
    assert.equal(day.withdrawals[0].purpose,null,'historical withdrawals need no category backfill');
    assert.equal(day.shifts[0].id,shift);
    assert.equal(day.shifts[0].expected,125);
    assert.equal(day.shifts[0].counted,124);
    const month=await report('2026-12-01','2027-01-01');
    assert.equal(month.shifts.length,44,'historical reports must not truncate shifts to 30');
    assert.deepEqual(month.sales,{count:4,total:63,grossProfit:48});
    await assert.rejects(report('2026-12-01','2027-01-02'),/dia ou mês válido/);
    const attempt={party:'Cliente',payment:'Pix',cashShiftId:shift,items:[{id:product,mode:'unit',quantity:1,price:10}]};
    await assert.rejects(db.query('select public.adega_checkout($1::jsonb,$2)',[JSON.stringify(attempt),randomUUID()]),/Abra ou confira o caixa/);
    await useAccount(other);
    assert.deepEqual(await report('2026-12-07','2026-12-08'),{sales:{count:0,total:0,grossProfit:0},receipts:[],entries:[],withdrawals:[],shifts:[]});
    await db.exec('reset role; set role anon');
    await assert.rejects(report('2026-12-07','2026-12-08'),/permission denied/);

    await useAccount(owner);
    const counter=async(action,payload,id=randomUUID())=>(await db.query(
      'select public.adega_counter_command($1,$2::jsonb,$3) as state',[action,JSON.stringify(payload),id])).rows[0].state;
    await counter('cash_open',{amount:100});
    const [open]=(await db.query('select id from public.adega_cash_shifts where closed_at is null')).rows;
    const withdrawal={shiftId:open.id,kind:'withdrawal',amount:25.50,reason:'  Produtos de limpeza  ',purpose:'expense'};
    await assert.rejects(counter('cash_adjustment',{...withdrawal,shiftId:shift}),/caixa está fechado ou mudou/);
    await assert.rejects(counter('cash_adjustment',{...withdrawal,amount:100.01}),/excede/);
    await assert.rejects(counter('cash_adjustment',{...withdrawal,reason:'   '}),/motivo/);
    await assert.rejects(counter('cash_adjustment',{...withdrawal,purpose:'invalid'}),/categoria/);
    const operation=randomUUID();
    const changed=await counter('cash_adjustment',withdrawal,operation);
    assert.equal(changed.cashExpected,74.50);
    const posted=changed.cashEntries.find(entry=>entry.id===operation);
    assert.equal(posted.purpose,'expense');
    assert.equal(posted.reason,'Produtos de limpeza');
    assert.equal((await counter('cash_adjustment',withdrawal,operation)).cashExpected,74.50);
    await counter('cash_close',{id:open.id,amount:74.50});
    assert.equal(Number((await db.query('select expected from public.adega_cash_shifts where id=$1',[open.id])).rows[0].expected),74.50);
    const [{start,end}]=(await db.query(`
      select local_day::text as start,(local_day+1)::text as end
      from (select ($1::timestamptz at time zone 'America/Sao_Paulo')::date as local_day) day`,[posted.created_at])).rows;
    const daily=await report(start,end);
    assert.deepEqual(daily.withdrawals.find(entry=>entry.purpose==='expense'),{
      amount:25.50,reason:'Produtos de limpeza',purpose:'expense',created_at:posted.created_at
    });
    await assert.rejects(counter('cash_adjustment',withdrawal),/caixa está fechado ou mudou/);
  } finally {
    await db.close();
  }
});

test('cash report filters include leap day and use the local business day',async()=>{
  const context=vm.createContext({});
  vm.runInContext(await readFile(new URL('../cash-ui.js',import.meta.url),'utf8'),context);
  assert.equal(vm.runInContext("cashDay('2026-12-07T02:59:00Z')",context),'2026-12-06');
  assert.equal(vm.runInContext("cashReportRange('month','2028-02').end",context),'2028-03-01');
  assert.equal(vm.runInContext("cashReportRange('day','2028-02-29').end",context),'2028-03-01');
  assert.equal(vm.runInContext("cashReportRange('day','2026-02-29')",context),null);
  assert.equal(vm.runInContext('cashDifference(124,125)',context),-1);
});

test('cash report exports preserve period amounts, classify expenses and distinguish open drawers',async()=>{
  const report={
    sales:{count:4,total:235.10,grossProfit:-6.20},
    receipts:[{method:'Pix',amount:150.10},{method:'Dinheiro',amount:34.01}],
    entries:[{kind:'withdrawal',amount:35.50}],
    withdrawals:[
      {created_at:'2026-12-12T04:43:00Z',purpose:'expense',reason:'Material de limpeza',amount:10.50},
      {created_at:'2026-12-12T04:50:00Z',purpose:'transfer',reason:'Guardado',amount:25}
    ],
    shifts:[
      {opened_at:'2026-12-12T03:00:00Z',closed_at:null,opening:100,expected:123.45,counted:null},
      {opened_at:'2026-12-11T11:00:00Z',closed_at:'2026-12-11T22:00:00Z',opening:100,expected:120,counted:119.60}
    ]
  };
  const context=vm.createContext({report});
  vm.runInContext(await readFile(new URL('../cash-ui.js',import.meta.url),'utf8'),context);
  const document=JSON.parse(vm.runInContext(
    "JSON.stringify(cashReportDocument(report,cashReportRange('month','2026-12'),'Adega',new Date('2026-12-12T14:00:00Z')))",
    context
  ));
  assert.equal(document.filename,'Adega-caixa-mes-2026-12');
  assert.equal(document.company,'Adega');
  assert.deepEqual(document.metrics.map(metric=>metric.value),[235.10,-6.20,184.11,10.50,-16.70,4]);
  assert.equal(document.metrics[1].tone,'negative');
  assert.deepEqual(document.sections[2].rows[0].slice(1),['Em andamento',100,123.45,null,null]);
  assert.equal(document.sections[2].rows[1].at(-1),-0.40);
  assert.deepEqual(document.sections[3].rows.map(row=>row.slice(1)),[
    ['Despesa da loja','Material de limpeza',10.50],['Retirada para guardar','Guardado',25]
  ]);
  assert.equal(vm.runInContext(`
    cashReportDocument({sales:{count:0,total:0,grossProfit:0},receipts:[],entries:[],shifts:[]},
      cashReportRange('day','2026-12-12'),'Adega').sections.every(section=>section.rows.length===0 && section.empty)
  `,context),true);
});
