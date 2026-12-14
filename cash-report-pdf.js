import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';

const colors = {
  navy: '#17384E',
  teal: '#186182',
  gold: '#D9A56D',
  ink: '#183140',
  muted: '#4D6270',
  line: '#CADAE3',
  pale: '#F0F6F9',
  green: '#166348',
  lightGreen: '#EBF6F0',
  red: '#96372D',
  lightRed: '#FCEFEA',
  white: '#FFFFFF'
};
const currency = new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const number = new Intl.NumberFormat('pt-BR');

// The built-in PDF font covers Portuguese accents through WinAnsi.
function pdfText(value){
  return String(value ?? '').normalize('NFC')
    .replace(/[\u2010-\u2015\u2212]/g,'-').replace(/\u2026/g,'...')
    .replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"')
    .replace(/\r\n?/g,'\n').replace(/[\u00a0\u202f\t]/g,' ')
    .replace(/[^\x20-\x7e\xA0-\xFF\n]/gu,'?');
}

function formatCell(value,type){
  if(value===null || value===undefined || value==='') return '-';
  if(type==='money') return pdfText(currency.format(value));
  if(type==='number') return pdfText(number.format(value));
  return pdfText(value);
}

export function createCashReportPdf(report){
  const doc = new jsPDF({format:'a4',unit:'mm',compress:true,putOnlyUsedFonts:true});
  const width = doc.internal.pageSize.getWidth();
  const height = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = width-margin*2;
  const tableTop = 36;
  const bottom = height-18;
  const title = pdfText(report.title);
  const company = pdfText(report.company);
  const period = pdfText(report.period);
  const generatedAt = pdfText(report.generatedAt);

  function font(size,color=colors.ink,weight='normal'){
    doc.setFont('helvetica',weight);
    doc.setFontSize(size);
    doc.setTextColor(color);
  }

  function banner(first){
    font(first?13:10,colors.white,'bold');
    const companyLines = doc.splitTextToSize(company,contentWidth);
    const extraHeight = (companyLines.length-1)*(first?5:4);
    doc.setFillColor(colors.navy);
    doc.rect(0,0,width,(first?45:27)+extraHeight,'F');
    doc.setFillColor(colors.gold);
    doc.rect(margin,first?9:7,9,.8,'F');

    if(first){
      font(23,colors.white,'bold');
      doc.text(title,margin,20);
      font(13,colors.white,'bold');
      doc.text(companyLines,margin,28);
      font(10,colors.white);
      doc.text('Período: '+period,margin,37+extraHeight);
      doc.text('Emitido em '+generatedAt,width-margin,37+extraHeight,{align:'right'});
      return 53+extraHeight;
    }

    font(10,colors.white,'bold');
    doc.text(companyLines,margin,14);
    font(9,colors.white);
    doc.text(title+' | '+period,margin,21+extraHeight);
    return tableTop+extraHeight;
  }

  let y = banner(true);
  function ensureSpace(space){
    if(y+space<=bottom) return;
    doc.addPage();
    y = banner(false);
  }

  function drawSummary(){
    const gap = 4;
    const columns = Math.min(report.metrics.length,3);
    if(!columns) return;
    const cardWidth = (contentWidth-gap*(columns-1))/columns;
    for(let index=0;index<report.metrics.length;index+=columns){
      font(9,colors.muted,'bold');
      const cards = report.metrics.slice(index,index+columns).map(metric=>({
        metric,labelLines:doc.splitTextToSize(pdfText(metric.label),cardWidth-8)
      }));
      const cardHeight = 16+Math.max(...cards.map(card=>card.labelLines.length))*4;
      ensureSpace(cardHeight+(index===0?8:0));
      if(index===0){
        font(13,colors.navy,'bold');
        doc.text('Resumo do período',margin,y+4);
        y+=8;
      }
      cards.forEach(({metric,labelLines},column)=>{
        const x = margin+column*(cardWidth+gap);
        const negative = metric.tone==='negative';
        const positive = metric.tone==='positive';
        doc.setFillColor(negative?colors.lightRed:positive?colors.lightGreen:colors.pale);
        doc.setDrawColor(colors.line);
        doc.roundedRect(x,y,cardWidth,cardHeight,1,1,'FD');
        font(9,colors.muted,'bold');
        doc.text(labelLines,x+4,y+6);
        const value = formatCell(metric.value,metric.format);
        const valueColor = negative?colors.red:positive?colors.green:colors.navy;
        font(16,valueColor,'bold');
        const fit = Math.min(16,16*(cardWidth-8)/Math.max(1,doc.getTextWidth(value)));
        font(fit,valueColor,'bold');
        doc.text(value,x+4,y+12+labelLines.length*4);
      });
      y+=cardHeight+gap;
    }
    y+=2;
  }

  const continuationTop = (()=> {
    font(10,colors.white,'bold');
    return tableTop+(doc.splitTextToSize(company,contentWidth).length-1)*4;
  })();

  function drawSection(section){
    ensureSpace(section.rows.length?38:23);
    const head = [[{
      content:pdfText(section.title),colSpan:section.columns.length,
      styles:{fillColor:colors.navy,fontSize:11,cellPadding:{top:3,bottom:3,left:3,right:3}}
    }]];
    if(section.rows.length){
      head.push(section.columns.map(column=>({
        content:pdfText(column.label),styles:{halign:column.type==='text'?'left':'right'}
      })));
    }
    const body = section.rows.map(row=>section.columns.map((column,index)=>formatCell(row[index],column.type)));
    const columnStyles = {};
    const cellPadding = 2.7;
    font(9);
    section.columns.forEach((column,index)=>{
      if(column.type==='text') return;
      const minCellWidth = body.reduce((largest,row)=>Math.max(largest,doc.getTextWidth(row[index])+cellPadding*2),0);
      columnStyles[index]={halign:'right',minCellWidth};
    });
    const initialPage = doc.getCurrentPageInfo().pageNumber;
    autoTable(doc,{
      startY:y,head,
      body:body.length?body:[[{content:pdfText(section.empty || 'Nenhum registro no período.'),colSpan:section.columns.length}]],
      margin:{top:continuationTop,right:margin,bottom:height-bottom,left:margin},
      theme:'striped',showHead:'everyPage',rowPageBreak:'avoid',
      styles:{font:'helvetica',fontSize:9,cellPadding,valign:'middle',lineColor:colors.line,textColor:colors.ink},
      headStyles:{fillColor:colors.teal,textColor:colors.white,fontStyle:'bold'},
      alternateRowStyles:{fillColor:colors.pale},
      columnStyles,
      didParseCell({cell,row,column,section:area}){
        if(area==='body' && section.columns[column.index].type==='money' && section.rows[row.index]?.[column.index]<0){
          cell.styles.textColor=colors.red;
        }
      },
      willDrawPage(){
        if(doc.getCurrentPageInfo().pageNumber!==initialPage) banner(false);
      }
    });
    y = doc.lastAutoTable.finalY+6;
  }

  function drawNotes(){
    if(!report.notes.length) return;
    ensureSpace(16);
    font(11,colors.navy,'bold');
    doc.text('Como interpretar os valores',margin,y+4);
    y+=9;
    for(const note of report.notes){
      font(9,colors.muted);
      const lines = doc.splitTextToSize(pdfText(note),contentWidth-5);
      for(const [index,line] of lines.entries()){
        ensureSpace(4);
        font(9,colors.muted);
        if(index===0){
          doc.setFillColor(colors.teal);
          doc.rect(margin,y-1.5,1.3,1.3,'F');
        }
        doc.text(line,margin+4,y);
        y+=4;
      }
      y+=2;
    }
  }

  drawSummary();
  for(const section of report.sections) drawSection(section);
  drawNotes();

  const pages = doc.getNumberOfPages();
  for(let page=1;page<=pages;page++){
    doc.setPage(page);
    doc.setDrawColor(colors.line);
    doc.line(margin,height-12,width-margin,height-12);
    font(8,colors.muted);
    doc.text(title,margin,height-7);
    doc.text(`Página ${page} de ${pages}`,width-margin,height-7,{align:'right'});
  }
  doc.setPage(1);
  doc.setProperties({title,author:company,subject:period,creator:'Adega'});
  return doc;
}

export function downloadCashReportPdf(report){
  return createCashReportPdf(report).output('blob');
}
