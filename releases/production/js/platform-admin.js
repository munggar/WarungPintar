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
    if(Array.isArray(value)) for(const item of value) cell.append(typeof item==='object' && item ? recordView(item):element('span',String(item)));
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
  const panel=element('section'); panel.className='card';
  view.replaceChildren(panel);
  const change=async(action,id,warning)=>{
    if(!confirm(warning)) return;
    await adminRequest({action,id}); await showAdmin();
  };
  panel.append(element('h2','Akun dan anggota'));
  for (const u of users) {
    const row=element('p'); panel.append(row);
    row.append(element('strong',u.email),element('span',' · '+[u.store,u.role==='owner'?'Pemilik':u.role==='assistant'?'Asisten':'',u.id===self?'Admin':u.disabled?'Nonaktif':!u.confirmed?'Menunggu aktivasi':'Aktif'].filter(Boolean).join(' · ')));
    if(u.id===self) continue;
    row.append(button(u.disabled?'Aktifkan':'Nonaktifkan',()=>change(u.disabled?'enable':'disable',u.id,'Ubah akses login '+u.email+'?')));
    if(u.role==='assistant') row.append(button('Lepas anggota',()=>change('remove',u.id,'Lepas '+u.email+' dari toko?')));
    row.append(button('Hapus akun',()=>change('delete',u.id,'Hapus permanen '+u.email+'? Jika akun ini pemilik, toko dan data terkait juga akan terhapus.')));
  }
  panel.append(element('h2','Undangan aktif'));
  if(!invites.length) panel.append(element('p','Belum ada undangan aktif.'));
  for(const i of invites){ const row=element('p',i.email+' · '+i.store+' ');row.append(button('Cabut undangan',()=>change('revoke',i.id,'Cabut undangan '+i.email+'?')));panel.append(row); }
  panel.append(element('h2','Transaksi toko'));
  const editor=element('section');
  for(const s of stores) panel.append(button(s.name,()=>openStore(s,editor,self)));
  panel.append(editor);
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
    for(const [table,title] of Object.entries({sales:'Penjualan',purchases:'Pembelian',expenses:'Pengeluaran',payments:'Pembayaran',debts:'Kasbon',withdrawals:'Penarikan'})){
      editor.append(element('h4',title));
      if (!data[table]?.length) editor.append(element('p','Belum ada transaksi.'));
      for(const record of data[table]||[]){
        const details=element('details'); details.append(element('summary',String(record.waktu ? new Date(record.waktu).toLocaleString('id-ID') : record.id)),recordView(record));
        details.append(button(['expenses','withdrawals'].includes(table)?'Ubah nominal dan catatan':'Ubah catatan',async()=>{
          const note=prompt('Catatan transaksi',record.catatan||'');
          if(note===null)return;
          const revision=Number(row.revision);
          const next=structuredClone(data);
          next[table].find(r=>r.id===record.id).catatan=note;
          const revised=next[table].find(r=>r.id===record.id);
          if(['expenses','withdrawals'].includes(table)){
            const input=prompt('Nominal rupiah',String(record.jumlah));
            if(input===null)return;
            const amount=Number(input);
            if(!Number.isSafeInteger(amount)||amount<=0)throw Error('Nominal harus berupa rupiah bulat positif.');
            revised.jumlah=amount;
          }
          const encrypted=await encryptJson(key,next);
          const result=await adminRequest({action:'save',id:store.id,revision,...encrypted});
          row.revision=result.revision;Object.assign(record,revised);
          details.querySelector('dl').replaceWith(recordView(record));
        }));editor.append(details);
      }
    }
  };
  if(row.admin_key) return await unlock();
  editor.append(button('Buka transaksi',unlock));
  if(previous)editor.append(button('Gunakan kunci pemulihan lagi',()=>{localStorage.removeItem(storageKey);return openStore(store,editor,self);}));
}

