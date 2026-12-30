import { adminRequest, logout } from './supabase.js';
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
  input.type='password'; input.autocomplete='off'; wrapper.append(input);
  return {wrapper,input};
}
let adminNavigation;
export async function showAdmin() {
  const view=document.querySelector('#view');
  document.querySelector('#judul').textContent='Administrasi';
  document.querySelector('#toko').textContent='WarungPintar';
  document.querySelector('#nav').replaceChildren();
  document.querySelector('#role').replaceChildren(button('Keluar',async()=>{try { await logout(); } finally { location.replace(location.pathname); }}));
  view.textContent='Memuat akun…';
  let accounts;
  try { accounts=await adminRequest({action:'list'}); }
  catch(error) {
    view.replaceChildren(element('p',error.message),button('Coba lagi',showAdmin));
    return;
  }
  const {users,stores,invites,self}=accounts;
  const nav=document.querySelector('#nav');
  nav.dataset.count='3';
  const pages=new Map();
  const addPage=(id,title,icon)=>{
    const panel=element('section');
    panel.className='card admin-page';
    const link=element('a');
    link.href='#/admin/'+id;
    const glyph=element('span',icon);
    glyph.setAttribute('aria-hidden','true');
    link.append(glyph,element('span',title));
    nav.append(link);
    pages.set(link.hash,{panel,link,title});
    return panel;
  };
  const accountsPage=addPage('akun','Akun','♙');
  const invitesPage=addPage('undangan','Undangan','✉');
  const storesPage=addPage('toko','Toko','⌂');
  const draw=()=>{
    const active=pages.get(location.hash)||pages.values().next().value;
    for(const page of pages.values()){
      page.link.classList.toggle('on',page===active);
      if(page===active) page.link.setAttribute('aria-current','page');
      else page.link.removeAttribute('aria-current');
    }
    document.querySelector('#judul').textContent=active.title;
    view.replaceChildren(active.panel);
  };
  if(adminNavigation) window.removeEventListener('hashchange',adminNavigation);
  adminNavigation=draw;
  window.addEventListener('hashchange',draw);
  const change=async(action,id,warning)=>{
    if(!confirm(warning)) return;
    await adminRequest({action,id}); await showAdmin();
  };
  accountsPage.append(element('h2','Akun dan anggota'));
  const search=element('input');
  search.type='search'; search.placeholder='Cari email atau nama toko'; search.setAttribute('aria-label',search.placeholder);
  accountsPage.append(search);
  const rows=[];
  for(const u of users){
    const row=element('article'); row.className='admin-member';
    const identity=element('div');
    identity.append(element('strong',u.email),element('small',[u.store,u.role==='owner'?'Pemilik':u.role==='assistant'?'Asisten':''].filter(Boolean).join(' · ')));
    const status=element('span',u.id===self?'Admin':u.disabled?'Nonaktif':!u.confirmed?'Menunggu aktivasi':'Aktif');
    status.className='chip '+(u.disabled||!u.confirmed?'warn':'ok');
    row.append(identity,status);
    rows.push({row,terms:[u.email,u.store].join(' ').toLowerCase()}); accountsPage.append(row);
    if(u.id===self) continue;
    const manage=element('details'); manage.append(element('summary','Kelola akun'));
    const actions=element('div'); actions.className='row wrap';
    actions.append(button(u.disabled?'Aktifkan':'Nonaktifkan',()=>change(u.disabled?'enable':'disable',u.id,'Ubah akses login '+u.email+'?')));
    if(u.role==='assistant') actions.append(button('Lepas anggota',()=>change('remove',u.id,'Lepas '+u.email+' dari toko?')));
    const del=button('Hapus akun',()=>change('delete',u.id,'Hapus permanen '+u.email+'? Jika akun ini pemilik, toko dan data terkait juga akan terhapus.'));
    del.classList.add('danger'); actions.append(del); manage.append(actions); row.append(manage);
  }
  const empty=element('p','Tidak ada akun yang sesuai.'); empty.hidden=true; accountsPage.append(empty);
  search.oninput=()=>{for(const {row,terms} of rows) row.hidden=!terms.includes(search.value.trim().toLowerCase()); empty.hidden=rows.some(({row})=>!row.hidden);};
  invitesPage.append(element('h2','Undangan aktif'));
  if(!invites.length) invitesPage.append(element('p','Belum ada undangan aktif.'));
  for(const i of invites){
    const row=element('article'); row.className='admin-member';
    const identity=element('div'); identity.append(element('strong',i.email),element('small',i.store));
    row.append(identity,button('Cabut undangan',()=>change('revoke',i.id,'Cabut undangan '+i.email+'?')));invitesPage.append(row);
  }
  storesPage.append(element('h2','Data toko'));
  const picker=element('select'); picker.setAttribute('aria-label','Pilih toko');
  picker.add(new Option('Pilih toko',''));
  for(const store of stores) picker.add(new Option(store.name,store.id));
  const editor=element('section');
  picker.onchange=async()=>{
    editor.replaceChildren();
    const store=stores.find(s=>s.id===picker.value);
    if(store) try {await openStore(store,editor,self);} catch(error){if(store.id===picker.value) editor.replaceChildren(element('p',error.message));}
  };
  storesPage.append(picker,editor); draw();
}
async function openStore(store,editor,self) {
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
      const group=element('details'); group.className='admin-category'; editor.append(group);
      group.append(element('summary',title+' ('+(data[table]?.length||0)+')'));
      if (!data[table]?.length) group.append(element('p','Belum ada data.'));
      for(const record of data[table]||[]){
        const details=element('details'); details.append(element('summary',String(record.waktu ? new Date(record.waktu).toLocaleString('id-ID') : record.nama || record.key || record.id)),recordView(record));
        group.append(details);
        const fields=table==='products'?{nama:'Nama produk',hargaBeli:'Harga beli',hargaJual:'Harga jual',stokMinimum:'Stok minimum'}
          :table==='customers'?{nama:'Nama pelanggan'}
          :table==='settings'?({pemilik:{value:'Nama pemilik'},leadDays:{value:'Waktu pengiriman (hari)'}}[record.key]||{})
          :['expenses','withdrawals'].includes(table)?{jumlah:'Nominal (Rp)',catatan:'Catatan'}:{catatan:'Catatan'};
        if(!Object.keys(fields).length) continue;
        const form=element('form'); form.className='admin-edit';
        const edit=button('Ubah',()=>{form.hidden=false; edit.hidden=true; form.querySelector('input').focus();});
        const close=()=>{form.hidden=true; edit.hidden=false;};
        for(const [field,label] of Object.entries(fields)){
          const wrapper=element('label',label); wrapper.className='field';
          const input=element('input'); input.name=field;
          const numeric=['hargaBeli','hargaJual','stokMinimum','jumlah'].includes(field)||record.key==='leadDays';
          input.type=numeric?'number':'text'; input.required=field!=='catatan';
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
          if(table==='products' && revised.hargaJual<revised.hargaBeli){message.textContent='Harga jual lebih rendah dari harga beli.';return;}
          save.disabled=true;cancel.disabled=true;
          try{
            const encrypted=await encryptJson(key,next);
            const result=await adminRequest({action:'save',id:store.id,revision,...encrypted});
            row.revision=result.revision;Object.assign(record,revised);
            for(const field of Object.keys(fields))form.elements.namedItem(field).defaultValue=record[field];
            details.querySelector('dl').replaceWith(recordView(record));
            if(record.nama)details.querySelector('summary').textContent=record.nama;
            message.textContent='';close();
          }catch(error){message.textContent=error.message;}finally{save.disabled=false;cancel.disabled=false;}
        };
        close();details.append(edit,form);
      }
    }
  };
  if(row.admin_key) return await unlock();
  editor.append(button('Buka transaksi',unlock));
  if(previous)editor.append(button('Gunakan kunci pemulihan lagi',()=>{localStorage.removeItem(storageKey);return openStore(store,editor,self);}));
}

