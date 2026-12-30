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
  document.querySelector('#role').replaceChildren(button('Keluar',async()=>{await logout();location.reload();}));
  view.textContent='Memuat akun…';
  const {users,stores,invites,self}=await adminRequest({action:'list'});
  const panel=element('section'); panel.className='card';
  view.replaceChildren(panel);
  const change=async(action,id,warning)=>{
    if(!confirm(warning)) return;
    await adminRequest({action,id}); await showAdmin();
  };
  panel.append(element('h2','Akun dan anggota'));
  for (const u of users) {
    const row=element('p'); panel.append(row);
    row.append(element('strong',u.email),element('span',' · '+[u.store,u.role,u.disabled?'Nonaktif':'Aktif'].filter(Boolean).join(' · ')));
    if(u.id===self) continue;
    row.append(button(u.disabled?'Aktifkan':'Nonaktifkan',()=>change(u.disabled?'enable':'disable',u.id,'Ubah akses login '+u.email+'?')));
    if(u.role==='assistant') row.append(button('Lepas anggota',()=>change('remove',u.id,'Lepas '+u.email+' dari toko?')));
    row.append(button('Hapus akun',()=>change('delete',u.id,'Hapus permanen '+u.email+'? Jika akun ini pemilik, toko dan data terkait juga akan terhapus.')));
  }
  panel.append(element('h2','Undangan aktif'));
  for(const i of invites){ const row=element('p',i.email+' · '+i.store+' ');row.append(button('Cabut undangan',()=>change('revoke',i.id,'Cabut undangan '+i.email+'?')));panel.append(row); }
  panel.append(element('h2','Transaksi toko'));
  const editor=element('section');
  for(const s of stores) panel.append(button(s.name,()=>openStore(s,editor,self)));
  panel.append(editor);
}
async function openStore(store,editor,self) {
  editor.replaceChildren(element('h3',store.name));
  const storageKey='wp-admin-envelope:'+self+':'+store.id;
  const previous=localStorage.getItem(storageKey);
  const recovery=secretField('Kunci pemulihan toko');
  const password=secretField('Frasa sandi admin untuk kunci toko di perangkat ini');
  if(!previous) editor.append(recovery.wrapper);
  editor.append(password.wrapper,button('Buka transaksi',async()=>{
    if(password.input.value.length<12) throw Error('Gunakan frasa sandi minimal 12 karakter.');
    const row=await adminRequest({action:'read',id:store.id});
    const key=previous?await openPasswordEnvelope(JSON.parse(previous),password.input.value):await openRecoveryEnvelope({salt:row.recovery_salt,iv:row.recovery_iv,wrapped:row.recovery_wrapped_key},recovery.input.value.trim());
    const data=await decryptJson(key,row);
    if(!previous) localStorage.setItem(storageKey,JSON.stringify(await makePasswordEnvelope(key,password.input.value)));
    password.input.value=''; recovery.input.value='';
    editor.replaceChildren(element('h3',store.name));
    for(const [table,title] of Object.entries({sales:'Penjualan',purchases:'Pembelian',expenses:'Pengeluaran',payments:'Pembayaran',debts:'Kasbon',withdrawals:'Penarikan'})){
      editor.append(element('h4',title));
      for(const record of data[table]||[]){
        const details=element('details'); details.append(element('summary',String(record.waktu||record.id)),element('pre',JSON.stringify(record,null,2)));
        details.append(button('Ubah catatan',async()=>{
          const note=prompt('Catatan transaksi',record.catatan||'');
          if(note===null)return;
          const next=structuredClone(data);
          next[table].find(r=>r.id===record.id).catatan=note;
          const encrypted=await encryptJson(key,next);
          const result=await adminRequest({action:'save',id:store.id,revision:Number(row.revision),...encrypted});
          row.revision=result.revision;record.catatan=note;
          details.querySelector('pre').textContent=JSON.stringify(record,null,2);
        }));editor.append(details);
      }
    }
  }));
  if(previous)editor.append(button('Gunakan kunci pemulihan lagi',()=>{localStorage.removeItem(storageKey);return openStore(store,editor,self);}));
}

