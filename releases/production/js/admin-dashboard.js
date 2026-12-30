import * as L from './logic.js';
import { decryptJson } from './crypto.js';

const SVG_NS='http://www.w3.org/2000/svg';
const node=(tag,className='',text='')=>{const item=document.createElement(tag);if(className)item.className=className;if(text!==undefined&&text!=='')item.textContent=String(text);return item;};
const money=value=>L.rupiah(Number.isFinite(value)?value:0);
const integer=value=>new Intl.NumberFormat('id-ID').format(Number(value)||0);
const shortMoney=value=>(Number(value)<0?'-':'')+'Rp'+new Intl.NumberFormat('id-ID',{notation:'compact',maximumFractionDigits:1}).format(Math.abs(Number(value)||0));
const dateLabel=value=>new Date(value+'T12:00:00').toLocaleDateString('id-ID',{day:'numeric',month:'short',timeZone:'Asia/Jakarta'});
const safeArray=value=>Array.isArray(value)?value:[];

async function loadStores(adminRequest){
  const first=await adminRequest({action:'page',collection:'stores',page:1,query:''});
  const rows=[...safeArray(first.rows)];
  const pages=Math.ceil((Number(first.total)||rows.length)/20);
  for(let page=2;page<=pages;page++){const result=await adminRequest({action:'page',collection:'stores',page,query:''});rows.push(...safeArray(result.rows));}
  return rows;
}
async function mapConcurrent(items,limit,worker){
  const output=new Array(items.length);let cursor=0;
  const runners=Array.from({length:Math.min(limit,items.length)},async()=>{while(cursor<items.length){const index=cursor++;try{output[index]=await worker(items[index],index);}catch(error){output[index]={available:false,error};}}});
  await Promise.all(runners);return output;
}
async function inspectStore(store,adminRequest,from,to){
  const encrypted=await adminRequest({action:'read',id:store.id});
  // Data toko dienkripsi per toko. Hanya analisis otomatis bila pemilik memberi akses admin.
  if(typeof encrypted?.admin_key!=='string'||!encrypted.admin_key)return {available:false,reason:'access'};
  const rawKey=Uint8Array.from(atob(encrypted.admin_key),char=>char.charCodeAt(0));
  const key=await crypto.subtle.importKey('raw',rawKey,'AES-GCM',false,['decrypt']);
  const data=await decryptJson(key,encrypted);
  const sales=safeArray(data.sales).filter(sale=>Array.isArray(sale.items));
  const expenses=safeArray(data.expenses).filter(expense=>expense&&expense.waktu);
  const withdrawals=safeArray(data.withdrawals);
  const summary=L.summarize({sales,expenses,withdrawals},from,to);
  const series=L.dailySeries(sales,from,to).map(day=>{
    const expenseTotal=expenses.reduce((total,expense)=>L.ymd(expense.waktu)===day.date?total+(Number(expense.jumlah)||0):total,0);
    return {...day,labaBersih:day.laba-expenseTotal};
  });
  return {available:true,store,summary,series,margin:summary.omzet>0?summary.labaBersih/summary.omzet:0};
}
function svgElement(tag,attributes={},text=''){const item=document.createElementNS(SVG_NS,tag);for(const [key,value] of Object.entries(attributes))item.setAttribute(key,String(value));if(text)item.textContent=text;return item;}
function chartCard(title,subtitle,series,key,mode){
  const card=node('section','admin-chart-card');
  const heading=node('div','admin-chart-heading');heading.append(node('h3','',title),node('p','',subtitle));card.append(heading);
  const width=760,height=270,left=76,right=22,top=18,bottom=42,plotWidth=width-left-right,plotHeight=height-top-bottom;
  const values=series.map(row=>Number(row[key])||0),minimum=Math.min(0,...values),maximum=Math.max(1,...values),span=maximum-minimum;
  const svg=svgElement('svg',{viewBox:'0 0 '+width+' '+height,role:'img','aria-label':title+', tren harian selama 30 hari terakhir'});
  svg.append(svgElement('title',{},title),svgElement('desc',{},subtitle));
  for(let tick=0;tick<=4;tick++){const y=top+plotHeight-(plotHeight*tick/4);svg.append(svgElement('line',{x1:left,y1:y,x2:width-right,y2:y,class:'admin-chart-grid'}));svg.append(svgElement('text',{x:left-12,y:y+4,'text-anchor':'end',class:'admin-chart-axis'},shortMoney(minimum+span*tick/4)));}
  const points=values.map((value,index)=>[left+(series.length<=1?plotWidth/2:index/(series.length-1)*plotWidth),top+plotHeight-((value-minimum)/span)*plotHeight]);
  if(points.length){const path=points.map(([x,y],index)=>(index?'L':'M')+x.toFixed(2)+' '+y.toFixed(2)).join(' ');const zeroY=top+plotHeight-((0-minimum)/span)*plotHeight;const area=path+' L '+points[points.length-1][0].toFixed(2)+' '+zeroY.toFixed(2)+' L '+points[0][0].toFixed(2)+' '+zeroY.toFixed(2)+' Z';svg.append(svgElement('path',{d:area,class:'admin-chart-area '+mode}),svgElement('path',{d:path,class:'admin-chart-line '+mode}));}
  const tickCount=Math.min(6,series.length);
  for(let tick=0;tick<tickCount;tick++){const index=Math.round(tick*(series.length-1)/Math.max(1,tickCount-1)),x=points[index]?.[0]??left;svg.append(svgElement('text',{x,y:height-12,'text-anchor':'middle',class:'admin-chart-axis'},dateLabel(series[index].date)));}
  if(points.length){const markerStep=Math.max(1,Math.floor(points.length/6));points.forEach(([x,y],index)=>{if(index%markerStep!==0&&index!==points.length-1)return;const circle=svgElement('circle',{cx:x,cy:y,r:3.5,class:'admin-chart-point '+mode});circle.append(svgElement('title',{},dateLabel(series[index].date)+': '+money(values[index])));svg.append(circle);});}
  const wrap=node('div','admin-chart-canvas');wrap.append(svg);card.append(wrap);
  card.append(node('p','admin-chart-footnote','Sumber: transaksi berhasil dan kasbon; pengeluaran mengurangi laba bersih.'));
  return card;
}
function metric(label,value,detail=''){const item=node('div','admin-best-metric');item.append(node('span','',label),node('strong','',value));if(detail)item.append(node('small','',detail));return item;}
function dashboardError(root,message,adminRequest,counts){const box=node('div','admin-empty');box.append(node('h3','','Dashboard belum dapat dimuat'),node('p','',message));const retry=node('button','btn primary','Coba lagi');retry.type='button';retry.addEventListener('click',()=>renderAdminDashboard(root,adminRequest,counts));box.append(retry);root.replaceChildren(box);}

export async function renderAdminDashboard(root,adminRequest,counts){
  const page=node('div','admin-dashboard'),header=node('header','admin-dashboard-head'),intro=node('div');
  intro.append(node('p','admin-eyebrow','OVERVIEW / PLATFORM'),node('h2','','Ringkasan platform'),node('p','admin-dashboard-subtitle','Pantau pertumbuhan pengguna dan toko, lalu lihat satu toko dengan performa operasional terbaik.'));
  const refresh=node('button','btn small admin-refresh','Perbarui data');refresh.type='button';refresh.addEventListener('click',()=>renderAdminDashboard(root,adminRequest,counts));header.append(intro,refresh);page.append(header);
  const stats=node('div','admin-stat-grid');
  const definitions=[['Toko terdaftar',integer(counts.stores),'Seluruh toko dalam platform'],['Akun pengguna',integer(counts.users),'Pemilik dan anggota terdaftar'],['Undangan aktif',integer(counts.invites),'Undangan yang belum diterima'],['Toko dianalisis','—','Menunggu pemeriksaan akses dan data']];
  for(const [label,value,detail] of definitions){const card=node('article','admin-kpi-card');card.append(node('span','admin-kpi-label',label),node('strong','admin-kpi-value',value),node('small','admin-kpi-detail',detail));stats.append(card);}
  page.append(stats);
  const loading=node('section','admin-loading');loading.append(node('span','admin-loading-indicator'),node('p','','Mengumpulkan data toko yang dapat diakses administrator…'));page.append(loading);root.replaceChildren(page);refresh.disabled=true;
  try{
    const stores=await loadStores(adminRequest),now=new Date(),from=L.startOfDay(L.addDays(now,-29)),to=L.endOfDay(now);
    const inspected=await mapConcurrent(stores,3,store=>inspectStore(store,adminRequest,from,to));
    const available=inspected.filter(item=>item?.available);
    const ranked=available.filter(item=>item.summary.transaksi>0).sort((a,b)=>b.summary.labaBersih-a.summary.labaBersih||b.summary.omzet-a.summary.omzet||b.summary.transaksi-a.summary.transaksi);
    stats.children[3].querySelector('.admin-kpi-value').textContent=integer(available.length);
    stats.children[3].querySelector('.admin-kpi-detail').textContent='Dari '+integer(stores.length)+' toko dengan akses data admin';
    loading.remove();
    const coverage=node('p','admin-dashboard-note');coverage.textContent='Statistik periode 30 hari terakhir. '+integer(available.length)+' dari '+integer(stores.length)+' toko berhasil dibuka dengan akses admin. Toko tanpa persetujuan akses, data tersinkron, atau kunci yang tersedia tidak dimasukkan ke peringkat.';page.append(coverage);
    if(!ranked.length){const empty=node('section','admin-empty');empty.append(node('span','admin-empty-mark','—'),node('h3','','Belum ada performa toko untuk dibandingkan'),node('p','','Belum ditemukan transaksi yang memenuhi perhitungan pada toko yang dapat diakses. Pastikan pemilik toko mengaktifkan akses admin dan data sudah tersinkron.'));page.append(empty);}
    else{
      const best=ranked[0],hero=node('section','admin-best-card'),heroHead=node('div','admin-best-head'),heroTitle=node('div');
      heroTitle.append(node('p','admin-eyebrow','TOP PERFORMING STORE · 30 HARI'),node('h3','',best.store.name),node('p','admin-best-caption','Toko dengan laba bersih tertinggi pada periode pengamatan.'));heroHead.append(heroTitle,node('span','admin-best-rank','PERINGKAT 01'));hero.append(heroHead);
      const metrics=node('div','admin-best-metrics');metrics.append(metric('Omzet',money(best.summary.omzet),'Penjualan yang dihitung'),metric('Laba bersih',money(best.summary.labaBersih),'Laba kotor dikurangi pengeluaran'),metric('Transaksi',integer(best.summary.transaksi),'Penjualan berhasil dan kasbon'),metric('Margin bersih',(best.margin*100).toFixed(1).replace('.',',')+'%','Laba bersih dibanding omzet'));hero.append(metrics);page.append(hero);
      const charts=node('div','admin-charts-grid');charts.append(chartCard('Tren omzet harian','Pergerakan nilai penjualan toko terbaik',best.series,'omzet','omzet'),chartCard('Tren laba bersih harian','Laba kotor dikurangi pengeluaran per hari',best.series,'labaBersih','profit'));page.append(charts);
    }
    const footer=node('footer','admin-dashboard-footer');footer.textContent='Diperbarui '+new Date().toLocaleString('id-ID',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Jakarta'})+' WIB · Peringkat diurutkan berdasarkan laba bersih, lalu omzet dan jumlah transaksi.';page.append(footer);
  }catch(error){dashboardError(root,error?.message||'Terjadi kesalahan saat mengambil statistik toko.',adminRequest,counts);}
  finally{refresh.disabled=false;}
}