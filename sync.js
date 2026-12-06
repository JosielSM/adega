(() => {
  let inFlight = false;
  let needsRender = false;
  let lastRevision = null;
  let lastFullRefresh = 0;
  let lastSession = null;
  const fullRefreshInterval = 120000;
  const status = document.querySelector('#sync-status');
  function connectionState(state) {
    window.dispatchEvent(new CustomEvent('adega-connection',{detail:state}));
  }
  // Never replace a form or filters while the user is interacting with them.
  const editing = () => document.querySelector('dialog[open],details[open]') ||
    document.activeElement?.matches('input,select,textarea');
  async function sync() {
    if (navigator.onLine === false) {status.textContent='Offline — dados podem estar desatualizados.';connectionState('offline');return;}
    if (!authenticated || busy || inFlight || document.hidden) return;
    const revision = dataRevision;
    const generation = sessionGeneration;
    const stillCurrent = ()=>authenticated && !busy && revision===dataRevision && generation===sessionGeneration;
    if(lastSession!==generation){
      lastSession = generation;
      lastRevision = null;
      needsRender = false;
    }
    inFlight = true;
    try {
      const marker = await api('state/revision');
      if(!stillCurrent()) return;
      if(typeof marker?.revision!=='string') throw new Error('Versão de sincronização inválida.');
      if(marker.revision!==lastRevision || Date.now()-lastFullRefresh>=fullRefreshInterval){
        const next = await api('state');
        if(!stillCurrent()) return;
        lastRevision = marker.revision;
        lastFullRefresh = Date.now();
        if(JSON.stringify(next)!==JSON.stringify(db)){
          db = next;
          needsRender = true;
        }
      }
      const form = document.querySelector('#transaction-form,#pos-checkout');
      if (needsRender && form?.adegaRefresh && !document.querySelector('dialog[open]')) {
        needsRender = !form.adegaRefresh();
      } else if (needsRender && !editing()) {
          const filters = [...document.querySelectorAll('.toolbar input,.toolbar select')].map(input => ({id:input.id,value:input.value}));
          render();
          for (const filter of filters) {
            const input = document.getElementById(filter.id);
            if (input) {input.value = filter.value; input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input')); input.dispatchEvent(new Event('change'));}
          }
          needsRender = false;
      }
      status.textContent = (needsRender?'Novos dados recebidos — conclua a interação para atualizar a tela. Última consulta: ':'Atualizado às ') + new Date().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
      connectionState('online');
    } catch {
      if (authenticated) {status.textContent = 'Sem sincronização. Tentando reconectar…';connectionState(navigator.onLine===false?'offline':'unreachable');}
    } finally {inFlight = false;}
  }
  setInterval(sync, 15000);
  window.addEventListener('focus', sync);
  window.addEventListener('online', sync);
  window.addEventListener('offline',sync);
  window.addEventListener('hashchange', sync);
  document.addEventListener('visibilitychange', () => {if (!document.hidden) sync();});
})();
