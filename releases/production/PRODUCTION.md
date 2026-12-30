# Menayangkan WarungPintar

Frontend ditujukan ke `https://warungpintar-jjd1.onrender.com`. Domain tersebut merupakan web service Render yang mengikuti branch `main` pada `munggar/WarungPintar`. Backend Supabase `vlfnwihjduzbfugyemjx` sudah aktif dan skema aplikasi sudah terpasang.

## Frontend

1. Render memakai repositori `munggar/WarungPintar` branch `main` sebagai Web Service.
2. Gunakan `npm ci && npm run build` untuk memasang dependensi dan membuat `dist-production`. Jalankan `npm start` dan gunakan `/health` untuk pemeriksaan kesehatan. Build produksi mengambil frontend dari direktori `releases/production`.
3. Server menerapkan header berikut secara langsung. Gunakan konfigurasi yang sama bila frontend dipindah ke Static Site. [Panduan header Render](https://render.com/docs/static-site-headers)

| Path | Header | Nilai |
| --- | --- | --- |
| `/*` | `X-Content-Type-Options` | `nosniff` |
| `/*` | `X-Frame-Options` | `DENY` |
| `/*` | `Referrer-Policy` | `no-referrer` |
| `/*` | `Permissions-Policy` | `camera=(self), microphone=(), geolocation=()` |
| `/*` | `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://vlfnwihjduzbfugyemjx.supabase.co; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` |
| `/sw.js` | `Cache-Control` | `no-cache` |

## Supabase

Migrasi database untuk proyek Supabase baru ada di `releases/production/supabase/migrations/`. Riwayat Supabase sebelum migrasi proyek tetap tersimpan di `supabase/` pada root repositori. Frontend produksi memakai publishable key di `releases/production/js/config.js`.

Aktifkan konfirmasi email dan atur **Site URL** ke `https://warungpintar-jjd1.onrender.com` di [URL Configuration](https://supabase.com/dashboard/project/vlfnwihjduzbfugyemjx/auth/url-configuration). Izinkan `https://warungpintar-jjd1.onrender.com/` dan `https://warungpintar-jjd1.onrender.com/index.html` sebagai redirect karena PWA terpasang dapat dibuka dari kedua alamat. Untuk pengembangan lokal, tambahkan `http://localhost:8080/` dan lakukan pengujian undangan di origin yang diizinkan pada deployment fungsi. [Dokumentasi redirect Auth](https://supabase.com/docs/guides/auth/redirect-urls)

**Pengiriman email wajib dikonfigurasi di proyek Supabase sebelum pendaftaran, pemulihan kata sandi, atau undangan dapat mengirim email ke pengguna:**

1. Di Supabase Dashboard, buka **Authentication → SMTP Settings**, aktifkan SMTP khusus, lalu masukkan host, port, nama pengguna, kata sandi, alamat pengirim, dan nama pengirim dari penyedia email SMTP Anda. Gunakan kredensial produksi yang valid; jangan masukkan kata sandi SMTP atau service-role key ke repositori maupun frontend. [Panduan SMTP Supabase](https://supabase.com/docs/guides/auth/auth-smtp)
2. Buka **Authentication → Email Templates** dan pasang isi berkas `releases/production/supabase/templates/confirmation.html` untuk **Confirm signup**, `releases/production/supabase/templates/recovery.html` untuk **Reset password**, serta `releases/production/supabase/templates/invite.html` untuk **Invite user**. Templat-templat tersebut menggunakan `{{ .ConfirmationURL }}`.
3. Pastikan domain pengirim telah diverifikasi di penyedia SMTP. Uji pendaftaran, pemulihan kata sandi, dan undangan menggunakan alamat email yang dapat diakses; periksa log pengiriman penyedia bila pesan tidak tiba.

Empat Edge Functions sudah aktif. `invite-assistant` dan `assistant-access` memeriksa sesi dan keanggotaan pemilik di server. `register-owner` serta `reset-password` mengembalikan HTTP 410 untuk klien lama. Jika domain berubah, perbarui origin fungsi, `APP_URL` jika digunakan, dan URL konfigurasi Auth secara bersamaan.

Sebelum digunakan pelanggan, lakukan satu siklus pendaftaran pemilik, verifikasi email, login, pemulihan password, undangan asisten, dan pencabutan akses dengan akun uji. Periksa upload serta unduh QRIS privat, transaksi penjualan dan kasbon, dan konflik sinkronisasi dua perangkat. Hasil uji otomatis dan database dirangkum di [SECURITY_AUDIT.md](SECURITY_AUDIT.md).
