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

Aktifkan **Confirm email** pada provider Email dan jangan menonaktifkannya untuk rilis production. Dengan pengaturan ini, pendaftaran tidak membuat sesi login sampai pengguna mengonfirmasi alamat email. Setelah daftar, aplikasi mengarahkan pengguna kembali ke halaman login; tautan dari email juga kembali ke halaman login dengan pesan bahwa email sudah dikonfirmasi. Jika login ditolak dengan `email_not_confirmed`, pengguna dapat meminta email konfirmasi dikirim ulang dari halaman tersebut.

Atur **Site URL** ke `https://warungpintar-jjd1.onrender.com` di [URL Configuration](https://supabase.com/dashboard/project/vlfnwihjduzbfugyemjx/auth/url-configuration). Izinkan `https://warungpintar-jjd1.onrender.com/` dan `https://warungpintar-jjd1.onrender.com/index.html` sebagai redirect karena PWA terpasang dapat dibuka dari kedua alamat. Untuk pengembangan lokal, tambahkan `http://localhost:8080/` dan lakukan pengujian undangan di origin yang diizinkan pada deployment fungsi. [Dokumentasi redirect Auth](https://supabase.com/docs/guides/auth/redirect-urls)

**Pengiriman email wajib dikonfigurasi di proyek Supabase sebelum pendaftaran, pemulihan kata sandi, atau undangan dapat mengirim email ke pengguna:**

1. Di Supabase Dashboard, buka **Authentication → SMTP Settings**, aktifkan SMTP khusus, lalu masukkan host, port, nama pengguna, kata sandi, alamat pengirim, dan nama pengirim dari penyedia email SMTP Anda. Gunakan kredensial produksi yang valid; jangan masukkan kata sandi SMTP atau service-role key ke repositori maupun frontend. [Panduan SMTP Supabase](https://supabase.com/docs/guides/auth/auth-smtp)
2. Buka **Authentication → Email Templates** dan pasang isi berkas `releases/production/supabase/templates/confirmation.html` untuk **Confirm signup**, `releases/production/supabase/templates/recovery.html` untuk **Reset password**, serta `releases/production/supabase/templates/invite.html` untuk **Invite user**. Templat-templat tersebut menggunakan `{{ .ConfirmationURL }}`.
3. Pastikan identitas pengirim telah diverifikasi oleh penyedia SMTP. Template konfirmasi production dibuat ringkas, tanpa gambar eksternal dan tanpa materi promosi. Setelah memperbarui `releases/production/supabase/templates/confirmation.html`, salin juga HTML-nya ke **Authentication → Email Templates → Confirm signup** di Dashboard Supabase; perubahan file di GitHub tidak otomatis mengubah template yang tersimpan di Dashboard.
4. Untuk mengurangi kemungkinan email masuk Spam, gunakan domain pengirim milik sendiri (misalnya `auth.domain-anda.id`) pada layanan email transaksional seperti Resend, Brevo, atau Postmark. Verifikasi domain di penyedia, pasang record SPF dan DKIM persis seperti yang mereka berikan, lalu publikasikan DMARC dengan kebijakan awal `p=none` sambil memantau laporan sebelum menaikkan kebijakan. Pastikan alamat From cocok dengan domain yang diverifikasi dan nonaktifkan link tracking yang dapat mengubah URL konfirmasi.
5. Jika tetap memakai akun Gmail `@gmail.com` sebagai pengirim, DNS SPF/DKIM/DMARC untuk domain Gmail tidak dapat Anda ubah sendiri. Gunakan alamat From dan username SMTP Gmail yang sama. Untuk pesan yang sudah masuk Spam, penerima dapat memilih **Laporkan bukan spam**; tindakan ini membantu Gmail mempelajari preferensi penerima, tetapi tidak menjamin semua pesan berikutnya masuk Inbox.
6. Uji pendaftaran, kirim ulang konfirmasi, pemulihan kata sandi, dan undangan menggunakan alamat email yang dapat diakses. Periksa Inbox, Spam, Promosi, Auth Logs Supabase, dan log penyedia SMTP bila pesan tidak tiba. Tidak ada perubahan source code yang dapat menjamin penempatan Inbox karena keputusan spam juga dibuat oleh penyedia email penerima.

Empat Edge Functions sudah aktif. `invite-assistant` dan `assistant-access` memeriksa sesi dan keanggotaan pemilik di server. `register-owner` serta `reset-password` mengembalikan HTTP 410 untuk klien lama. Jika domain berubah, perbarui origin fungsi, `APP_URL` jika digunakan, dan URL konfigurasi Auth secara bersamaan.

Sebelum digunakan pelanggan, lakukan satu siklus pendaftaran pemilik, verifikasi email, login, pemulihan password, undangan asisten, dan pencabutan akses dengan akun uji. Periksa koneksi merchant milik toko, transaksi penjualan dan kasbon, dan konflik sinkronisasi dua perangkat. Hasil uji otomatis dan database dirangkum di [SECURITY_AUDIT.md](SECURITY_AUDIT.md).

## QRIS dinamis di kasir

Kasir memilih QRIS lalu **Buat tagihan QRIS**. Nominal pada QR berasal dari total penjualan dalam rupiah. Pelanggan dapat memindai atau mengunduh QR. Stok dicadangkan setelah kode berhasil diterbitkan. Tagihan masuk laporan setelah Midtrans mengonfirmasi pembayaran. Jika Midtrans melaporkan kedaluwarsa, ditolak, atau dibatalkan, aplikasi mengembalikan stok saat data toko dibuka. Tagihan statis yang dibuat sebelum pembaruan tetap dapat diselesaikan di daftar transaksi tertunda.

### Aktivasi oleh pemilik toko

1. Daftar atau masuk ke akun pemilik WarungPintar.
2. Gunakan akun merchant Midtrans milik toko yang sudah mengaktifkan QRIS Core API Production dan mengatur rekening pencairan di Midtrans.
3. Di WarungPintar buka **Menu → Pengaturan → QRIS dinamis → Hubungkan Midtrans**. Masukkan **Server Key** dengan izin baca/tulis Core API dan **Signature Secret Key** dari **Midtrans Production → Settings → Access Keys → Payment**. Pengaturan ini juga dapat digunakan untuk memperbarui kunci.
4. Di kasir pilih barang, **QRIS → Buat tagihan QRIS**. Setiap tagihan menggunakan koneksi merchant toko tersebut. Bukti pelunasan berasal dari pemeriksaan status Midtrans. [Access Keys Midtrans](https://docs.midtrans.com/docs/access-keys)

### Deployment backend oleh pengelola

1. Jalankan dari `releases/production`. Di Supabase CLI v3, cek rencana dengan `supabase db push --remote=vlfnwihjduzbfugyemjx --dry-run --skip-vault --workdir .` lalu terapkan dengan mengganti `--dry-run` menjadi `--yes`. Migrasi QRIS membuat ledger tagihan dan tabel privat yang mengaitkan setiap toko dengan kredensial terenkripsi di Supabase Vault.
2. Deploy dengan `supabase functions deploy qris-invoice --remote=vlfnwihjduzbfugyemjx --workdir . --use-api --yes`. Fungsi memakai koneksi database bawaan Supabase. Hanya pemilik yang boleh menyimpan kunci toko. Kasir dapat membuat tagihan dengan akun anggota toko.
3. Konfigurasi lama `QRIS_MERCHANTS_JSON` tetap diperlukan untuk tagihan lama yang memakai konfigurasi tersebut. Akun baru mengatur koneksinya sendiri di WarungPintar. Setiap tagihan baru terikat ke versi koneksi saat diterbitkan.
4. Setiap charge menyertakan `X-Append-Notification` ke `https://vlfnwihjduzbfugyemjx.supabase.co/functions/v1/qris-invoice/notification`. Periksa pengiriman ke URL ini pada riwayat notifikasi Midtrans. Alamat notifikasi merchant untuk aplikasi lain tetap berlaku.
5. Uji tagihan dengan dua transaksi bernominal sama. Bayar salah satunya dan cek bahwa hanya struk terkait menjadi lunas. Biarkan yang lain kedaluwarsa untuk memeriksa pengembalian stok. Tutup dan buka kembali kasir untuk memeriksa pemulihan status.

Webhook mencatat status server meskipun kasir ditutup. Saat aplikasi daring dan data toko terbuka, aplikasi mencocokkan ledger dengan penjualan terenkripsi. Jika webhook terlambat, backend juga memeriksa status langsung ke Midtrans. Gangguan jaringan membiarkan tagihan tertunda.

Referensi integrasi tersedia dalam [panduan QRIS Midtrans](https://docs.midtrans.com/docs/gopay-qris-pos-integration) dan [panduan notifikasi](https://docs.midtrans.com/docs/https-notification-webhooks).
