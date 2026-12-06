import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('the schema marker is public and state revisions track only the current account',async ()=>{
  const db = new PGlite();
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
    const migrations = new URL('../supabase/migrations/',import.meta.url);
    for(const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')).sort()){
      await db.exec(await readFile(new URL(file,migrations),'utf8'));
    }
    const first = randomUUID();
    const second = randomUUID();
    await db.query('insert into auth.users values($1),($2)',[first,second]);
    await db.exec('set role anon');
    assert.equal((await db.query('select public.adega_schema_version() as version')).rows[0].version,18);
    await assert.rejects(db.query('select public.adega_state_revision()'),/permission denied/);

    async function asAccount(id){
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
      await db.exec('set role authenticated');
    }
    const revision = async ()=>(await db.query('select public.adega_state_revision() as marker')).rows[0].marker.revision;
    await asAccount(first);
    assert.equal(await revision(),'0');
    await db.query("select public.adega_customer_save($1::jsonb,$2)",[JSON.stringify({name:'Cliente teste'}),randomUUID()]);
    const changedRevision = await revision();
    assert.notEqual(changedRevision,'0');
    await asAccount(second);
    assert.equal(await revision(),'0');
    await asAccount(first);
    assert.equal(await revision(),changedRevision);

    await db.exec('reset role');
    const archive = await db.dumpDataDir();
    const restored = new PGlite({loadDataDir:archive});
    try{
      await restored.query("select set_config('request.jwt.claim.sub',$1,false)",[first]);
      await restored.exec('set role authenticated');
      const snapshot = (await restored.query('select public.adega_state() as state')).rows[0].state;
      assert.equal(snapshot.accountId,first);
      assert.deepEqual(snapshot.customers.map(customer=>customer.name),['Cliente teste']);
      assert.equal((await restored.query('select public.adega_state_revision() as marker')).rows[0].marker.revision,changedRevision);
    }finally{
      await restored.close();
    }
  }finally{
    await db.close();
  }
});
