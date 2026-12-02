import { StudioBus } from './core-bus.js';
import { loadVendorESModule } from './vendor-loader.js';
import { AssetVault } from './media-loader.js';
import { StateStore } from './state-manager.js';

class AISegmenterEngine {
  constructor() {
    this.removeBgFn = null;
    this.isModelCached = false;
  }

  // 1. Smart Device & Network Switch: Pilih model optimal sesuai perangkat & sinyal
  selectOptimalModelTier() {
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    const ramGB = navigator.deviceMemory || (isMobile ? 4 : 8);
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const isSlowNet = conn
      ? conn.saveData || ['slow-2g', '2g', '3g'].includes(conn.effectiveType) || (conn.downlink && conn.downlink < 3)
      : false;

    // Gunakan 'small' (quantized 8-bit) untuk HP, RAM <= 4GB, atau jaringan seluler lambat
    if (isMobile || ramGB <= 4 || isSlowNet) {
      return 'small';
    }
    return 'medium';
  }

  async ensureModelLoaded(modelTier) {
    if (this.removeBgFn) return this.removeBgFn;

    const sizeHint = modelTier === 'small' ? '~12MB' : '~35MB';
    StudioBus.setScanOverlay(true, `Menyiapkan mesin AI lokal (${sizeHint} sekali unduh)...`, 12);
    const mod = await loadVendorESModule('imglyBg');
    const fn = mod.removeBackground || mod.default?.removeBackground || mod.default;
    if (typeof fn !== 'function') {
      throw new Error('Fungsi AI Segmenter tidak ditemukan pada modul.');
    }
    this.removeBgFn = fn;
    return fn;
  }

  // 2. Guided Edge Refinement + Color Decontamination (Kualitas setara model Large)
  refineMaskAndDecontaminate(sourceCanvas, maskCanvas, width, height) {
    const sCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const mCtx = maskCanvas.getContext('2d', { willReadFrequently: true });

    const srcImg = sCtx.getImageData(0, 0, width, height);
    const maskImg = mCtx.getImageData(0, 0, width, height);
    const src = srcImg.data;
    const dst = maskImg.data;

    // Salinan alpha mentah untuk pemindaian tetangga 3x3
    const rawAlpha = new Uint8ClampedArray(width * height);
    for (let i = 0, p = 0; i < dst.length; i += 4, p++) {
      rawAlpha[p] = dst[i];
    }

    let sourceModified = false;

    for (let y = 1; y < height - 1; y++) {
      const rowOffset = y * width;
      for (let x = 1; x < width - 1; x++) {
        const p = rowOffset + x;
        const a = rawAlpha[p];

        // Fokus hanya pada zona transisi tepi rambut/baju (alpha 10 - 245) agar super cepat
        if (a > 10 && a < 245) {
          const i = p * 4;
          const r = src[i];
          const g = src[i + 1];
          const b = src[i + 2];
          const lumCenter = 0.299 * r + 0.587 * g + 0.114 * b;

          // Hitung rata-rata alpha lokal dan cari piksel subjek solid terdekat (alpha >= 235)
          let sumAlpha = 0;
          let sumWeight = 0;
          let fgR = r;
          let fgG = g;
          let fgB = b;
          let bestFgAlpha = 0;

          for (let dy = -1; dy <= 1; dy++) {
            const nRow = (y + dy) * width;
            for (let dx = -1; dx <= 1; dx++) {
              const np = nRow + (x + dx);
              const ni = np * 4;
              const na = rawAlpha[np];

              const nLum = 0.299 * src[ni] + 0.587 * src[ni + 1] + 0.114 * src[ni + 2];
              const lumDiff = Math.abs(lumCenter - nLum);
              // Bobot tinggi jika warna piksel mirip dengan subjek (Edge-Aware Guided Filter)
              const weight = 1 / (1 + lumDiff * 0.18);

              sumAlpha += na * weight;
              sumWeight += weight;

              if (na > bestFgAlpha) {
                bestFgAlpha = na;
                fgR = src[ni];
                fgG = src[ni + 1];
                fgB = src[ni + 2];
              }
            }
          }

          // Penajaman kurva S ringan agar pinggiran tidak berkabut
          let refined = sumAlpha / sumWeight;
          const norm = refined / 255;
          const contrasted = norm < 0.5
            ? 2 * norm * norm
            : 1 - Math.pow(-2 * norm + 2, 2) / 2;
          const finalAlpha = Math.max(0, Math.min(255, Math.round((norm * 0.45 + contrasted * 0.55) * 255)));

          dst[i] = finalAlpha;
          dst[i + 1] = finalAlpha;
          dst[i + 2] = finalAlpha;
          dst[i + 3] = 255;

          // Color Decontamination: Bersihkan sisa warna latar lama di helai tepi semi-transparan
          if (finalAlpha > 20 && finalAlpha < 210 && bestFgAlpha >= 220) {
            const blend = 1 - finalAlpha / 255;
            src[i] = Math.round(r * (1 - blend * 0.65) + fgR * (blend * 0.65));
            src[i + 1] = Math.round(g * (1 - blend * 0.65) + fgG * (blend * 0.65));
            src[i + 2] = Math.round(b * (1 - blend * 0.65) + fgB * (blend * 0.65));
            sourceModified = true;
          }
        }
      }
    }

    mCtx.putImageData(maskImg, 0, 0);
    if (sourceModified) {
      sCtx.putImageData(srcImg, 0, 0);
    }
  }

  // Tier 1: AI Deep Learning WebAssembly (Adaptif + Edge Refinement)
  async runAISegmentation(layerId) {
    return StudioBus.withLock('ai_segment', async () => {
      const layer = StateStore.state.layers.find((l) => l.id === layerId) || StateStore.getSelectedLayer();
      if (!layer || !layer.mediaKey) {
        StudioBus.toast('Pilih lapisan foto terlebih dahulu.');
        return false;
      }

      const asset = AssetVault.getAsset(layer.mediaKey);
      if (!asset || !asset.sourceCanvas) return false;

      const preferredModel = this.selectOptimalModelTier();

      try {
        const removeBackground = await this.ensureModelLoaded(preferredModel);
        StudioBus.setScanOverlay(true, 'Memindai objek & memisahkan latar...', 35);

        // Gunakan JPEG berkualitas tinggi untuk input blob yang lebih ringan di memori worker
        const inputBlob = await new Promise((res) => asset.sourceCanvas.toBlob(res, 'image/jpeg', 0.94));

        const runInference = async (modelName) => {
          return removeBackground(inputBlob, {
            device: 'cpu',
            numThreads: 1, // Menghindari kebutuhan header COOP/COEP di GitHub Pages
            proxyToWorker: true,
            model: modelName,
            output: { format: 'image/png', type: 'foreground' },
            progress: (key, current, total) => {
              if (total > 0) {
                const pct = Math.min(92, Math.round((current / total) * 100));
                const label = key.includes('fetch')
                  ? `Mengunduh model AI ${modelName === 'small' ? 'Ringan' : 'HD'} (${pct}%)...`
                  : `Memotong latar belakang (${pct}%)...`;
                StudioBus.setScanOverlay(true, label, pct);
              }
            }
          });
        };

        let resultBlob;
        try {
          resultBlob = await runInference(preferredModel);
        } catch (primaryErr) {
          // Otomatis turun ke model 'small' jika 'medium' gagal/lambat di jaringan
          if (preferredModel !== 'small') {
            StudioBus.setScanOverlay(true, 'Beralih ke mode AI cepat...', 40);
            resultBlob = await runInference('small');
          } else {
            throw primaryErr;
          }
        }

        this.isModelCached = true;
        StudioBus.setScanOverlay(true, 'Menajamkan detail tepi & rambut...', 96);

        const url = URL.createObjectURL(resultBlob);
        try {
          const fgImg = await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = url;
          });

          // Ekstrak saluran Alpha hasil AI ke maskCanvas non-destruktif
          const tempCanvas = document.createElement('canvas');
          tempCanvas.width = asset.width;
          tempCanvas.height = asset.height;
          const tCtx = tempCanvas.getContext('2d', { willReadFrequently: true });
          tCtx.imageSmoothingEnabled = true;
          tCtx.imageSmoothingQuality = 'high';
          tCtx.drawImage(fgImg, 0, 0, asset.width, asset.height);

          const fgData = tCtx.getImageData(0, 0, asset.width, asset.height);
          const mCtx = asset.maskCanvas.getContext('2d', { willReadFrequently: true });
          const maskData = mCtx.createImageData(asset.width, asset.height);

          const src = fgData.data;
          const dst = maskData.data;
          for (let i = 0; i < src.length; i += 4) {
            const alpha = src[i + 3];
            dst[i] = alpha;
            dst[i + 1] = alpha;
            dst[i + 2] = alpha;
            dst[i + 3] = 255;
          }
          mCtx.putImageData(maskData, 0, 0);

          // Terapkan Guided Edge Refinement & Color Decontamination
          this.refineMaskAndDecontaminate(asset.sourceCanvas, asset.maskCanvas, asset.width, asset.height);
        } finally {
          URL.revokeObjectURL(url);
        }

        StateStore.snapshot();
        StudioBus.emit('MASK_UPDATED', { layerId: layer.id });
        StudioBus.toast('Latar belakang berhasil dihapus dengan tepi presisi!');
        return true;
      } catch (err) {
        console.warn('[AISegmenter] Beralih ke Mode Magic Wand Instan:', err);
        StudioBus.toast('Koneksi AI terhambat. Gunakan Magic Wand Instan (0 KB) untuk latar polos.');
        return false;
      } finally {
        StudioBus.setScanOverlay(false);
      }
    });
  }

  // Tier 2: Edge-Aware Magic Wand Flood-Fill (0 KB unduhan, instan untuk pas foto / latar polos)
  runMagicWandFloodFill(layerId, normX = 0.04, normY = 0.04, tolerance = 38) {
    const layer = StateStore.state.layers.find((l) => l.id === layerId) || StateStore.getSelectedLayer();
    if (!layer || !layer.mediaKey) return false;
    const asset = AssetVault.getAsset(layer.mediaKey);
    if (!asset) return false;

    const w = asset.width;
    const h = asset.height;
    const sx = Math.max(0, Math.min(w - 1, Math.round(normX * w)));
    const sy = Math.max(0, Math.min(h - 1, Math.round(normY * h)));

    const sCtx = asset.sourceCanvas.getContext('2d', { willReadFrequently: true });
    const mCtx = asset.maskCanvas.getContext('2d', { willReadFrequently: true });
    const imgData = sCtx.getImageData(0, 0, w, h).data;
    const maskImg = mCtx.getImageData(0, 0, w, h);
    const mask = maskImg.data;

    const startIdx = (sy * w + sx) * 4;
    const targetR = imgData[startIdx];
    const targetG = imgData[startIdx + 1];
    const targetB = imgData[startIdx + 2];
    const tolSq = tolerance * tolerance * 3;

    const visited = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    let ptr = 0;

    // Mulai dari titik klik maupun 4 sudut kanvas jika menggunakan nilai default
    const seeds = normX === 0.04 && normY === 0.04
      ? [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3]]
      : [[sx, sy]];

    for (const [px, py] of seeds) {
      const idx = py * w + px;
      if (!visited[idx]) {
        visited[idx] = 1;
        stack[ptr++] = idx;
      }
    }

    while (ptr > 0) {
      const curr = stack[--ptr];
      const cx = curr % w;
      const cy = (curr - cx) / w;
      const pIdx = curr * 4;

      const dr = imgData[pIdx] - targetR;
      const dg = imgData[pIdx + 1] - targetG;
      const db = imgData[pIdx + 2] - targetB;
      const distSq = dr * dr + dg * dg + db * db;

      if (distSq <= tolSq) {
        // Feathering halus di batas toleransi
        const featherAlpha = distSq > tolSq * 0.72
          ? Math.round(((distSq - tolSq * 0.72) / (tolSq * 0.28)) * 255)
          : 0;
        mask[pIdx] = featherAlpha;
        mask[pIdx + 1] = featherAlpha;
        mask[pIdx + 2] = featherAlpha;
        mask[pIdx + 3] = 255;

        if (cx > 0 && !visited[curr - 1]) { visited[curr - 1] = 1; stack[ptr++] = curr - 1; }
        if (cx < w - 1 && !visited[curr + 1]) { visited[curr + 1] = 1; stack[ptr++] = curr + 1; }
        if (cy > 0 && !visited[curr - w]) { visited[curr - w] = 1; stack[ptr++] = curr - w; }
        if (cy < h - 1 && !visited[curr + w]) { visited[curr + w] = 1; stack[ptr++] = curr + w; }
      }
    }

    mCtx.putImageData(maskImg, 0, 0);
    StateStore.snapshot();
    StudioBus.emit('MASK_UPDATED', { layerId: layer.id });
    StudioBus.toast('Potongan latar instan diterapkan.');
    return true;
  }

  // Tier 3: Magnetic Polygon / Lasso Cutout
  applyPolygonCutout(layerId, normPoints, keepInside = true) {
    if (!normPoints || normPoints.length < 3) return false;
    const layer = StateStore.state.layers.find((l) => l.id === layerId) || StateStore.getSelectedLayer();
    if (!layer || !layer.mediaKey) return false;
    const asset = AssetVault.getAsset(layer.mediaKey);
    if (!asset) return false;

    const w = asset.width;
    const h = asset.height;
    const mCtx = asset.maskCanvas.getContext('2d');

    mCtx.save();
    if (keepInside) {
      mCtx.fillStyle = '#000000';
      mCtx.fillRect(0, 0, w, h);
    }
    mCtx.beginPath();
    normPoints.forEach((pt, idx) => {
      const px = pt.x * w;
      const py = pt.y * h;
      if (idx === 0) mCtx.moveTo(px, py);
      else mCtx.lineTo(px, py);
    });
    mCtx.closePath();
    mCtx.fillStyle = keepInside ? '#ffffff' : '#000000';
    mCtx.fill();
    mCtx.restore();

    StateStore.snapshot();
    StudioBus.emit('MASK_UPDATED', { layerId: layer.id });
    StudioBus.toast('Area seleksi Lasso berhasil diterapkan.');
    return true;
  }

  resetMask(layerId) {
    const layer = StateStore.state.layers.find((l) => l.id === layerId) || StateStore.getSelectedLayer();
    if (!layer || !layer.mediaKey) return;
    const asset = AssetVault.getAsset(layer.mediaKey);
    if (!asset) return;
    const mCtx = asset.maskCanvas.getContext('2d');
    mCtx.fillStyle = '#ffffff';
    mCtx.fillRect(0, 0, asset.width, asset.height);
    StateStore.snapshot();
    StudioBus.emit('MASK_UPDATED', { layerId: layer.id });
    StudioBus.toast('Masker foto dipulihkan ke penuh.');
  }
}

export const AISegmenter = new AISegmenterEngine();
window.StudioCore.segmenter = AISegmenter;
