import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
const env = { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'public-key', ASSETS: { fetch: async () => new Response('Adega') } };
const post = (path, data, extra = {}) => new Request(`https://adega.example/api/${path}`, { method: 'POST', headers: { origin: 'https://adega.example', 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) });
test('API requires authentication; static assets remain available', async () => {
  assert.equal((await worker.fetch(new Request('https://adega.example/api/state'), env)).status, 401);
  assert.equal(await (await worker.fetch(new Request('https://adega.example/'), env)).text(), 'Adega');
});
test('cross-origin mutations are rejected', async () => {
  assert.equal((await worker.fetch(post('login', {}, { origin: 'https://other.example' }), env)).status, 403);
});
test('unconfigured backend returns actionable error', async () => {
  assert.equal((await worker.fetch(new Request('https://adega.example/api/state'), {})).status, 503);
});
test('login stores token in HttpOnly cookie, without exposing it in JSON', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://project.supabase.co/auth/v1/token?grant_type=password');
    assert.equal(options.headers.apikey, 'public-key');
    return Response.json({ access_token: 'secret-jwt', expires_in: 3600 });
  });
  const response = await worker.fetch(post('login', { email: 'owner@example.com', password: 'password' }), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.match(response.headers.get('set-cookie'), /Secure/);
  assert.deepEqual(await response.json(), { ok: true });
});
test('commands forward user token and idempotency identifier', async t => {
  const requestId = '12345678-1234-1234-1234-123456789012';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /rpc\/adega_command$/);
    assert.equal(options.headers.Authorization, 'Bearer user-token');
    assert.equal(JSON.parse(options.body).p_request_id, requestId);
    return Response.json({ products: [], movements: [] });
  });
  const response = await worker.fetch(post('command', { action: 'movement', payload: { quantity: 1 }, requestId }, { cookie: 'adega_session=user-token' }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
test('stock errors reach the client', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'P0001', message: 'Estoque insuficiente.' }, { status: 400 }));
  const response = await worker.fetch(post('command', { action: 'movement', payload: {}, requestId: '12345678-1234-1234-1234-123456789012' }, { cookie: 'adega_session=user-token' }), env);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Estoque insuficiente.');
});
test('oversized and malformed JSON are rejected', async () => {
  assert.equal((await worker.fetch(post('login', { email: 'a'.repeat(40000) }), env)).status, 413);
  const request = new Request('https://adega.example/api/login', { method: 'POST', headers: { origin: 'https://adega.example', 'content-type': 'application/json' }, body: '{' });
  assert.equal((await worker.fetch(request, env)).status, 400);
});
test('logout expires cookie', async () => {
  assert.match((await worker.fetch(post('logout', {}), env)).headers.get('set-cookie'), /Max-Age=0/);
});

test('profile reads and updates only authenticated profile with no owner override', async t => {
  const calls=[];
  const logo='data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEALmk0mk0iIiIiIgBoSygABc6zbAAA';
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    calls.push({url,options});
    assert.equal(options.headers.Authorization,'Bearer account-a');
    if(url.endsWith('/auth/v1/user'))return Response.json({email:'a@example.com',access_token:'never-expose'});
    assert.match(url,/rpc\/adega_profile_(get|save)$/);
    if(url.endsWith('save')){
      assert.deepEqual(JSON.parse(options.body),{p_name:'Minha loja',p_logo:logo});
      return Response.json({companyName:'Minha loja',logo});
    }
    return Response.json({companyName:'Minha loja',logo:''});
  });
  const headers={cookie:'adega_session=account-a'};
  const read=await worker.fetch(new Request('https://adega.example/api/profile',{headers}),env);
  assert.deepEqual(await read.json(),{email:'a@example.com',companyName:'Minha loja',logo:''});
  const update=await worker.fetch(post('profile',{companyName:' Minha loja ',logo,owner_id:'account-b',role:'admin'},headers),env);
  assert.equal(update.status,200);assert.equal(calls.length,4);
  assert.match(calls[2].url,/\/auth\/v1\/user$/);
  assert.match(calls[3].url,/adega_profile_save$/);
  assert.equal(update.headers.get('cache-control'),'no-store');
  assert.equal((await update.json()).logo,logo);
});
test('an auth service failure does not persist a partial profile update', async t=>{
  t.mock.method(globalThis,'fetch',async(url)=>{
    assert.match(url,/\/auth\/v1\/user$/);
    return Response.json({code:'unavailable'},{status:503});
  });
  const response=await worker.fetch(post('profile',{companyName:'Loja',logo:''},{cookie:'adega_session=account-a'}),env);
  assert.equal(response.status,502);
});

test('profile rejects unauthenticated, oversized and executable logo data', async()=>{
  assert.equal((await worker.fetch(new Request('https://adega.example/api/profile'),env)).status,401);
  for(const data of [{companyName:'Loja',logo:'data:image/svg+xml;base64,evil'}, {companyName:'x'.repeat(81),logo:''}, {companyName:'Loja',logo:'x'.repeat(66000)}]){
    assert.equal((await worker.fetch(post('profile',data,{cookie:'adega_session=account-a'}),env)).status,400);
  }
});

test('public catalog ignores browser session and exposes only explicit catalog RPC',async t=>{
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://project.supabase.co/rest/v1/rpc/adega_public_catalog');
    assert.equal(options.headers.Authorization,undefined);
    return Response.json({name:'Loja A',logo:'',products:[{name:'Bebida',brand:'Marca',category:'Vinhos',price:20}]});
  });
  const response=await worker.fetch(new Request('https://adega.example/api/catalog?v=2&loja=12345678-1234-1234-1234-123456789012',{headers:{cookie:'adega_session=private-token'}}),env);
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal((await response.json()).products.length,1);
});

test('catalog settings need authentication and invalid links reveal nothing',async()=>{
  assert.equal((await worker.fetch(new Request('https://adega.example/api/catalog/settings'),env)).status,401);
  assert.equal((await worker.fetch(new Request('https://adega.example/api/catalog?loja=invalid'),env)).status,404);
});

test('WhatsApp contact is normalized and saved only for authenticated account',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/rpc\/adega_catalog_contact$/);assert.equal(options.headers.Authorization,'Bearer account-a');
  assert.deepEqual(JSON.parse(options.body),{p_whatsapp:'5511999999999'});return Response.json({whatsapp:'5511999999999',enabled:false});
 });
 assert.equal((await worker.fetch(post('catalog/settings',{whatsapp:'(11) 99999-9999',owner_id:'other'},{cookie:'adega_session=account-a'}),env)).status,200);
 assert.equal((await worker.fetch(post('catalog/settings',{whatsapp:'123'},{cookie:'adega_session=account-a'}),env)).status,400);
});

test('cancel sale forwards current account token and idempotency to dedicated RPC',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/rpc\/adega_cancel_sale$/);assert.equal(options.headers.Authorization,'Bearer account-a');
  assert.deepEqual(JSON.parse(options.body),{p_id:'sale-id',p_request_id:'12345678-1234-1234-1234-123456789012'});
  return Response.json({products:[],movements:[]});
 });
 const response=await worker.fetch(post('command',{action:'cancel_sale',payload:{id:'sale-id',owner_id:'other'},requestId:'12345678-1234-1234-1234-123456789012'},{cookie:'adega_session=account-a'}),env);
 assert.equal(response.status,200);
});

test('movement deletion uses the current account token and ignores injected ownership',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/rpc\/adega_delete_movement$/);assert.equal(options.headers.Authorization,'Bearer account-a');
  assert.deepEqual(JSON.parse(options.body),{p_id:'movement-id',p_request_id:'12345678-1234-1234-1234-123456789012'});
  return Response.json({products:[],movements:[]});
 });
 const response=await worker.fetch(post('command',{action:'delete_movement',payload:{id:'movement-id',owner_id:'other'},requestId:'12345678-1234-1234-1234-123456789012'},{cookie:'adega_session=account-a'}),env);
 assert.equal(response.status,200);
});

test('public checkout rejects excess boxes on the server and uses database prices',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/rpc\/adega_public_catalog$/);assert.equal(options.headers.Authorization,undefined);
  return Response.json({whatsapp:'5511999999999',products:[{id:'a',name:'Cerveja',price:5,packSize:12,packPrice:45,packName:'Caixa',availableUnits:48}]});
 });
 const slug='12345678-1234-1234-1234-123456789012';
 assert.equal((await worker.fetch(post('catalog/checkout',{slug,items:[{id:'a:pack',quantity:5}]}),env)).status,409);
 const result=await worker.fetch(post('catalog/checkout',{slug,items:[{id:'a:pack',quantity:4,price:1,units:1}]}),env);
 assert.equal(result.status,200);
 const item=(await result.json()).items[0];
 assert.equal(item.price,45);
 assert.equal(item.units,12);
});
test('a public checkout stops if the store no longer has a WhatsApp number',async t=>{
 t.mock.method(globalThis,'fetch',async()=>Response.json({whatsapp:'',products:[{id:'a',name:'Cerveja',price:5,availableUnits:48}]}));
 const response=await worker.fetch(post('catalog/checkout',{slug:'12345678-1234-1234-1234-123456789012',items:[{id:'a:unit',quantity:1}]}),env);
 assert.equal(response.status,409);
 assert.match((await response.json()).error,/sem WhatsApp/);
});

test('state revision uses the authenticated RPC without requesting the full state',async t=>{
 const root='https://adega.example/api/state/revision';
 assert.equal((await worker.fetch(new Request(root),env)).status,401);
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/\/adega_state_revision$/);
  assert.equal(options.headers.Authorization,'Bearer owner-token');
  assert.deepEqual(JSON.parse(options.body),{});
  return Response.json({revision:'7'});
 });
 const response=await worker.fetch(new Request(root,{headers:{cookie:'adega_session=owner-token'}}),env);
 assert.equal(response.status,200);
 assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual(await response.json(),{revision:'7'});
});

test('old catalog tabs must reload before continuing with stock operations',async()=>{assert.equal((await worker.fetch(new Request('https://adega.example/api/catalog?loja=12345678-1234-1234-1234-123456789012'),env)).status,426);});

test('public product photo only calls the published catalog RPC and serves raster bytes',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.match(url,/rpc\/adega_catalog_image$/);assert.equal(options.headers.Authorization,undefined);
  const data=JSON.parse(options.body);assert.equal(data.p_mode,'pack');
  return Response.json('data:image/jpeg;base64,/9j/AA==');
 });
 const response=await worker.fetch(new Request('https://adega.example/api/catalog/image?loja=12345678-1234-1234-1234-123456789012&id=12345678-1234-1234-1234-123456789013&mode=pack',{headers:{cookie:'adega_session=private'}}),env);
 assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/jpeg');assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(new Uint8Array(await response.arrayBuffer())[0],255);
});
test('private product photos require the current account, and missing public photos stay unavailable',async t=>{
 assert.equal((await worker.fetch(new Request('https://adega.example/api/product/image?id=12345678-1234-1234-1234-123456789013&mode=unit'),env)).status,401);
 t.mock.method(globalThis,'fetch',async()=>Response.json(null));
 assert.equal((await worker.fetch(new Request('https://adega.example/api/catalog/image?loja=12345678-1234-1234-1234-123456789012&id=12345678-1234-1234-1234-123456789013&mode=unit'),env)).status,404);
});
test('product commands allow two optimized photos but reject executable or oversized data',async t=>{
 const image='data:image/jpeg;base64,/9j/'+'A'.repeat(60000);
 t.mock.method(globalThis,'fetch',async(url,options)=>{assert.match(url,/rpc\/adega_command$/);assert.equal(JSON.parse(options.body).p_payload.unit_image,image);return Response.json({products:[],movements:[]});});
 const command={action:'create_product',requestId:'12345678-1234-1234-1234-123456789012',payload:{unit_image:image,pack_image:image}};
 assert.equal((await worker.fetch(post('command',command,{cookie:'adega_session=a'}),env)).status,200);
 for(const bad of ['data:image/svg+xml;base64,AAAA','x'.repeat(65537)])assert.equal((await worker.fetch(post('command',{...command,payload:{unit_image:bad}},{cookie:'adega_session=a'}),env)).status,400);
});

test('checkout forwards the entire sale using the current account token and request ID', async t => {
  const requestId = '12345678-1234-1234-1234-123456789012';
  const payload = {
    party: 'Cliente teste',
    payment: 'Pix',
    items: [{id:'item-a',mode:'unit',quantity:2,price:8}, {id:'item-b',mode:'pack',quantity:1,price:42}]
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /rpc\/adega_checkout$/);
    assert.equal(options.headers.Authorization, 'Bearer user-token');
    assert.deepEqual(JSON.parse(options.body), {p_payload:payload,p_request_id:requestId});
    return Response.json({products:[],movements:[{saleId:requestId}]});
  });
  const response = await worker.fetch(post('command', {action:'checkout',payload,requestId}, {cookie:'adega_session=user-token'}), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).movements[0].saleId, requestId);
});

test('saving an editable note forwards its version and removal history to the counter RPC', async t => {
  const requestId='12345678-1234-1234-1234-123456789012';
  const payload={id:'12345678-1234-1234-1234-123456789013',version:'12345678-1234-1234-1234-123456789014',party:'Ana',
    items:[],removedItems:[{id:'12345678-1234-1234-1234-123456789015',mode:'unit',quantity:1,price:8,name:'Água'}]};
  const command={action:'save_open_note',payload,requestId};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.match(url,/rpc\/adega_counter_command$/);
    assert.equal(options.headers.Authorization,'Bearer user-token');
    assert.deepEqual(JSON.parse(options.body),{p_action:command.action,p_payload:payload,p_request_id:requestId});
    return Response.json({suspended:[{id:payload.id,version:requestId}]});
  });
  assert.equal((await worker.fetch(post('command',command),env)).status,401);
  const response=await worker.fetch(post('command',command,{cookie:'adega_session=user-token'}),env);
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).suspended,[{id:payload.id,version:requestId}]);
});

test('customer edit and deletion forward the ID using the authenticated account',async t=>{
  const requestId='12345678-1234-1234-1234-123456789012';
  const id='12345678-1234-1234-1234-123456789013';
  const payload={id,name:'Ana',phone:''};
  const expected=[
    ['adega_customer_save',{p_payload:payload,p_request_id:requestId}],
    ['adega_delete_customer',{p_id:id,p_request_id:requestId}],
  ];
  const rpc=t.mock.method(globalThis,'fetch',async(url,options)=>{
    const [method,body]=expected.shift();
    assert.equal(url,'https://project.supabase.co/rest/v1/rpc/'+method);
    assert.equal(options.headers.Authorization,'Bearer user-token');
    assert.deepEqual(JSON.parse(options.body),body);
    return Response.json({customers:[]});
  });
  const session={cookie:'adega_session=user-token'};
  assert.equal((await worker.fetch(post('command',{action:'customer_save',payload,requestId},session),env)).status,200);
  assert.equal((await worker.fetch(post('command',{action:'delete_customer',payload:{id},requestId},session),env)).status,200);
  assert.equal((await worker.fetch(post('command',{action:'delete_customer',payload:{id:'inválido'},requestId},session),env)).status,400);
  assert.equal((await worker.fetch(post('command',{action:'delete_customer',payload:{id},requestId}),env)).status,401);
  assert.equal(rpc.mock.callCount(),2);
});

test('cash reports validate the calendar range and use the current account token',async t=>{
  const url='https://adega.example/api/cash/report';
  const query='?start=2026-12-01&end=2027-01-01';
  assert.equal((await worker.fetch(new Request(url+query),env)).status,401);
  const headers={cookie:'adega_session=user-token'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    calls++;
    assert.match(path,/rpc\/adega_cash_report$/);
    assert.equal(options.headers.Authorization,'Bearer user-token');
    assert.deepEqual(JSON.parse(options.body),{p_start:'2026-12-01',p_end:'2027-01-01'});
    return Response.json({sales:{count:0,total:0,grossProfit:0},receipts:[],entries:[],shifts:[]});
  });
  for(const invalid of ['?start=2026-02-31&end=2026-03-04','?start=2026-12-01&end=2027-01-02','?start=2026-12-01&end=2026-12-01']){
    assert.equal((await worker.fetch(new Request(url+invalid,{headers}),env)).status,400);
  }
  assert.equal((await worker.fetch(new Request(url+query,{headers}),env)).status,200);
  assert.equal(calls,1);
});
