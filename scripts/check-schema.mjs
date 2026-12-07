import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

const requiredVersion = 19;

async function readOptional(path, parse) {
  try {
    return parse(await readFile(path,'utf8'));
  } catch (error) {
    if (error.code==='ENOENT') return {};
    throw error;
  }
}

async function preflight() {
  const useEnvironment = Boolean(process.env.SUPABASE_URL || process.env.SUPABASE_PUBLISHABLE_KEY);
  const config = useEnvironment ? process.env : {
    ...await readOptional('.dev.vars',parseEnv), ...await readOptional('.dev.vars.json',JSON.parse)
  };
  const supabaseUrl = config.SUPABASE_URL;
  const publicKey = config.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !publicKey) throw new Error('Configure SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY do ambiente que receberá a publicação.');
  const url = new URL('/rest/v1/rpc/adega_schema_version',supabaseUrl);
  if(url.protocol!=='https:') throw new Error('Informe a URL HTTPS do Supabase.');
  const response = await fetch(url,{headers:{apikey:publicKey},redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!response.ok) throw new Error(`Supabase respondeu HTTP ${response.status}. Confira o ambiente e aplique as migrações até ${requiredVersion}.`);
  const version = await response.json();
  if(!Number.isSafeInteger(version) || version<requiredVersion) throw new Error(`O banco precisa das migrações até ${requiredVersion} para esta publicação.`);
  console.log(`Schema Supabase ${version} validado.`);
}

try {
  await preflight();
} catch(error) {
  console.error('Publicação interrompida. '+error.message);
  process.exitCode = 1;
}
