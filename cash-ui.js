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
      <p>Registre o dinheiro retirado da gaveta.</p>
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
      ${field('Motivo da retirada (opcional)','reason','','text','maxlength="150"')}
      <h3>Saídas registradas neste turno</h3>
      ${cashWithdrawalTable(cashShiftWithdrawals(shift))}
    </div>`;
  counterModal('Sangria de caixa',body,'Registrar sangria',async(form,modal)=>{
    if(busy) return;
    const amount=form.elements.amount.valueAsNumber;
    const reason=form.elements.reason.value.trim() || 'Não informado';
    if(!Number.isFinite(amount) || amount<=0) return;
    const error=document.querySelector('#form-error');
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
  return `<section class="card cash-report report-card" data-tone="blue" id="cash-report" aria-labelledby="cash-report-title">
    <div class="card-head report-card-heading"><div>
      <h2 id="cash-report-title">Relatório do caixa por período</h2>
      <p>Escolha um dia ou mês para consultar vendas, movimentações e fechamentos.</p>
    </div></div>
    <form class="cash-report-filters" id="cash-report-filters">
      <label>Período<select name="period"><option value="day"${period==='day'?' selected':''}>Dia</option><option value="month"${period==='month'?' selected':''}>Mês</option></select></label>
      <label id="cash-report-day"${period==='day'?'':' hidden'}>Data<input type="date" name="day" value="${esc(day)}"></label>
      <label id="cash-report-month"${period==='month'?'':' hidden'}>Mês de referência<input type="month" name="month" value="${esc(month)}"></label>
      <button type="submit">Gerar relatório</button>
      <div class="cash-report-downloads actions" role="group" aria-label="Baixar relatório do período">
        <button type="button" id="cash-report-pdf" class="secondary" disabled>Baixar PDF</button>
        <button type="button" id="cash-report-xlsx" class="secondary" disabled>Baixar Excel</button>
        <button type="button" id="cash-report-csv" class="secondary" disabled>Baixar CSV</button>
      </div>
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
  return {start,end:end.toISOString().slice(0,10),label,period};
}
const cashReportNote='O lucro bruto corresponde ao valor vendido menos o custo dos produtos vendidos. As despesas da loja são apresentadas separadamente.';
const cashReceiptsNote='Os recebimentos são registrados na data do pagamento e podem incluir vendas de períodos anteriores.';
const cashExpensesNote='O resultado após despesas registradas desconta do lucro bruto as saídas em dinheiro classificadas como Despesa da loja.';
const cashShiftColumns=['Abertura','Fechamento','Fundo de troco','Dinheiro esperado','Dinheiro contado','Diferença'];
function cashReportDate(value){
  return cashDateFormatter.format(new Date(value));
}
function cashReportShiftRows(report){
  return report.shifts.map(shift=>[
    cashReportDate(shift.opened_at),
    shift.closed_at?cashReportDate(shift.closed_at):'Em andamento',
    shift.opening,shift.expected,shift.closed_at?shift.counted:null,
    shift.closed_at?cashDifference(shift.counted,shift.expected):null
  ]);
}
function cashReportWithdrawalRows(report){
  return (report.withdrawals || []).map(entry=>[
    cashReportDate(entry.created_at),cashWithdrawalPurpose(entry),entry.reason,entry.amount
  ]);
}
function cashReportAmounts(report){
  const receiptAmount=method=>report.receipts.find(receipt=>receipt.method===method)?.amount ?? 0;
  const entryAmount=kind=>report.entries.find(entry=>entry.kind===kind)?.amount ?? 0;
  const sumMoney=values=>values.reduce((sum,value)=>sum+Math.round(value*100),0)/100;
  const expenses=sumMoney((report.withdrawals || []).filter(entry=>entry.purpose==='expense').map(entry=>entry.amount));
  return {
    sales:[['Total vendido',report.sales.total],['Lucro bruto',report.sales.grossProfit]],
    receipts:cashPaymentMethods.map(method=>[method,receiptAmount(method)]),
    entries:Object.entries(cashEntryLabels).map(([kind,label])=>[label,entryAmount(kind)]),
    received:sumMoney(report.receipts.map(receipt=>receipt.amount)),
    expenses,
    result:sumMoney([report.sales.grossProfit,-expenses])
  };
}
function cashReportMetrics(report,totals){
  const tone=value=>value<0?'negative':value>0?'positive':'neutral';
  return [
    {label:'Total vendido',value:report.sales.total,format:'money'},
    {label:'Lucro bruto',value:report.sales.grossProfit,format:'money',tone:tone(report.sales.grossProfit)},
    {label:'Total recebido',value:totals.received,format:'money'},
    {label:'Despesas em dinheiro',value:totals.expenses,format:'money'},
    {label:'Resultado após despesas registradas',value:totals.result,format:'money',tone:tone(totals.result)},
    {label:'Vendas registradas',value:report.sales.count,format:'number'}
  ];
}
function cashReportDocument(report,range,company,issuedAt=new Date()){
  const totals=cashReportAmounts(report);
  return {
    title:'Relatório de caixa',company,period:range.label,
    generatedAt:cashReportDate(issuedAt),
    filename:range.period==='month'?`Adega-caixa-mes-${range.start.slice(0,7)}`:`Adega-caixa-dia-${range.start}`,
    metrics:cashReportMetrics(report,totals),
    sections:[
      {
        title:'Recebimentos por forma de pagamento',sheetName:'Recebimentos',
        columns:[{label:'Forma de pagamento',type:'text'},{label:'Valor recebido',type:'money'}],
        rows:totals.received>0?totals.receipts:[],
        empty:'Nenhum recebimento neste período.'
      },
      {
        title:'Movimentações da gaveta',sheetName:'Movimentações',
        columns:[{label:'Movimentação',type:'text'},{label:'Valor',type:'money'}],
        rows:totals.entries.some(([,value])=>value>0)?totals.entries:[],
        empty:'Nenhuma movimentação da gaveta neste período.'
      },
      {
        title:'Turnos do caixa',sheetName:'Turnos',
        columns:cashShiftColumns.map((label,index)=>({label,type:index<2?'text':'money'})),
        rows:cashReportShiftRows(report),
        empty:'Nenhum turno neste período.'
      },
      {
        title:'Saídas em dinheiro',sheetName:'Saídas',
        columns:cashWithdrawalColumns.map((label,index)=>({label,type:index===3?'money':'text'})),
        rows:cashReportWithdrawalRows(report),
        empty:'Nenhuma saída em dinheiro neste período.'
      }
    ],
    notes:[cashReportNote,cashReceiptsNote,cashExpensesNote]
  };
}
const cashMetricDescriptions={
  'Total vendido':'Inclui as vendas a receber registradas no período.',
  'Lucro bruto':'Valor vendido menos o custo dos produtos vendidos.',
  'Total recebido':'Pagamentos registrados nas formas listadas abaixo.',
  'Despesas em dinheiro':'Saídas classificadas como despesa da loja.',
  'Resultado após despesas registradas':'Lucro bruto menos as despesas em dinheiro do período.',
  'Vendas registradas':'Cada venda conta uma vez, mesmo com vários produtos.'
};
function renderCashReportMetrics(metrics){
  return `<dl class="report-metrics">${metrics.map(({label,value,description,format,tone='neutral'})=>`
    <div class="report-metric" data-trend="${tone}">
      <dt>${esc(label)}</dt>
      <dd>${format==='number'?Number(value).toLocaleString('pt-BR'):money(value)}</dd>
      ${description?`<dd class="report-metric-description">${esc(description)}</dd>`:''}
    </div>`).join('')}</dl>`;
}
function cashReportCard(id,tone,title,description,body){
  return `<section class="report-card" data-tone="${tone}" aria-labelledby="${id}">
    <div class="report-card-heading"><h3 id="${id}">${title}</h3><p>${description}</p></div>
    <div class="report-card-body">${body}</div>
  </section>`;
}
function renderCashReport(report,range){
  const totals=cashReportAmounts(report);
  const metrics=cashReportMetrics(report,totals).map(metric=>({...metric,description:cashMetricDescriptions[metric.label]}));
  const amounts=rows=>renderCashReportMetrics(rows.map(([label,value])=>({label,value})));
  const shifts=cashReportShiftRows(report).map(row=>`<tr>${row.map((value,index)=>`<td>${index<2?esc(value):value===null?'—':money(value)}</td>`).join('')}</tr>`).join('');
  const shiftTable=shifts?`<div class="table-wrap"><table><thead><tr>
    ${cashShiftColumns.map(label=>`<th scope="col">${label}</th>`).join('')}
    </tr></thead><tbody>${shifts}</tbody></table></div>`:'<p>Nenhum turno neste período.</p>';
  return `<div class="cash-report-period"><span>Período consultado</span><strong>${esc(range.label)}</strong></div>
    ${cashReportCard('cash-report-summary-title','blue','Resumo do período',
      'Confira vendas, recebimentos e resultado após as despesas registradas.',renderCashReportMetrics(metrics))}
    <div class="cash-report-details">
      ${cashReportCard('cash-report-receipts-title','green','Recebimentos por forma de pagamento',
        'Pagamentos feitos no período, inclusive de vendas anteriores.',amounts(totals.receipts))}
      ${cashReportCard('cash-report-drawer-title','amber','Entradas e saídas da gaveta',
        'Suprimentos, retiradas e devoluções registradas em dinheiro.',amounts(totals.entries))}
    </div>
    ${cashReportCard('cash-report-withdrawals-title','amber','Detalhamento das saídas em dinheiro',
      'Veja a data, a categoria, o motivo e o valor de cada retirada.',cashWithdrawalTable(report.withdrawals || []))}
    ${cashReportCard('cash-report-shifts-title','slate','Turnos do caixa',
      'Confira os horários, o fundo de troco e a diferença entre o valor esperado e o contado.',shiftTable)}`;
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
    cashShiftColumns.map(csvCell),
    ...cashReportShiftRows(report).map(row=>row.map((value,index)=>index<2?csvCell(value):decimal(value))),
    [],[csvCell('Detalhamento das saídas em dinheiro')],cashWithdrawalColumns.map(csvCell),
    ...cashReportWithdrawalRows(report).map(row=>row.map((value,index)=>index<3?csvCell(value):decimal(value)))
  ];
  return '\uFEFF'+rows.map(row=>row.join(';')).join('\r\n');
}
function connectCashReport(){
  const form=document.querySelector('#cash-report-filters');
  const status=document.querySelector('#cash-report-status');
  const output=document.querySelector('#cash-report-output');
  const csv=document.querySelector('#cash-report-csv');
  const pdf=document.querySelector('#cash-report-pdf');
  const xlsx=document.querySelector('#cash-report-xlsx');
  const formats=[
    {button:pdf,label:'PDF',extension:'pdf',load:async()=>(await import('./cash-report-pdf.js')).downloadCashReportPdf},
    {button:xlsx,label:'Excel',extension:'xlsx',load:async()=>(await import('./cash-report-xlsx.js')).downloadCashReportXlsx}
  ];
  const exportButtons=[pdf,xlsx,csv];
  const setExportEnabled=enabled=>exportButtons.forEach(button=>{button.disabled=!enabled;});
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
    const accountGeneration=sessionGeneration;
    const isCurrent=()=>request===generation && form.isConnected && accountGeneration===sessionGeneration;
    const range=selectPeriod();
    setExportEnabled(false);
    output.innerHTML='';
    status.textContent=range?'Carregando relatório…':'Selecione uma data válida.';
    if(!range) return;
    try{
      const report=await api('cash/report?'+new URLSearchParams({start:range.start,end:range.end}));
      if(!isCurrent()) return;
      status.textContent='';
      output.innerHTML=renderCashReport(report,range);
      setExportEnabled(true);
      csv.onclick=()=>{
        if(isCurrent()) download(`Adega-caixa-${range.start}.csv`,cashReportCsv(report,range),'text/csv;charset=utf-8');
      };
      for(const {button,label,extension,load} of formats){
        button.onclick=async()=>{
          if(!isCurrent() || button.disabled) return;
          setExportEnabled(false);
          status.textContent=`Preparando arquivo ${label}…`;
          try{
            const createFile=await load();
            if(!isCurrent()) return;
            const reportDocument=cashReportDocument(report,range,companyIdentity.name);
            const file=await createFile(reportDocument);
            if(!isCurrent()) return;
            download(`${reportDocument.filename}.${extension}`,file,file.type);
            status.textContent=`Download do arquivo ${label} iniciado.`;
          }catch{
            if(isCurrent()) status.textContent=`Não foi possível gerar o arquivo ${label}. Tente novamente.`;
          }finally{
            if(isCurrent()) setExportEnabled(true);
          }
        };
      }
    }catch(error){
      if(isCurrent()) status.textContent=error.message;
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
