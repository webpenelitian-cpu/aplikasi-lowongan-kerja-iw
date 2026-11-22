/* global pdfjsLib, mammoth */ // pustaka pdf.js dan mammoth, dimuat dinamis sebelum dipakai
// Membaca teks dari file CV di browser. Dipakai portal pelamar dan aplikasi HR.
(function (root) {
  'use strict';
  const MAX_SIZE = 15 * 1024 * 1024;
  const MAX_TEKS = 100000; // sama dengan batas cvText di portal.js dan firestore.rules
  const MAX_ISI_DOCX = 50 * 1024 * 1024; // total isi DOCX setelah diekstrak
  const MAX_ENTRI_ZIP = 10000; // DOCX wajar hanya puluhan entri
  const WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const WORKER_SHA384 = 'SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2';
  let workerBlob = null;

  // Worker melihat isi CV, jadi keasliannya diperiksa sebelum dijalankan (atribut integrity tidak berlaku untuk worker).
  async function verifiedWorker() {
    if (workerBlob) return workerBlob;
    const buf = await (await fetch(WORKER_URL)).arrayBuffer();
    const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-384', buf))));
    if (hash !== WORKER_SHA384) throw new Error('Pembaca PDF gagal diverifikasi. Muat ulang halaman atau gunakan file DOCX.');
    workerBlob = URL.createObjectURL(new Blob([buf], { type: 'text/javascript' }));
    return workerBlob;
  }

  // Pustaka pembaca (lebih dari 900 KB) baru diunduh saat ada file yang dibaca, bukan untuk setiap pengunjung.
  // Versi offline memakai salinan lokal di folder vendor (hash-nya diperiksa saat paket dibuat).
  const LOKAL = typeof root.BACA_CV_LOKAL === 'string' ? root.BACA_CV_LOKAL : '';
  const LIB = {
    pdf: { url: LOKAL ? `${LOKAL}pdf.min.js` : 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js', sri: 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e', nama: 'pdfjsLib' },
    docx: { url: LOKAL ? `${LOKAL}mammoth.browser.min.js` : 'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.13.0/mammoth.browser.min.js', sri: 'sha384-8NWE3bZDrmRI4IePMoQaEoLhAQ1MmRMJkdNgnGiHRFanTqsFKr0TmK6aSZvFJ/PO', nama: 'mammoth' },
    // Dimuat di halaman sehingga pdf.js berjalan tanpa Web Worker, yang diblokir browser untuk file lokal.
    worker: { url: `${LOKAL}pdf.worker.min.js`, nama: 'pdfjsWorker' },
  };
  function muat(lib) {
    if (root[lib.nama]) return Promise.resolve();
    if (!lib.janji) {
      lib.janji = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = lib.url;
        if (!LOKAL) { s.integrity = lib.sri; s.crossOrigin = 'anonymous'; }
        s.onload = resolve;
        s.onerror = () => { lib.janji = null; reject(new Error('Pembaca file gagal dimuat. Periksa koneksi internet lalu coba lagi.')); };
        document.head.appendChild(s);
      });
    }
    return lib.janji;
  }

  const MIN_FONT = 4;
  const MAX_PAGES = 30;

  function linesOf(items) {
    const lines = [];
    items.forEach(i => {
      let line = lines.find(ln => Math.abs(ln.y - i.y) < 3);
      if (!line) { line = { y: i.y, parts: [] }; lines.push(line); }
      line.parts.push(i);
    });
    lines.sort((a, b) => b.y - a.y);
    return lines.map(ln => {
      ln.parts.sort((a, b) => a.x - b.x);
      return ln.parts.reduce((acc, p, idx) => {
        const prev = ln.parts[idx - 1];
        const gap = prev && p.x - prev.end > 1 && !/\s$/.test(acc) && !/^\s/.test(p.s);
        return acc + (gap ? ' ' : '') + p.s;
      }, '');
    }).join('\n');
  }

  const BIN_KOLOM = 4;
  // Jumlah potongan teks yang melintasi tiap pita selebar BIN_KOLOM.
  function histogramKolom(items, width) {
    const bins = new Array(Math.ceil(width / BIN_KOLOM)).fill(0);
    items.forEach(i => {
      for (let b = Math.floor(i.x / BIN_KOLOM); b <= Math.floor(i.end / BIN_KOLOM) && b < bins.length; b++) if (b >= 0) bins[b]++;
    });
    return bins;
  }

  // Rentang pita berurutan terpanjang yang dilintasi paling banyak `limit` potongan: [awal, akhir] atau null.
  function celahTerlebar(bins, from, to, limit) {
    let best = null, start = null;
    for (let b = from; b <= to; b++) {
      if (bins[b] <= limit) { if (start === null) start = b; continue; }
      if (start !== null && (!best || b - start > best[1] - best[0])) best = [start, b];
      start = null;
    }
    return best;
  }

  // Mencari celah vertikal di tengah halaman. Boleh dilintasi sedikit baris lebar seperti nama atau judul.
  function findGutter(items, width) {
    if (items.length < 16) return null;
    const limit = Math.max(2, items.length * 0.08);
    const best = celahTerlebar(histogramKolom(items, width), Math.floor(width * 0.2 / BIN_KOLOM), Math.ceil(width * 0.8 / BIN_KOLOM), limit);
    if (!best || (best[1] - best[0]) * BIN_KOLOM < 12) return null;
    const g = (best[0] + best[1]) / 2 * BIN_KOLOM;
    const left = new Set(items.filter(i => i.end <= g).map(i => Math.round(i.y)));
    const right = new Set(items.filter(i => i.x >= g).map(i => Math.round(i.y)));
    return left.size >= 8 && right.size >= 8 ? g : null;
  }

  async function pdfText(file) {
    await muat(LIB.pdf);
    if (LOKAL) await muat(LIB.worker);
    else pdfjsLib.GlobalWorkerOptions.workerSrc = await verifiedWorker();
    // isEvalSupported dimatikan untuk menutup CVE-2024-4367; PDF yang sangat panjang dibatasi.
    const tugas = pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false });
    // Dokumen selalu ditutup, juga saat PDF rusak, agar memori dan worker pdf.js tidak menumpuk saat unggah massal.
    try {
      return await isiPdf(await tugas.promise);
    } finally {
      await tugas.destroy().catch(() => {});
    }
  }

  async function isiPdf(doc) {
    const pages = [];
    for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      // Teks sangat kecil tidak terbaca manusia, jadi tidak ikut dinilai (trik menyisipkan kata kunci).
      const items = content.items.filter(i => i.str && i.str.trim() && Math.abs(i.transform[3]) >= MIN_FONT)
        .map(i => ({ y: i.transform[5], x: i.transform[4], s: i.str, end: i.transform[4] + (i.width || 0) }));
      const gutter = findGutter(items, page.getViewport({ scale: 1 }).width);
      if (gutter === null) { pages.push(linesOf(items)); continue; }
      // CV dua kolom: baca baris lebar di atas, lalu kolom kiri sampai habis, baru kolom kanan.
      const cross = items.filter(i => i.x < gutter && i.end > gutter);
      pages.push([cross, items.filter(i => i.end <= gutter), items.filter(i => i.x >= gutter)].map(linesOf).filter(Boolean).join('\n'));
    }
    return pages.join('\n');
  }

  // Posisi EOCD (dicari dari akhir berkas, seperti JSZip); -1 bila tidak ada.
  function cariEocd(v, panjang) {
    let i = panjang - 22;
    while (i >= 0 && v.getUint32(i, true) !== 0x06054b50) i--;
    return i;
  }

  // EOCD satu disk tanpa ZIP64: nomor disk 0 dan jumlah entri sama dengan hasil penelusuran. Nilai 0xFFFF di field mana pun
  // membuat JSZip beralih ke record ZIP64 yang bisa menunjuk central directory lain.
  const eocdBiasa = (v, i, n) => !v.getUint16(i + 4, true) && !v.getUint16(i + 6, true) && v.getUint16(i + 8, true) === n && v.getUint16(i + 10, true) === n;

  // Entri zip dari central directory (APPNOTE.TXT 4.3.12/4.3.16), ditelusuri lewat tanda tangan seperti JSZip,
  // bukan lewat jumlah entri di EOCD yang bisa dipalsukan. Central directory wajib berakhir tepat di EOCD: bila tidak,
  // JSZip menggeser semua offset ("extra bytes") dan akan membaca isi yang berbeda dari yang kita ukur.
  // null bila tidak terbaca (ZIP64, offset meleset, data sisipan, terlalu banyak entri).
  function entriZip(buf) {
    const v = new DataView(buf), i = cariEocd(v, buf.byteLength);
    if (i < 0) return null;
    let p = v.getUint32(i + 16, true);
    if (p + v.getUint32(i + 12, true) !== i) return null;
    const out = [];
    while (p + 46 <= i && v.getUint32(p, true) === 0x02014b50 && out.length < MAX_ENTRI_ZIP) {
      out.push({ metode: v.getUint16(p + 10, true), padat: v.getUint32(p + 20, true), lokal: v.getUint32(p + 42, true) });
      p += 46 + v.getUint16(p + 28, true) + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    return p === i && out.length && eocdBiasa(v, i, out.length) ? out : null;
  }

  // Jumlah byte hasil inflate, dihitung sambil mengalir dan dihentikan begitu melewati sisa batas (memori tetap kecil).
  // Aliran rusak (terpotong atau bersampah) menghasilkan null: pako di JSZip tetap mengeluarkan data untuk aliran seperti itu.
  async function ukuranInflate(data, sisa) {
    const r = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    let n = 0;
    try {
      for (;;) {
        const { done, value } = await r.read();
        if (done) return n;
        n += value.length;
        if (n > sisa) { r.cancel().catch(() => {}); return n; }
      }
    } catch { return null; }
  }

  // Awal data entri sesuai header lokal (30 + panjang nama + extra), atau -1 bila header lokal tidak cocok.
  function awalData(v, lokal, panjang) {
    if (lokal + 30 > panjang || v.getUint32(lokal, true) !== 0x04034b50) return -1;
    const awal = lokal + 30 + v.getUint16(lokal + 26, true) + v.getUint16(lokal + 28, true);
    return awal > panjang ? -1 : awal;
  }

  // Rentang data tiap entri, dicek dulu sebelum inflate apa pun: total data padat tidak boleh melebihi ukuran berkas
  // (entri tumpang tindih membuat inflate berulang atas data yang sama). null bila tidak sah.
  function rentangData(buf, entri) {
    const v = new DataView(buf), out = [];
    let padat = 0;
    for (const e of entri) {
      const awal = awalData(v, e.lokal, buf.byteLength);
      if (awal < 0) return null;
      const data = new Uint8Array(buf, awal, Math.min(e.padat, buf.byteLength - awal));
      padat += data.length;
      if (padat > buf.byteLength) return null;
      out.push([e.metode, data]);
    }
    return out;
  }

  // Total ukuran isi zip setelah diekstrak, diukur dengan mengekstrak sungguhan: ukuran di header bisa dipalsukan
  // dan JSZip tidak memakainya sebagai batas. null bila zip tidak terbaca atau rusak.
  async function ukuranIsiZip(buf) {
    const entri = entriZip(buf), rentang = entri && rentangData(buf, entri);
    if (!rentang) return null;
    let total = 0;
    for (const [metode, data] of rentang) {
      const n = metode === 8 ? await ukuranInflate(data, MAX_ISI_DOCX - total) : data.length;
      if (n === null) return null;
      total += n;
      if (total > MAX_ISI_DOCX) return total;
    }
    return total;
  }

  async function docxText(file) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Peramban ini belum bisa memeriksa DOCX dengan aman. Simpan CV sebagai PDF.');
    const buf = await file.arrayBuffer(), isi = await ukuranIsiZip(buf);
    if (isi === null) throw new Error('File DOCX rusak atau bukan DOCX.');
    if (isi > MAX_ISI_DOCX) throw new Error('Isi file DOCX terlalu besar setelah dibuka. Simpan ulang sebagai PDF.');
    await muat(LIB.docx);
    return (await mammoth.extractRawText({ arrayBuffer: buf })).value;
  }

  // Tanda tangan berkas: PDF memuat "%PDF-" di 1 KB pertama, DOCX adalah zip ("PK\x03\x04"). Dicek sebelum pustaka besar dimuat.
  async function cekTandaTangan(file, ext) {
    if (ext === 'txt') return;
    const b = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
    const ok = ext === 'docx' ? b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4 : new TextDecoder('latin1').decode(b).includes('%PDF-');
    if (!ok) throw new Error(ext === 'docx' ? 'File DOCX rusak atau bukan DOCX.' : 'File PDF rusak atau bukan PDF.');
  }

  const PEMBACA = { pdf: pdfText, docx: docxText, txt: f => f.text() };

  async function read(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (file.size > MAX_SIZE) throw new Error('Ukuran file lebih dari 15 MB.');
    if (ext === 'doc') throw new Error('Format .doc lama belum didukung. Simpan ulang sebagai .docx atau PDF.');
    const baca = Object.hasOwn(PEMBACA, ext) ? PEMBACA[ext] : null;
    if (!baca) throw new Error('Format file tidak didukung. Gunakan PDF, DOCX, atau TXT.');
    await cekTandaTangan(file, ext);
    // Teks dibatasi sama dengan portal dan aturan Firestore (cvText), agar dokumen lamaran tidak melewati batas.
    return String(await baca(file)).slice(0, MAX_TEKS);
  }

  function friendlyError(e) {
    if (e && e.name === 'PasswordException') return 'PDF dikunci dengan kata sandi.';
    if (e && e.name === 'InvalidPDFException') return 'File PDF rusak atau bukan PDF.';
    return (e && e.message) || 'File tidak bisa dibaca.';
  }

  root.BacaCV = { read, friendlyError };
})(window);
