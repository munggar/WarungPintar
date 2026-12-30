import { adminRequest, logout } from './supabase.js';
import { renderAdminDashboard } from './admin-dashboard.js';
import { openRecoveryEnvelope, encryptJson, decryptJson, makePasswordEnvelope, openPasswordEnvelope } from './crypto.js';

function element(tag, text) {
  const node=document.createElement(tag);
  if (text!==undefined) node.textContent=text;
  return node;
}
function button(text, action) {
  const node=element('button',text);
  node.className='btn small';
  node.onclick=async () => {
    node.disabled=true;
    try { await action(); } catch(e) { alert(e.message || 'Operasi gagal.'); }
    finally { node.disabled=false; }
  };
  return node;
}
function recordView(record) {
  const list=element('dl');
  const labels={id:'Nomor transaksi',waktu:'Waktu',jumlah:'Nominal',catatan:'Catatan',metode:'Pembayaran',statusPembayaran:'Status pembayaran',hargaJual:'Harga jual',hargaBeliSaatItu:'Harga beli saat transaksi',qty:'Jumlah barang',items:'Barang',productId:'ID produk'};
  for(const [key,value] of Object.entries(record)){
    const cell=element('dd');
    if(key==='value' && record.key==='qrisImage' && typeof value==='string' && /^data:image\/(png|jpeg);base64,/.test(value)){const image=element('img'); image.src=value; image.alt='QRIS toko'; image.className='qris-preview'; cell.append(image);}
    else if(value && typeof value==='object' && !Array.isArray(value)) cell.append(recordView(value));
    else if(Array.isArray(value)) for(const item of value) cell.append(typeof item==='object' && item ? recordView(item):element('span',String(item)));
    else cell.textContent=value==null?'—':String(value);
    list.append(element('dt',labels[key]||key),cell);
  }
  return list;
}
function secretField(label) {
  const wrapper=element('label',label);
  wrapper.className='field';
  const input=element('input');
  input.type='password'; input.autocomplete='new-password'; wrapper.append(input);
  return {wrapper,input};
}
function pagedList(parent,load,renderRow,placeholder,onNavigate=()=>{}) {
  let current=1, sequence=0, timer;
  const search=element('input');
  search.type='search';search.autocomplete='off';search.maxLength=160;
  if(placeholder){search.placeholder=placeholder;search.setAttribute('aria-label',placeholder);parent.append(search);}
  const list=element('div');
  const controls=element('div');controls.className='row wrap';
  const previous=element('button','Sebelumnya'),next=element('button','Berikutnya');
  previous.className=next.className='btn small';
  const status=element('span');status.setAttribute('role','status');
  controls.append(previous,status,next);parent.append(list,controls);
  async function refresh(page=current){
    clearTimeout(timer);
    const request=++sequence;
    previous.disabled=next.disabled=true;
    status.textContent='Memuat…';
    list.replaceChildren();
    try{
      const result=await load(page,search.value.trim());
      if(request!==sequence)return;
      current=result.page;
      const pages=Math.max(1,Math.ceil(result.total/20));
      list.replaceChildren(...result.rows.map(renderRow));
      status.textContent=result.total?'Halaman '+current+' dari '+pages+' · '+result.total+' data':'Tidak ada data.';
      previous.disabled=current<=1;next.disabled=current>=pages;
    }catch(error){
      if(request===sequence){status.textContent=error.message||'Gagal memuat halaman.';list.replaceChildren(button('Coba lagi',()=>refresh(page)));}
    }
  }
  previous.onclick=()=>{onNavigate();void refresh(current-1);};
  next.onclick=()=>{onNavigate();void refresh(current+1);};
  search.oninput=()=>{onNavigate();++sequence;clearTimeout(timer);previous.disabled=next.disabled=true;list.replaceChildren();status.textContent='Mencari…';timer=setTimeout(()=>refresh(1),200);};
  return refresh;
}
let adminNavigation;
export async function showAdmin() {
  document.body.classList.add('admin-mode');
  const view=document.querySelector('#view');
  document.querySelector('#judul').textContent='Dashboard';
  document.querySelector('#toko').textContent='WARUNGPINTAR / PLATFORM ADMIN';
  const nav=document.querySelector('#nav');
  nav.replaceChildren();
  nav.classList.add('admin-nav');
  nav.setAttribute('aria-label','Navigasi administrator');
  const role=document.querySelector('#role');
  const roleLabel=element('span','Administrator');
  roleLabel.className='chip admin-role-chip';
  role.replaceChildren(roleLabel,button('Keluar',async()=>{try { await logout(); } finally { location.replace(location.pathname); }}));
  view.textContent='Memuat akun…';
  let accounts;
  try { accounts=await adminRequest({action:'summary'}); }
  catch(error) {
    view.replaceChildren(element('p',error.message),button('Coba lagi',showAdmin));
    return;
  }
  const {users,stores,invites,self}=accounts;
  nav.dataset.count='5';
  const pages=new Map();
  const addPage=(id,title)=>{
    const panel=element('section');
    panel.className='card admin-page admin-page-'+id;
    const link=element('a');
    link.href='#/admin/'+id;
    const glyph=element('span');
    const paths={
      beranda:'M3 10L12 3l9 7v11h-6v-7H9v7H3z',
      toko:'M4 10v11h16V10M3 10l2-7h14l2 7M3 10q2 4 5 0 4 4 8 0 3 4 5 0M8 21v-7h5v7',
      produk:'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10',
      akun:'M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21v-2a8 6 0 0 1 16 0v2z',
      undangan:'M2 5h20v14H2zM2 5l10 8L22 5'
    };
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('width','22'); svg.setAttribute('height','22');
    svg.setAttribute('fill','none'); svg.setAttribute('stroke','currentColor'); svg.setAttribute('stroke-width','1.7'); svg.setAttribute('stroke-linejoin','round');
    const path=document.createElementNS(svg.namespaceURI,'path'); path.setAttribute('d',paths[id]); svg.append(path);glyph.append(svg);
    glyph.setAttribute('aria-hidden','true');
    link.append(glyph,element('span',title));
    nav.append(link);
    pages.set(link.hash,{panel,link,title});
    return panel;
  };
  const home=addPage('beranda','Dashboard');
  const storesPage=addPage('toko','Toko');
  const productsPage=addPage('produk','Produk');
  const accountsPage=addPage('akun','Akun');
  const invitesPage=addPage('undangan','Undangan');
  let dashboardCounts={users,stores,invites};
  const loaders=new Map();
  const loaded=new Set();
  loaders.set(home,()=>renderAdminDashboard(home,adminRequest,dashboardCounts));
  const draw=()=>{
    const active=pages.get(location.hash)||pages.values().next().value;
    for(const page of pages.values()){
      page.link.classList.toggle('on',page===active);
      if(page===active) page.link.setAttribute('aria-current','page');
      else page.link.removeAttribute('aria-current');
    }
    document.querySelector('#judul').textContent=active.title;
    view.replaceChildren(active.panel);
    if(loaders.has(active.panel)&&!loaded.has(active.panel)){loaded.add(active.panel);void loaders.get(active.panel)();}
  };
  if(adminNavigation) window.removeEventListener('hashchange',adminNavigation);
  adminNavigation=draw;
  window.addEventListener('hashchange',draw);
  const change=async(action,id,warning)=>{
    if(!confirm(warning)) return;
    await adminRequest({action,id});
    const panel=action==='revoke'?invitesPage:accountsPage;
    await loaders.get(panel)();
    const totals=await adminRequest({action:'summary'});
    dashboardCounts={users:totals.users,stores:totals.stores,invites:totals.invites};
    loaded.delete(home);
    if(location.hash==='#/admin/beranda'){
      loaded.add(home);
      await loaders.get(home)();
    }
    for(const [other,refresh] of loaders) if(other!==panel&&other!==home) loaded.delete(other);

  };
  accountsPage.append(element('h2','Akun dan anggota'));
  const accountsDescription=element('p','Pantau status akun dan kelola akses anggota platform.');
  accountsDescription.className='admin-page-description';
  accountsPage.append(accountsDescription);
  const remote=collection=>(page,query)=>adminRequest({action:'page',collection,page,query});
  loaders.set(accountsPage,pagedList(accountsPage,remote('users'),u=>{
    const row=element('article'); row.className='admin-member';
    const identity=element('div');
    identity.append(element('strong',u.email),element('small',[u.store,u.role==='owner'?'Pemilik':u.role==='assistant'?'Asisten':''].filter(Boolean).join(' · ')));
    const status=element('span',u.id===self?'Admin':u.disabled?'Nonaktif':!u.confirmed?'Menunggu aktivasi':'Aktif');
    status.className='chip '+(u.disabled||!u.confirmed?'warn':'ok');
    row.append(identity,status);
    if(u.id===self) return row;
    const manage=element('details'); manage.append(element('summary','Kelola akun'));
    const actions=element('div'); actions.className='row wrap';
    actions.append(button(u.disabled?'Aktifkan':'Nonaktifkan',()=>change(u.disabled?'enable':'disable',u.id,'Ubah akses login '+u.email+'?')));
    if(u.role==='assistant') actions.append(button('Lepas anggota',()=>change('remove',u.id,'Lepas '+u.email+' dari toko?')));
    const del=button('Hapus akun',()=>change('delete',u.id,'Hapus permanen '+u.email+'? Jika akun ini pemilik, toko dan data terkait juga akan terhapus.'));
    del.classList.add('danger'); actions.append(del); manage.append(actions); row.append(manage);
    return row;
  },'Cari email atau nama toko'));
  invitesPage.append(element('h2','Undangan aktif'));
  const invitesDescription=element('p','Tinjau undangan yang belum digunakan dan cabut akses bila diperlukan.');
  invitesDescription.className='admin-page-description';
  invitesPage.append(invitesDescription);
  loaders.set(invitesPage,pagedList(invitesPage,remote('invites'),i=>{
    const row=element('article'); row.className='admin-member';
    const identity=element('div'); identity.append(element('strong',i.email),element('small',i.store));
    row.append(identity,button('Cabut undangan',()=>change('revoke',i.id,'Cabut undangan '+i.email+'?')));return row;
  },'Cari email atau nama toko'));
  for(const [page,productsOnly] of [[storesPage,false],[productsPage,true]]) {
  page.append(element('h2',productsOnly?'Barang per toko':'Data toko'));
  const description=element('p',productsOnly?'Pilih toko untuk meninjau dan mengelola katalog produknya.':'Pilih toko untuk membuka data operasional yang tersedia bagi administrator.');
  description.className='admin-page-description';
  page.append(description);
  const editor=element('section');
  let selected;
  loaders.set(page,pagedList(page,remote('stores'),store=>{
    const row=element('article');
    row.className='admin-member admin-store-row';
    const identity=element('div');
    identity.append(element('strong',store.name),element('small',productsOnly?'Katalog produk toko':'Data operasional toko'));
    const action=button(productsOnly?'Kelola produk':'Lihat detail',async()=>{
      selected=store.id;
      try{await openStore(store,editor,self,productsOnly);}
      catch(error){if(selected===store.id)editor.replaceChildren(element('p',error.message));}
    });
    row.append(identity,action);
    return row;
  },'Cari nama toko',()=>{selected=null;editor.replaceChildren();}));
  page.append(editor);
  }
  draw();
}
async function openStore(store,editor,self,productsOnly) {
  const section=element('section');
  editor.replaceChildren(section);
  editor=section;
  editor.append(element('h3',store.name));
  const storageKey='wp-admin-envelope:'+self+':'+store.id;
  const previous=localStorage.getItem(storageKey);
  const recovery=secretField('Kunci pemulihan toko');
  const password=secretField('Frasa sandi admin untuk kunci toko di perangkat ini');
  const row=await adminRequest({action:'read',id:store.id});
  if(!row.admin_key && !previous) editor.append(element('p','Pemilik dapat mengaktifkan akses admin di Pengaturan. Jika Anda memiliki kunci pemulihan toko, masukkan di bawah.'),recovery.wrapper);
  if(!row.admin_key) editor.append(password.wrapper);
  const unlock=async()=>{
    if(!row.admin_key && password.input.value.length<12) throw Error('Gunakan frasa sandi minimal 12 karakter.');
    const key=row.admin_key ? await crypto.subtle.importKey('raw', Uint8Array.from(atob(row.admin_key), c=>c.charCodeAt(0)), 'AES-GCM', false, ['encrypt','decrypt']) : previous?await openPasswordEnvelope(JSON.parse(previous),password.input.value):await openRecoveryEnvelope({salt:row.recovery_salt,iv:row.recovery_iv,wrapped:row.recovery_wrapped_key},recovery.input.value.trim());
    const data=await decryptJson(key,row);
    if(!row.admin_key && !previous) localStorage.setItem(storageKey,JSON.stringify(await makePasswordEnvelope(key,password.input.value)));
    password.input.value=''; recovery.input.value='';
    editor.replaceChildren(element('h3',store.name));
    for(const [table,title] of Object.entries({sales:'Penjualan',purchases:'Pembelian',expenses:'Pengeluaran',payments:'Pembayaran',debts:'Kasbon',withdrawals:'Penarikan',products:'Produk',customers:'Pelanggan',settings:'Pengaturan toko'})){
      if(productsOnly && table!=='products') continue;
      const group=element('details'); group.open=productsOnly; group.className='admin-category'; editor.append(group);
      group.append(element('summary',title+' ('+(data[table]?.length||0)+')'));
      const records=data[table]||[];
      const refresh=pagedList(group,page=>{
        const current=Math.max(1,Math.min(page,Math.ceil(records.length/20)));
        return {page:current,total:records.length,rows:records.slice((current-1)*20,current*20)};
      },record=>{
        const details=element('details'); details.append(element('summary',String(record.waktu ? new Date(record.waktu).toLocaleString('id-ID') : record.nama || record.key || record.id)),recordView(record));

        const fields=table==='products'?{nama:'Nama produk',kategori:'Kategori',satuan:'Satuan',barcode:'Barcode',stok:'Stok',stokMinimum:'Stok minimum'}
          :table==='customers'?{nama:'Nama pelanggan'}
          :table==='settings'?({pemilik:{value:'Nama pemilik'},leadDays:{value:'Waktu pengiriman (hari)'}}[record.key]||{})
          :['expenses','withdrawals'].includes(table)?{jumlah:'Nominal (Rp)',catatan:'Catatan'}:{catatan:'Catatan'};
        if(!Object.keys(fields).length) return details;
        const form=element('form'); form.className='admin-edit'; form.autocomplete='off';
        const edit=button('Ubah',()=>{form.hidden=false; edit.hidden=true; form.querySelector('input').focus();});
        const close=()=>{form.hidden=true; edit.hidden=false;};
        for(const [field,label] of Object.entries(fields)){
          const wrapper=element('label',label); wrapper.className='field';
          const input=element('input'); input.name=field; input.autocomplete='off';
          const numeric=['stok','stokMinimum','jumlah'].includes(field)||record.key==='leadDays';
          input.type=numeric?'number':'text'; input.required=!['catatan','barcode'].includes(field);
          if(numeric){input.min=(field==='jumlah'||record.key==='leadDays')?'1':'0';input.step='1';input.max=record.key==='leadDays'?'14':String(Number.MAX_SAFE_INTEGER);}
          input.defaultValue=record[field]??''; wrapper.append(input);form.append(wrapper);
        }
        const save=element('button','Simpan perubahan');save.className='btn primary';
        const cancel=button('Batal',()=>{form.reset();close();}); cancel.type='button';
        const message=element('p');message.setAttribute('role','status');
        form.append(save,cancel,message);
        form.onsubmit=async event=>{
          event.preventDefault();if(save.disabled)return;
          const revision=Number(row.revision);
          const next=structuredClone(data);
          const revised=next[table].find(r=>table==='settings'?r.key===record.key:r.id===record.id);
          for(const field of Object.keys(fields)){
            const input=form.elements.namedItem(field);
            revised[field]=input.type==='number'?input.valueAsNumber:input.value.trim();
            if(input.required && revised[field]===''){message.textContent='Lengkapi kolom yang wajib diisi.';return;}
          }
          if(table==='products' && revised.barcode && next.products.some(p=>p.id!==revised.id && p.barcode===revised.barcode)){message.textContent='Barcode sudah dipakai produk lain.';return;}
          save.disabled=true;cancel.disabled=true;
          try{
            const encrypted=await encryptJson(key,next);
            const result=await adminRequest({action:'save',id:store.id,revision,...encrypted,proofKey:row.admin_key?undefined:btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw',key))))});
            row.revision=result.revision;Object.assign(record,revised);
            for(const field of Object.keys(fields))form.elements.namedItem(field).defaultValue=record[field];
            details.querySelector('dl').replaceWith(recordView(record));
            if(record.nama)details.querySelector('summary').textContent=record.nama;
            message.textContent='';close();
          }catch(error){message.textContent=error.message;}finally{save.disabled=false;cancel.disabled=false;}
        };
        close();details.append(edit,form);return details;
      });
      if(group.open) void refresh();
      else group.addEventListener('toggle',()=>{if(group.open)void refresh();},{once:true});
    }
  };
  if(row.admin_key) return await unlock();
  editor.append(button('Buka transaksi',unlock));
  if(previous)editor.append(button('Gunakan kunci pemulihan lagi',()=>{localStorage.removeItem(storageKey);return openStore(store,editor,self,productsOnly);}));
}

