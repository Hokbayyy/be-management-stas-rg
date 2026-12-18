# Akumulasi lembur untuk bonus WFH

Gunakan autentikasi aplikasi dan prefix yang sudah dipakai klien, baik `/api/v1` maupun `/api`. Contoh berikut memakai data uji tanggal 18 Desember 2026 WIB. Respons dipersingkat.

## Pratinjau mahasiswa Magang aktif

Tampilkan pilihan akumulasi jika respons eligible memuat `manualOvertimeEnabled: true`. Kirim hanya tanggal mulai. Server menentukan pemilik dan tanggal akhir inklusif dari akun serta waktu WIB. Pratinjau memakai `Cache-Control: no-store` dan tidak memesan menit.

`GET /api/v1/wfh-quota-requests/eligible-sessions?overtimeFrom=2025-11-01`

```json
{
  "manualOvertimeEnabled": true,
  "overtimePreview": {
    "overtimeFrom": "2025-11-01",
    "overtimeThrough": "2026-12-18",
    "targetMonth": "2026-12",
    "minutesPerDay": 180,
    "totalMinutes": 200,
    "requestedDays": 1,
    "previewToken": "<token server>",
    "sessions": [
      {"attendanceDate": "2025-11-03", "minutes": 80},
      {"attendanceDate": "2026-12-17", "minutes": 120}
    ]
  }
}
```

Gunakan `overtimePreview.sessions` untuk saldo seluruh sesi hari kerja yang masih tersedia. Daftar `sessions` di tingkat teratas tetap untuk klaim per sesi dengan batas H+N dan bulan berjalan. Sesi yang sebagian menitnya terpakai hanya bisa diklaim lagi melalui akumulasi.

Jika saldo kosong, `sessions` dalam pratinjau bernilai `[]` dan `totalMinutes` bernilai 0. Nonaktifkan pengiriman jika `requestedDays` nol atau token kosong. Semua jenis pengajuan berstatus Menunggu dan Disetujui berbagi batas bonus bulan pengajuan.

## Pengajuan

`POST /api/v1/wfh-quota-requests`

Ganti token dan isi Base64 dengan hasil pratinjau serta bukti asli. Kolom `projectId`, `blockersNextSteps` dan `supportingLink` opsional. Jangan kirim ID absensi, ID mahasiswa, jam, jumlah hari atau daftar sesi.

```json
{
  "claimType": "overtime_history",
  "overtimeFrom": "2025-11-01",
  "previewToken": "<token server>",
  "projectName": "Lab",
  "urgencyCategory": "Lainnya",
  "workSummary": "Menjalankan pengujian integrasi",
  "deliverableOutput": "Laporan hasil pengujian",
  "evidenceDataUrl": "data:application/pdf;base64,<isi Base64>",
  "evidenceName": "laporan.pdf"
}
```

Respons HTTP 201 memuat alokasi aktual. Dari saldo 200 menit, pengajuan memakai 80 menit dari sesi pertama dan 100 dari sesi kedua. Sisa 20 menit tetap tersedia.

```json
{
  "item": {
    "id": "<id pengajuan>",
    "claimType": "overtime_history",
    "status": "Menunggu",
    "attendanceRecordId": null,
    "attendanceDate": null,
    "overtimeFrom": "2025-11-01",
    "overtimeThrough": "2026-12-18",
    "targetMonth": "2026-12",
    "requestedDays": 1,
    "overtimeHours": 3,
    "overtimeSessions": [
      {"attendanceDate": "2025-11-03", "minutes": 80},
      {"attendanceDate": "2026-12-17", "minutes": 100}
    ]
  }
}
```

Token berlaku lima menit. Untuk HTTP 409 dengan kode `STALE_OVERTIME_PREVIEW`, pertahankan isian pengguna, ambil ulang pratinjau, lalu minta pengguna memeriksa hasil terbaru sebelum mengirim ulang. Perubahan hari WIB, saldo, sesi atau aturan juga dapat membatalkan token.

## Daftar dan keputusan

- `GET /api/v1/wfh-quota-requests?claimType=overtime_history` menampilkan riwayat sesuai hak akses. Gunakan rentang tanggal dan `overtimeSessions` untuk detail.
- `DELETE /api/v1/wfh-quota-requests/:id` membatalkan pengajuan Menunggu milik sendiri dan mengembalikan menit.
- Admin atau operator memakai `PATCH /api/v1/wfh-quota-requests/:id/status` dengan `{"status":"Disetujui"}` atau `{"status":"Ditolak","reviewNote":"Bukti tidak lengkap"}`. Penolakan melepaskan menit dan menyimpan riwayat. Persetujuan memeriksa kembali batas dan menambah bonus sekali untuk bulan asal pengajuan, termasuk jika ditinjau bulan berikutnya.

## Migrasi dan pengujian

1. Cadangkan database dan periksa migrasi tertunda di staging. Pastikan tabel WFH dari 045 dan penyesuaian 047 sudah tersedia sebelum 049. Sertakan berkas SQL 049 dalam paket backend karena pemeriksaan skema saat aplikasi berjalan juga memakainya.
2. Jalankan `npm run db:migrate` pada database staging yang dituju. Perintah ini memproses semua migrasi tertunda. Perubahan tipe kolom dan constraint dapat mengunci tabel. Periksa log karena runner dapat melanjutkan setelah galat.
3. Verifikasi entri `049_wfh_overtime_history.sql` di `schema_migrations`, tabel `wfh_overtime_allocations`, constraint `wfh_claim_source_check`, dan data lama. Saat upgrade, constraint memakai `NOT VALID` agar data lama tetap utuh. Periksa baris historis sebelum validasi penuh.
4. Gunakan `JWT_SECRET` yang sama di seluruh instans. Hindari menjalankan versi lama dan baru bersamaan saat menerima klaim karena versi lama tidak memeriksa alokasi parsial. Rentang panjang dapat memperlama penguncian sesi saat pengajuan.

Untuk tes, arahkan `DATABASE_URL` ke PostgreSQL uji khusus bernama `stas_wfh_test`. Tes integrasi membuat dan menghapus skema acak di database tersebut. Gunakan Node.js 22 dan kunci uji terpisah.

```sh
NODE_ENV=test RUN_WFH_HISTORY_TESTS=true node --test test/wfhOvertimeHistory.integration.test.js test/wfhOvertimeHistory.test.js test/wfhQuotaRequests.test.js
```
