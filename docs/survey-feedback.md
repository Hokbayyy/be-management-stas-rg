# Survey Feedback

Semua endpoint memakai sesi yang sudah ada dan prefix `/api/v1/surveys`. Respons daftar berupa array langsung. Gunakan `Cache-Control: private, no-store` untuk respons keluhan dan hindari penyimpanan isi keluhan dalam log klien.

## Builder dan pengisian

Tambahkan objek berikut ke `questions` saat membuat atau memperbarui survei.

```json
{"questionType":"FEEDBACK","title":"Apa keluhan Anda?","category":"FACILITY","isRequired":true}
```

Ambil ID pertanyaan dari `GET /:id/form`. Kirim seluruh jawaban sekali melalui `POST /:id/submit`. Contoh untuk survei dengan satu pertanyaan menggunakan ID ilustratif.

```json
{
  "answers": [
    {"questionId":"q1","answerText":"AC ruang riset rusak","answerOptions":[],"allowName":false}
  ]
}
```

- Keluhan dan balasan dibatasi 5.000 karakter. Jawaban opsional yang kosong setelah trim dilewati. Setiap keluhan dimulai dengan status PENDING, versi 1, dan nama tersembunyi.
- Minta izin nama per jawaban. Nilai bawaan dan nilai pada survei anonim selalu false. Izin hanya dapat diberikan saat pengiriman. Anonimitas survei tidak dapat dicabut setelah ada responden.
- Pengisian mengikuti tanggal WIB dan sasaran survei. Survei OPEN dengan kebijakan BLOCK_ACCESS tetap dapat diisi setelah tenggat untuk menyelesaikan kewajiban.
- Hasil umum menyertakan jumlah respons per pertanyaan FEEDBACK, termasuk nol. Kolom FEEDBACK di CSV tetap kosong. Enam tipe lama mengikuti alur sebelumnya.

## Daftar mahasiswa

- `GET /feedback?scope=mine` memuat seluruh keluhan sendiri, termasuk balasan privat.
- `GET /feedback?scope=published` memuat keluhan terbit sesuai sasaran survei, termasuk milik sendiri. Riwayat tetap tersedia setelah survei ditutup.

Contoh satu entri dalam array mahasiswa lain setelah moderasi.

```json
{
  "id":"1e2519cf-a7c4-460c-83e8-bbcb8a7a2eb0",
  "surveyTitle":"Evaluasi Lab",
  "questionTitle":"Apa keluhan Anda?",
  "text":"AC ruang riset rusak",
  "reply":"Teknisi dijadwalkan datang Senin.",
  "visibility":"PUBLISHED",
  "isMine":false,
  "showName":false,
  "displayName":null
}
```

## Moderasi

Operator atau admin mengambil `GET /:id/feedback` untuk memperoleh daftar dengan PENDING di awal. Gunakan ID keluhan dan versi terbaru dalam `PATCH /:id/feedback/:feedbackId`.

```json
{"version":1,"visibility":"PUBLISHED","showName":false,"reply":"Teknisi dijadwalkan datang Senin."}
```

PATCH mengembalikan satu objek dengan versi baru. Kirim hanya versi dan bidang yang diubah. Jika mendapat HTTP 409, ambil ulang daftar dan tinjau perubahan sebelum menyimpan kembali. Mengirim reply saja mempertahankan status. Gunakan null untuk menghapus balasan. HIDDEN mengembalikan showName ke false. Nama hanya dapat ditampilkan pada keluhan terbit dengan izin per jawaban di survei nonanonim.

Periksa isi keluhan dan balasan sebelum menerbitkan karena penulis dapat mengetik identitasnya di dalam teks bebas.

## Migrasi dan verifikasi

Cadangkan database dan periksa target serta migrasi tertunda sebelum menjalankan `npm run db:migrate` di staging. Pastikan migrasi 044 sudah diterapkan. Migrasi 050 menambahkan tabel dan indeks tanpa memindahkan jawaban lama. Sertakan file SQL 050 dalam paket server untuk pemeriksaan skema saat runtime.

```sql
SELECT filename, applied_at FROM schema_migrations
WHERE filename = '050_survey_feedback.sql';
SELECT to_regclass('lab_survey_feedback');
```

Untuk tes, arahkan DATABASE_URL ke database uji terisolasi bernama stas_survey_test. Tes membuat dan membersihkan skema sementara.

```sh
NODE_ENV=test RUN_SURVEY_FEEDBACK_TESTS=true node --test test/surveyFeedback.integration.test.js test/surveys.test.js
```
