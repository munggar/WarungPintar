# Audit WarungPintar · 30 Desember 2026

Audit mencakup kode JavaScript dan PWA, penyimpanan lokal, migrasi Supabase, akses data dan QRIS, fungsi server, dependensi, serta jalur pemulihan akun. Pemeriksaan dilakukan secara defensif pada workspace dan proyek Supabase `vlfnwihjduzbfugyemjx` melalui koneksi `codemu`.

| Temuan | Perbaikan dan verifikasi |
| --- | --- |
| Kunci pemulihan toko juga dapat mengubah password akun dan pendaftaran langsung mengonfirmasi email. | Buat akun dan pulihkan password dengan tautan Supabase Auth. Endpoint lama mengembalikan HTTP 410. Database menunggu email terverifikasi sebelum mengaitkan anggota. |
| Hak pembaruan tabel memungkinkan perubahan kolom kepemilikan melalui akses yang ditujukan untuk nama toko. | Batasi izin kolom `stores` ke nama. Uji live memastikan pemilik dapat mengganti nama dan perubahan kepemilikan ditolak. |
| Data dan metadata pemulihan membutuhkan batas akses yang berbeda. | RLS memisahkan toko dan envelope setiap pengguna. Hanya pemilik dapat menginisialisasi data dan mengganti metadata pemulihan. Fungsi pembantu RLS dipindahkan ke skema privat. |
| Pengelolaan asisten dan QRIS memerlukan validasi server. | Fungsi menguji identitas dan peran, membatasi origin dan ukuran permintaan. Pencabutan asisten dan penghapusan envelope dijalankan bersama. QRIS berada di bucket privat dengan kebijakan baca anggota dan tulis pemilik. |
| Sinkronisasi dapat menandai perubahan baru sebagai tersimpan atau menggantinya dengan unduhan lama. | Periksa generasi penyimpanan lokal dan revisi database. Simpan perubahan yang terjadi selama unggahan sebagai belum tersinkron. Kunci tab membatasi penulis aktif untuk satu origin. |
| Cadangan rusak dan kegagalan penyimpanan dapat merusak data aktif. | Validasi struktur cadangan, ID, nilai angka, serta gambar QRIS sebelum mengganti salinan lokal. Batalkan perubahan dalam memori jika penyimpanan gagal. |
| Pembatalan QRIS bersamaan dapat mengembalikan stok lebih dari sekali. | Validasi status terakhir dan perbarui stok dalam satu operasi lokal. Pisahkan QRIS tertunda atau batal dari indikator barang terjual. |
| Sesi proyek lama dapat tercampur dengan sesi baru. | Pisahkan metadata sesi, akses offline, serta revisi per proyek. Hanya satu permintaan refresh token berjalan pada satu waktu. |
| Service worker menyimpan respons gagal dan dapat mengirim HTML sebagai JavaScript. | Layani aset yang tersedia dalam satu versi cache. Build hanya menerbitkan aset publik dan server memberi tipe respons yang sesuai. |

Pengujian SQL live memakai data uji dengan rollback. Uji mencakup penolakan akses anonim, isolasi antar-toko, konfirmasi email untuk undangan, pembatasan perubahan kepemilikan, akses envelope per pengguna, pembatasan objek QRIS, otorisasi metadata pemulihan, dan revisi yang kedaluwarsa. Akun uji tidak tertinggal. Security Advisor melaporkan nol temuan pada tingkat warning dan critical setelah fungsi pembantu dipindahkan. Pemeriksaan browser lokal mengonfirmasi formulir masuk, pemulihan, masking kata sandi, dan penolakan tab kedua.

Build akhir lulus 47 tes otomatis. `npm audit` melaporkan nol kerentanan yang diketahui pada dependensi npm yang terpasang. Uji HTTP live mengonfirmasi Auth aktif dengan konfirmasi email, data toko menolak akses anonim, dan fungsi undangan serta pengelolaan asisten menolak panggilan tanpa sesi.

Asisten mempunyai akses pada salinan data bisnis bersama yang dibutuhkan untuk sinkronisasi. Pembatasan per menu berlaku di antarmuka. Bila asisten perlu dibatasi di level server untuk operasi seperti ekspor data, penghapusan, atau akses laporan, aplikasi memerlukan pemisahan data dan otorisasi per operasi. Pencabutan akses server berlaku untuk permintaan baru. Salinan yang sudah tersedia di perangkat asisten tetap dapat dibuka secara offline sesuai akses lokal perangkatnya.

Domain Render yang benar merespons HTTP 200. Sebelum rilis patch, versi live masih memanggil proyek Supabase lama. Pengiriman email, redirect Auth, dan alur akun melalui frontend yang dihosting masih memerlukan verifikasi. Konfirmasi QRIS saat ini dilakukan oleh kasir setelah mengecek aplikasi merchant atau mutasi.
