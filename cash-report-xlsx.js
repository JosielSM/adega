import writeExcelFile from 'write-excel-file/universal-single-thread';
import { meta } from 'write-excel-file/features';

const navy = '#17384E';
const blue = '#186182';
const ink = '#223344';
const muted = '#486276';
const paper = '#F1F6F9';
const accent = '#A9C6D6';
const moneyFormat = '"R$ "#,##0.00;[Red]-"R$ "#,##0.00';
const valueColors = {positive:'#186542',negative:'#9F302F'};

function textValue(value) {
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').slice(0,32767);
}

function cell(value, type, style={}) {
  const appearance={textColor:ink,alignVertical:'center',...style};
  if(value==null) return appearance;
  if((type==='money' || type==='number') && Number.isFinite(value)){
    return {...appearance,value,type:Number,format:type==='money'?moneyFormat:'#,##0'};
  }
  // Keep formula-like descriptions literal and preserve text such as identifiers.
  return {...appearance,value:textValue(value),type:String,format:'@'};
}

function lineCount(value, width) {
  if(typeof value!=='string') return 1;
  return value.split(/\r?\n/).reduce((total,line)=>total+Math.max(1,Math.ceil([...line].length/(width*.9))),0);
}

function bandRow(title, width) {
  return [null,...Array.from({length:width},(_,index)=>cell(index===0?title:null,'text',{
    backgroundColor:navy,textColor:'#FFFFFF',fontWeight:'bold',height:19
  }))];
}

function titleRows(title, company, period, widths) {
  const titleRule={bottomBorderStyle:'thin',bottomBorderColor:accent};
  const caption=value=>[null,cell(value,'text',{textColor:muted,wrap:true,height:14*lineCount(value,widths[0])})];
  return [
    [],
    [null,cell(title,'text',{
      ...titleRule,textColor:navy,fontSize:14,fontWeight:'bold',wrap:true,
      height:Math.max(21,17*lineCount(title,widths[0]*(10/14)))
    }),...widths.slice(1).map(()=>titleRule)],
    caption(company),
    caption(period)
  ];
}

function summarySheet(report) {
  const widths=[53,23];
  const data=[
    ...titleRows(report.title,report.company,report.period,widths),
    [null,cell('Emitido em '+report.generatedAt,'text',{textColor:muted})],
    [],
    bandRow('Indicadores do período',widths.length),
    ...report.metrics.map(({label,value,format,tone},index)=>{
      const backgroundColor=index%2===0?paper:undefined;
      return [
        null,
        cell(label,'text',{backgroundColor,wrap:true,height:14*lineCount(label,widths[0])}),
        cell(value,format,{backgroundColor,textColor:valueColors[tone] || blue,fontWeight:'bold',align:'right'})
      ];
    })
  ];
  if(report.notes.length){
    data.push([],bandRow('Como interpretar',widths.length));
    for(const note of report.notes){
      data.push([null,cell(note,'text',{textColor:muted,wrap:true,columnSpan:2,height:14*lineCount(note,widths[0]+widths[1])}),null]);
    }
  }
  return {sheet:'Resumo',data,columns:[2,...widths].map(width=>({width})),showGridLines:false};
}

function sectionSheetName(title, usedNames) {
  const cleaned=title.replace(/[\\/:?*\[\]]/g,' ').trim().replace(/^'+|'+$/g,'') || 'Detalhes';
  const short=cleaned.slice(0,31).trimEnd().replace(/'+$/,'');
  let name=short, suffix=2;
  while(usedNames.has(name.toLocaleLowerCase('pt-BR'))){
    const tail=' '+suffix++;
    name=short.slice(0,31-tail.length).trimEnd()+tail;
  }
  usedNames.add(name.toLocaleLowerCase('pt-BR'));
  return name;
}

function detailSheet(report, section, name) {
  const {title,columns,rows,empty}=section;
  const widths=columns.map(({label,type},index)=>{
    if(type==='money' || type==='number') return Math.max(18,label.length+3);
    if(index===0) return Math.max(40,title.length+4);
    return /^(data|abertura|fechamento)/i.test(label)?23:/(motivo|descrição)/i.test(label)?48:25;
  });
  const data=[
    ...titleRows(title,report.company,report.period,widths),
    [],
    [null,...columns.map(({label,type})=>cell(label,'text',{
      backgroundColor:navy,textColor:'#FFFFFF',fontWeight:'bold',align:type==='text'?'left':'right',wrap:true,height:20
    }))]
  ];
  if(!rows.length){
    const message=empty || 'Nenhum registro no período.';
    data.push([null,cell(message,'text',{textColor:muted,wrap:true,height:14*lineCount(message,widths[0])})]);
  }
  rows.forEach((values,index)=>{
    data.push([null,...columns.map(({type},column)=>{
      const text=type==='text';
      return cell(values[column],type,{
        backgroundColor:index%2===0?paper:undefined,align:text?'left':'right',wrap:text,
        height:Math.min(409,14*lineCount(values[column],widths[column]))
      });
    })]);
  });
  return {
    sheet:name,data,columns:[2,...widths].map(width=>({width})),
    showGridLines:false,stickyRowsCount:6,
    ...(columns.length>4?{orientation:'landscape'}:{}),
    ...(rows.length?{autoFilter:{from:{row:6,column:2},to:{row:6+rows.length,column:columns.length+1}}}:{})
  };
}

export async function downloadCashReportXlsx(report) {
  const usedNames=new Set(['resumo']);
  const sheets=[summarySheet(report),...report.sections.map(section=>
    detailSheet(report,section,sectionSheetName(section.sheetName || section.title,usedNames))
  )];
  return writeExcelFile(sheets,{
    fontFamily:'Calibri',fontSize:10,
    features:[meta({creator:textValue(report.company),title:textValue(report.title),language:'pt-BR'})]
  }).toBlob();
}
