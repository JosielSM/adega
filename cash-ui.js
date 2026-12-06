'use strict';

function cashEntriesModal(shift){
  const rows = (db.cashEntries || []).filter(entry=>entry.shift_id===shift.id);
  const refunds = db.cashRefunds || [];
  const labels = {deposit:'Suprimento',withdrawal:'Saída em dinheiro',refund:'Devolução'};
  const history = rows.length ? `<div class="table-wrap cash-entry-history"><table>
    <thead><tr><th scope="col">Data e hora</th><th scope="col">Movimento</th><th scope="col">Motivo</th><th scope="col">Valor</th></tr></thead>
    <tbody>${rows.map(entry=>`<tr><td>${date(entry.created_at)}</td><td>${esc(labels[entry.kind] || entry.kind)}</td>
      <td>${esc(entry.reason || '—')}</td><td>${money(entry.amount)}</td></tr>`).join('')}</tbody>
  </table></div>` : '<p>Sem entradas ou saídas manuais neste turno.</p>';
  const body = `
    <p>Saldo esperado <strong>${money(db.cashExpected)}</strong></p>
    <label>Tipo de movimento<select name="entryKind">
      <option value="deposit">Suprimento</option><option value="withdrawal">Saída em dinheiro</option>
      ${refunds.length?'<option value="refund">Devolução de venda cancelada</option>':''}
    </select></label>
    <div id="cash-refund-fields" hidden>
      <label>Venda cancelada<select name="refund"><option value="">Selecione a venda</option>
        ${refunds.map(refund=>`<option value="${esc(refund.id)}">${esc(refund.party || 'Balcão')} · ${date(refund.date)} · ${money(refund.amount)}</option>`).join('')}</select></label>
      <p class="note">Registre a devolução depois de entregar o dinheiro ao cliente.</p>
    </div>
    ${field('Valor (R$)','amount','','number','required min="0.01" step="0.01" inputmode="decimal"')}
    <div id="cash-reason-fields">${field('Motivo','reason','','text','required maxlength="150"')}</div>
    <h3>Movimentos deste turno</h3>${history}`;
  const error = document.querySelector('#form-error');
  counterModal('Movimentos do caixa',body,'Registrar movimento',async(form,modal)=>{
    const kind = form.elements.entryKind.value;
    const amount = form.elements.amount.valueAsNumber;
    if(!Number.isFinite(amount) || amount<=0) return;
    const refund = kind==='refund';
    const reason = form.elements.reason.value.trim();
    if(!refund && !reason){error.textContent='Informe o motivo do movimento.';return;}
    const payload = refund
      ? {id:form.elements.refund.value,amount,shiftId:shift.id}
      : {kind,amount,reason,shiftId:shift.id};
    if(await saveCommand(refund?'cash_refund':'cash_adjustment',payload,form)){
      modal.close();
      render();
      toast(refund?'Devolução registrada.':'Movimento de caixa registrado.');
    } else error.textContent=form.adegaError;
  });
  const form = document.querySelector('#modal-form');
  function updateInputs(){
    const refund = form.elements.entryKind.value==='refund';
    document.querySelector('#cash-refund-fields').hidden = !refund;
    document.querySelector('#cash-reason-fields').hidden = refund;
    form.elements.refund.disabled = !refund;
    form.elements.refund.required = refund;
    form.elements.reason.disabled = refund;
    form.elements.reason.required = !refund;
    const selected = refunds.find(row=>row.id===form.elements.refund.value);
    form.elements.amount.max = refund && selected ? selected.amount : '';
  }
  form.elements.entryKind.onchange = updateInputs;
  form.elements.refund.onchange = updateInputs;
  updateInputs();
}
