'use strict';

const cashTimeZone='America/Sao_Paulo';
const cashPaymentMethods=['Dinheiro','Pix','Cartão de débito','Cartão de crédito'];
const cashEntryLabels={deposit:'Suprimentos',withdrawal:'Saídas em dinheiro',refund:'Devoluções em dinheiro'};
const cashWithdrawalPurposes={expense:'Despesa da loja',transfer:'Retirada para guardar',other:'Outra saída'};
const cashDayFormatter = new Intl.DateTimeFormat('en-CA',{timeZone:cashTimeZone,year:'numeric',month:'2-digit',day:'2-digit'});
const cashDateFormatter = new Intl.DateTimeFormat('pt-BR',{timeZone:cashTimeZone,dateStyle:'short',timeStyle:'short'});
let cashReportSelection;

function cashDay(timestamp=new Date()){
  const parts=Object.fromEntries(cashDayFormatter.formatToParts(new Date(timestamp)).map(part=>[part.type,part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function cashShiftSales(shift){
  const start=Date.parse(shift.opened_at);
  const end=shift.closed_at?Date.parse(shift.closed_at):Infinity;
  const sales=db.movements.filter(line=>{
    const time=Date.parse(line.date);
    return line.type==='sale' && !line.cancelledAt && time>=start && time<=end;
  });
  const total=sales.reduce((sum,line)=>sum+Math.round(movementTotal(line)*100),0)/100;
  const cost=sales.reduce((sum,line)=>sum+line.quantity*(line.cost ?? 0),0);
  return {total,grossProfit:Math.round((total-cost)*100)/100};
}
function cashDifference(counted,expected){
  return (Math.round(counted*100)-Math.round(expected*100))/100;
}
function cashFacts(rows){
  return `<dl class="cash-facts">${rows.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${money(value)}</dd></div>`).join('')}</dl>`;
}
function cashShiftWithdrawals(shift){
  return (db.cashEntries || []).filter(entry=>entry.shift_id===shift.id && entry.kind==='withdrawal');
}
function cashWithdrawalPurpose(entry){
  return cashWithdrawalPurposes[entry.purpose] || 'Sem categoria';
}
const cashWithdrawalColumns=['Data e hora','Categoria','Motivo','Valor'];
function cashWithdrawalTable(rows){
  if(!rows.length) return '<p>Nenhuma saída em dinheiro registrada.</p>';
  return `<div class="table-wrap cash-withdrawals"><table>
    <thead><tr>${cashWithdrawalColumns.map(label=>`<th scope="col">${label}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(entry=>`<tr><td>${cashDateFormatter.format(new Date(entry.created_at))}</td>
      <td>${esc(cashWithdrawalPurpose(entry))}</td><td>${esc(entry.reason)}</td><td>${money(entry.amount)}</td></tr>`).join('')}</tbody>
  </table></div>`;
}
function cashShiftFacts(shift,expected){
  const {total,grossProfit}=cashShiftSales(shift);
  const withdrawals=cashShiftWithdrawals(shift).reduce((sum,entry)=>sum+Math.round(entry.amount*100),0)/100;
  return cashFacts([
    ['Fundo de troco',shift.opening],['Vendas do turno',total],['Lucro bruto do turno',grossProfit],
    ['Saídas em dinheiro',withdrawals],['Dinheiro esperado',expected]
  ]);
}
function cashShiftModal(){
  const shift=(db.cashShifts || []).find(row=>!row.closed_at);
  const previous=(db.cashShifts || []).find(row=>row.closed_at);
  const expected=db.cashExpected ?? shift?.opening ?? 0;
  const details=shift
    ? cashShiftFacts(shift,expected)+'<p>Conte todo o dinheiro da gaveta, incluindo o fundo de troco.</p>'
    : '<p>Informe quanto dinheiro está na gaveta para começar o turno e dar troco.</p>';
  const lastClose=!shift && previous
    ? `<p>Último caixa fechado em ${cashDateFormatter.format(new Date(previous.closed_at))}. Dinheiro contado: <strong>${money(previous.counted)}</strong>.</p>`:'';
  const closingActions=shift
    ? '<p id="cash-count-difference" role="status"></p><button type="button" class="secondary" id="cash-entry-open">Registrar suprimento ou devolução</button>'
    : '';
  counterModal(shift?'Fechar caixa':'Abrir caixa',
    details+field(shift?'Dinheiro contado (R$)':'Fundo de troco (R$)','amount','','number','required min="0" step="0.01" inputmode="decimal"')+closingActions+lastClose,
    shift?'Confirmar fechamento':'Confirmar abertura',async(form,modal)=>{
      const amount=form.elements.amount.valueAsNumber;
      if(!Number.isFinite(amount)) return;
      if(await saveCommand(shift?'cash_close':'cash_open',{amount,...(shift?{id:shift.id}:{})},form)){
        modal.close();
        render();
        const closed=shift && db.cashShifts.find(row=>row.id===shift.id && row.closed_at);
        if(closed) showCashClosing(closed);
        toast(shift?'Fechamento registrado.':'Caixa aberto.');
      } else document.querySelector('#form-error').textContent=form.adegaError;
    });
  if(!shift) return;
  const counted=document.querySelector('#modal-form').elements.amount;
  const difference=document.querySelector('#cash-count-difference');
  counted.oninput=()=>{
    difference.textContent=Number.isFinite(counted.valueAsNumber)?'Diferença entre contado e esperado: '+money(cashDifference(counted.valueAsNumber,expected)):'';
  };
  document.querySelector('#cash-entry-open').onclick=()=>{
    document.querySelector('#modal').close();
    cashEntriesModal(shift);
  };
}
function showCashClosing(shift){
  const body=`<p>Fechado em ${cashDateFormatter.format(new Date(shift.closed_at))}.</p>`+cashShiftFacts(shift,shift.expected)+
    cashFacts([['Dinheiro contado',shift.counted],['Diferença',cashDifference(shift.counted,shift.expected)]])+
    '<h3>Detalhamento das saídas em dinheiro</h3>'+cashWithdrawalTable(cashShiftWithdrawals(shift));
  counterModal('Caixa fechado',body,'Ver relatório do dia',(_form,modal)=>{
    modal.close();
    cashReportSelection={period:'day',day:cashDay(shift.closed_at),month:cashDay(shift.closed_at).slice(0,7)};
    if(location.hash==='#relatorios') render();
    else location.hash='relatorios';
  });
}

function cashWithdrawalModal(){
  if(busy) return;
  const shift=(db.cashShifts || []).find(row=>!row.closed_at);
  if(!shift){
    cashShiftModal();
    toast('Abra o caixa para registrar uma sangria.');
    return;
  }
  const body=`
    <div class="cash-withdrawal-form">
      <p>Registre o dinheiro retirado da gaveta e o motivo da saída.</p>
      <dl class="cash-facts">
        <div><dt>Dinheiro esperado agora</dt><dd id="withdrawal-current"></dd></div>
        <div><dt>Após a sangria</dt><dd id="withdrawal-after" role="status">—</dd></div>
      </dl>
      <div class="form-grid">
        ${field('Valor da retirada (R$)','amount','','number','required min="0.01" step="0.01" inputmode="decimal"')}
        <label>Categoria<select name="purpose">
          ${Object.entries(cashWithdrawalPurposes).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}
        </select></label>
      </div>
      ${field('Motivo da retirada','reason','','text','required maxlength="150" placeholder="Ex.: compra de produtos de limpeza"')}
      <h3>Saídas registradas neste turno</h3>
      ${cashWithdrawalTable(cashShiftWithdrawals(shift))}
    </div>`;
  counterModal('Sangria de caixa',body,'Registrar sangria',async(form,modal)=>{
    if(busy) return;
    const amount=form.elements.amount.valueAsNumber;
    const reason=form.elements.reason.value.trim();
    if(!Number.isFinite(amount) || amount<=0) return;
    const error=document.querySelector('#form-error');
    if(!reason){
      error.textContent='Informe o motivo da retirada.';
      form.elements.reason.focus();
      return;
    }
    error.textContent='';
    const payload={kind:'withdrawal',purpose:form.elements.purpose.value,amount,reason,shiftId:shift.id};
    if(await saveCommand('cash_adjustment',payload,form)){
      modal.close();
      render();
      toast('Sangria registrada. Saldo do caixa atualizado.');
    }else error.textContent=form.adegaError;
  });
  const amount=document.querySelector('#modal-form').elements.amount;
  const current=document.querySelector('#withdrawal-current');
  const after=document.querySelector('#withdrawal-after');
  const refreshBalance=()=>{
    const available=db.cashExpected ?? shift.opening;
    const remaining=cashDifference(available,amount.valueAsNumber);
    current.textContent=money(available);
    after.textContent=!Number.isFinite(remaining)?'—':remaining<0?'Valor acima do saldo':money(remaining);
  };
  amount.oninput=refreshBalance;
  refreshBalance();
  amount.focus();
}

function cashReportPanel(){
  const today=cashDay();
  const {period,day,month}=cashReportSelection ?? {period:'day',day:today,month:today.slice(0,7)};
  return `<section class="card cash-report" id="cash-report" aria-labelledby="cash-report-title">
    <div class="card-head"><h2 id="cash-report-title">Relatório do caixa</h2></div>
    <form class="cash-report-filters" id="cash-report-filters">
      <label>Período<select name="period"><option value="day"${period==='day'?' selected':''}>Dia</option><option value="month"${period==='month'?' selected':''}>Mês</option></select></label>
      <label id="cash-report-day"${period==='day'?'':' hidden'}>Data<input type="date" name="day" value="${esc(day)}"></label>
      <label id="cash-report-month"${period==='month'?'':' hidden'}>Mês de referência<input type="month" name="month" value="${esc(month)}"></label>
      <button type="submit">Gerar relatório</button>
      <button type="button" id="cash-report-csv" class="secondary" disabled>Baixar CSV</button>
    </form>
    <p id="cash-report-status" role="status"></p>
    <div id="cash-report-output"></div>
  </section>`;
}
function cashReportRange(period,value){
  if(!(period==='month'?/^\d{4}-\d{2}$/:/^\d{4}-\d{2}-\d{2}$/).test(value) || value.startsWith('0000')) return null;
  const start=period==='month'?value+'-01':value;
  const end=new Date(start+'T00:00:00Z');
  if(!Number.isFinite(end.getTime()) || end.toISOString().slice(0,10)!==start) return null;
  if(period==='month') end.setUTCMonth(end.getUTCMonth()+1);
  else end.setUTCDate(end.getUTCDate()+1);
  const label=new Intl.DateTimeFormat('pt-BR',period==='month'
    ? {timeZone:'UTC',month:'long',year:'numeric'}:{timeZone:'UTC',dateStyle:'long'}).format(new Date(start+'T00:00:00Z'));
  return {start,end:end.toISOString().slice(0,10),label};
}
function cashReportAmounts(report){
  const receiptAmount=method=>report.receipts.find(receipt=>receipt.method===method)?.amount ?? 0;
  const entryAmount=kind=>report.entries.find(entry=>entry.kind===kind)?.amount ?? 0;
  return {
    sales:[['Total vendido',report.sales.total],['Lucro bruto',report.sales.grossProfit]],
    receipts:cashPaymentMethods.map(method=>[method,receiptAmount(method)]),
    entries:Object.entries(cashEntryLabels).map(([kind,label])=>[label,entryAmount(kind)])
  };
}
function renderCashReport(report,range){
  const totals=cashReportAmounts(report);
  const shifts=report.shifts.map(shift=>`<tr>
    <td>${cashDateFormatter.format(new Date(shift.opened_at))}</td>
    <td>${shift.closed_at?cashDateFormatter.format(new Date(shift.closed_at)):'Em andamento'}</td>
    <td>${money(shift.opening)}</td><td>${money(shift.expected)}</td>
    <td>${shift.closed_at?money(shift.counted):'—'}</td>
    <td>${shift.closed_at?money(cashDifference(shift.counted,shift.expected)):'—'}</td>
  </tr>`).join('');
  return `<h3>${esc(range.label)}</h3>
    <p>${report.sales.count} ${report.sales.count===1?'venda registrada':'vendas registradas'}</p>
    ${cashFacts(totals.sales)}
    <div class="cash-report-details">
      <div><h3>Recebimentos por forma de pagamento</h3>${cashFacts(totals.receipts)}</div>
      <div><h3>Entradas e saídas da gaveta</h3>${cashFacts(totals.entries)}</div>
    </div>
    <h3>Detalhamento das saídas em dinheiro</h3>
    ${cashWithdrawalTable(report.withdrawals || [])}
    <h3>Turnos do caixa</h3>
    ${shifts?`<div class="table-wrap"><table><thead><tr>
      <th scope="col">Abertura</th><th scope="col">Fechamento</th><th scope="col">Fundo de troco</th>
      <th scope="col">Dinheiro esperado</th><th scope="col">Dinheiro contado</th><th scope="col">Diferença</th>
      </tr></thead><tbody>${shifts}</tbody></table></div>`:'<p>Nenhum turno neste período.</p>'}
    <p class="notice">O lucro bruto desconta o custo dos produtos. Em vendas pagas em dinheiro, o saldo da gaveta recebe o valor da venda após o troco.</p>`;
}
function cashReportCsv(report,range){
  const totals=cashReportAmounts(report);
  const decimal=value=>value===null?'':Number(value).toFixed(2).replace('.',',');
  const amounts=rows=>rows.map(([label,value])=>[csvCell(label),decimal(value)]);
  const rows=[
    [csvCell('Relatório do caixa'),csvCell(range.label)],
    [csvCell('Vendas registradas'),report.sales.count],
    ...amounts(totals.sales),[],[csvCell('Recebimentos')],...amounts(totals.receipts),
    [],[csvCell('Movimentos da gaveta')],...amounts(totals.entries),[],
    ['Abertura','Fechamento','Fundo de troco','Dinheiro esperado','Dinheiro contado','Diferença'].map(csvCell),
    ...report.shifts.map(shift=>[
      csvCell(cashDateFormatter.format(new Date(shift.opened_at))),
      csvCell(shift.closed_at?cashDateFormatter.format(new Date(shift.closed_at)):'Em andamento'),
      decimal(shift.opening),decimal(shift.expected),decimal(shift.counted),
      shift.closed_at?decimal(cashDifference(shift.counted,shift.expected)):''
    ]),
    [],[csvCell('Detalhamento das saídas em dinheiro')],cashWithdrawalColumns.map(csvCell),
    ...(report.withdrawals || []).map(entry=>[
      csvCell(cashDateFormatter.format(new Date(entry.created_at))),
      csvCell(cashWithdrawalPurpose(entry)),csvCell(entry.reason),decimal(entry.amount)
    ])
  ];
  return '\uFEFF'+rows.map(row=>row.join(';')).join('\r\n');
}
function connectCashReport(){
  const form=document.querySelector('#cash-report-filters');
  const status=document.querySelector('#cash-report-status');
  const output=document.querySelector('#cash-report-output');
  const csv=document.querySelector('#cash-report-csv');
  let generation=0;
  function selectPeriod(){
    const {period,day,month}=form.elements;
    document.querySelector('#cash-report-day').hidden=period.value!=='day';
    document.querySelector('#cash-report-month').hidden=period.value!=='month';
    cashReportSelection={period:period.value,day:day.value,month:month.value};
    return cashReportRange(period.value,period.value==='day'?day.value:month.value);
  }
  async function generate(){
    const request=++generation;
    const range=selectPeriod();
    csv.disabled=true;
    output.innerHTML='';
    status.textContent=range?'Carregando relatório…':'Selecione uma data válida.';
    if(!range) return;
    try{
      const report=await api('cash/report?'+new URLSearchParams({start:range.start,end:range.end}));
      if(request!==generation || !form.isConnected) return;
      status.textContent='';
      output.innerHTML=renderCashReport(report,range);
      csv.disabled=false;
      csv.onclick=()=>download(`Adega-caixa-${range.start}.csv`,cashReportCsv(report,range),'text/csv;charset=utf-8');
    }catch(error){
      if(request===generation && form.isConnected) status.textContent=error.message;
    }
  }
  form.onchange=generate;
  form.onsubmit=event=>{event.preventDefault();generate();};
  generate();
}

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
      <option value="deposit">Suprimento</option>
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
