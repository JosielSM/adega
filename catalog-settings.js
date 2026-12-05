(() => {
  const dialog = document.querySelector('#catalog-settings');
  const feedback = document.querySelector('#catalog-feedback');
  const link = document.querySelector('#catalog-link');
  const contact = document.querySelector('#catalog-whatsapp');
  const save = document.querySelector('#catalog-save-contact');
  const toggle = document.querySelector('#catalog-publish');
  const state = document.querySelector('#catalog-state');
  const linkActions = ['catalog-copy', 'catalog-open', 'catalog-share'].map(id=>document.getElementById(id));
  let settings = null;
  let pendingGeneration = null;
  const isPending = ()=>pendingGeneration===sessionGeneration;

  function syncControls(){
    const waiting = !settings || isPending();
    contact.disabled = save.disabled = toggle.disabled = waiting;
    for (const button of linkActions) button.disabled = waiting || !settings.enabled || !link.value;
  }

  function paint(){
    contact.value = settings?.whatsapp || '';
    link.value = settings?.slug ? location.origin+'/catalog.html?loja='+settings.slug : '';
    toggle.textContent = settings?.enabled ? 'Desativar catálogo' : 'Gerar link e publicar catálogo';
    state.textContent = !settings ? '' : settings.enabled
      ? 'Publicado. Qualquer pessoa com o link pode ver os produtos disponíveis e os preços.'
      : 'Catálogo desativado. Seus produtos estão privados.';
    syncControls();
  }

  async function requestSettings(payload, success){
    const generation = sessionGeneration;
    pendingGeneration = generation;
    syncControls();
    feedback.textContent = payload?'Salvando…':'Carregando…';
    try{
      const next = await api('catalog/settings',payload);
      if(generation!==sessionGeneration) return;
      settings = next;
      paint();
      feedback.textContent = success(settings);
    }catch(error){
      if(generation===sessionGeneration) feedback.textContent = error.message;
    }finally{
      if(pendingGeneration===generation){
        pendingGeneration = null;
        syncControls();
      }
    }
  }

  save.onclick = ()=>{
    if(!settings || isPending()) return;
    requestSettings({whatsapp:contact.value},()=> 'WhatsApp atualizado.');
  };
  document.querySelector('#open-catalog-settings').onclick = ()=>{
    dialog.showModal();
    if(isPending()) return;
    settings = null;
    paint();
    requestSettings(undefined,()=> '');
  };
  document.querySelector('#close-catalog-settings').onclick = ()=>dialog.close();
  toggle.onclick = ()=>{
    if(!settings || isPending()) return;
    requestSettings({enabled:!settings.enabled},current=>current.enabled?'Link pronto para compartilhar.':'Catálogo desativado. O link não mostra mais produtos.');
  };
  document.querySelector('#catalog-copy').onclick = async ()=>{
    try{await navigator.clipboard.writeText(link.value);feedback.textContent='Link copiado!';}
    catch{link.focus();link.select();feedback.textContent='Selecione e copie o link acima.';}
  };
  document.querySelector('#catalog-open').onclick = ()=>window.open(link.value,'_blank','noopener');
  document.querySelector('#catalog-share').onclick = async ()=>{
    try{if(navigator.share)await navigator.share({title:'Catálogo da distribuidora',url:link.value});else document.querySelector('#catalog-copy').click();}
    catch(error){if(error.name!=='AbortError')feedback.textContent='Não foi possível compartilhar. Copie o link.';}
  };
  new MutationObserver(()=>{
    if(!document.body.classList.contains('auth-mode')) return;
    settings = null;
    paint();
    dialog.close();
  }).observe(document.body,{attributes:true,attributeFilter:['class']});
  syncControls();
})();
