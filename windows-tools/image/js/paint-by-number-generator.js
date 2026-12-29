/*
 * RDroid Apps - Paint by Number Artwork Generator (Studio Pro Edition)
 * Edge-aware CIE Lab perceptual color quantization + connected-component region engine.
 * Generates PBNR v1 binary format fully compatible with Android RegionMapReader.kt.
 */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const MAX_PIXELS = 3_500_000;
  const MAX_HEIGHT = 1600;
  const MAX_REGIONS = 65535;
  const ID_PATTERN = /^[A-Za-z0-9_-]{1,60}$/;

  const state = {
    file: null,
    source: null,
    labels: null,
    regions: null,
    palette: null,
    regionCount: 0,
    width: 0,
    height: 0,
    view: 'number',
    zoom: 1.0,
    selectedColor: null,
    imageBlob: null,
    regionsBlob: null,
    paletteText: null
  };

  const setStatus = msg => {
    const el = $('pbnStatus');
    if (el) el.textContent = msg;
  };

  const setExportStatus = msg => {
    const el = $('pbnExportStatus');
    if (el) el.textContent = msg;
  };

  const setProgress = (pct, msg) => {
    const wrap = $('pbnProgress');
    const bar = $('pbnProgressBar');
    const txt = $('pbnProgressText');
    const pPct = $('pbnProgressPct');

    if (wrap && bar) {
      wrap.hidden = false;
      bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
      if (pPct) pPct.textContent = Math.round(pct) + '%';
      if (txt && msg) txt.textContent = msg;
    }
    if (msg) setStatus(msg);
  };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const yieldUI = () => new Promise(resolve => setTimeout(resolve, 10));

  const toHex = ([r, g, b]) =>
    '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('').toUpperCase();

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function bindSlidersAndPresets() {
    const bindings = [
      ['pbnColors', 'pbnColorValue', v => v],
      ['pbnMin', 'pbnMinValue', v => v],
      ['pbnQuality', 'pbnQualityValue', v => v + '%']
    ];

    for (const [inputId, outId, fmt] of bindings) {
      const input = $(inputId);
      const out = $(outId);
      if (!input || !out) continue;
      input.addEventListener('input', () => {
        out.textContent = fmt(input.value);
      });
    }

    // Presets
    document.querySelectorAll('.btn-preset').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.btn-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');

        const colors = btn.dataset.colors;
        const minArea = btn.dataset.min;
        const w = btn.dataset.width;

        if (colors) {
          $('pbnColors').value = colors;
          $('pbnColorValue').textContent = colors;
        }
        if (minArea) {
          $('pbnMin').value = minArea;
          $('pbnMinValue').textContent = minArea;
        }
        if (w) {
          $('pbnWidth').value = w;
        }
      });
    });
  }

  function resetExportButtons() {
    $('pbnDownload').disabled = true;
    $('pbnDownloadCatalog').disabled = true;
    setExportStatus('');
  }

  function setFile(file) {
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      setStatus('Please select a valid JPG, PNG, or WebP image.');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setStatus('Image file exceeds the 20 MB limit.');
      return;
    }

    state.file = file;
    state.source = null;
    state.labels = null;
    state.regions = null;
    state.palette = null;
    state.imageBlob = null;
    state.regionsBlob = null;
    state.paletteText = null;

    $('pbnFileName').textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
    $('pbnGenerate').disabled = false;
    $('pbnResults').hidden = true;
    resetExportButtons();
    setStatus('Image loaded! Click "Generate Artwork Assets" to begin processing.');
  }

  function bindDropZone() {
    const drop = $('pbnDrop');
    const fileInput = $('pbnFile');
    fileInput.addEventListener('change', e => setFile(e.target.files && e.target.files[0]));

    ['dragenter', 'dragover'].forEach(evt => {
      drop.addEventListener(evt, e => {
        e.preventDefault();
        drop.classList.add('dragging');
      });
    });

    ['dragleave', 'drop'].forEach(evt => {
      drop.addEventListener(evt, e => {
        e.preventDefault();
        drop.classList.remove('dragging');
      });
    });

    drop.addEventListener('drop', e => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      setFile(file);
    });
  }

  // CIE Lab Color conversions
  function rgbToLab(r, g, b) {
    const lin = v => {
      const n = v / 255;
      return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    const rl = lin(r), gl = lin(g), bl = lin(b);

    const x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047;
    const y = (rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750);
    const z = (rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041) / 1.08883;

    const f = v => (v > 0.0088564517 ? Math.cbrt(v) : 7.787037 * v + 16 / 116);
    const fx = f(x), fy = f(y), fz = f(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  function labDist2(a, b) {
    const dL = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
    return dL * dL + da * da + db * db;
  }

  function labToRgb(L, a, b) {
    const fy = (L + 16) / 116;
    const fx = a / 500 + fy;
    const fz = fy - b / 200;

    const fin = v => {
      const c = v * v * v;
      return c > 0.0088564517 ? c : (v - 16 / 116) / 7.787037;
    };

    const x = fin(fx) * 0.95047;
    const y = fin(fy);
    const z = fin(fz) * 1.08883;

    const rLin = x * 3.2404542 + y * -1.5371385 + z * -0.4985314;
    const gLin = x * -0.9692660 + y * 1.8760108 + z * 0.0415560;
    const bLin = x * 0.0556434 + y * -0.2040259 + z * 1.0572252;

    const enc = v => {
      const c = Math.max(0, v);
      const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      return Math.round(clamp(s * 255, 0, 255));
    };

    return [enc(rLin), enc(gLin), enc(bLin)];
  }

  function quantizeLab(rgba, k) {
    const pixelCount = rgba.length >> 2;
    const labFlat = new Float32Array(pixelCount * 3);

    for (let i = 0; i < pixelCount; i++) {
      const p = i << 2;
      const [L, a, b] = rgbToLab(rgba[p], rgba[p + 1], rgba[p + 2]);
      const base = i * 3;
      labFlat[base] = L;
      labFlat[base + 1] = a;
      labFlat[base + 2] = b;
    }

    const stride = Math.max(1, Math.floor(pixelCount / 24000));
    const samples = [];
    for (let i = 0; i < pixelCount; i += stride) {
      const base = i * 3;
      samples.push([labFlat[base], labFlat[base + 1], labFlat[base + 2]]);
    }

    const centers = [samples[Math.floor(samples.length / 2)].slice()];
    const step = Math.max(1, Math.floor(samples.length / 7000));
    while (centers.length < k) {
      let bestSample = samples[0];
      let bestDist = -1;
      for (let j = 0; j < samples.length; j += step) {
        const s = samples[j];
        let minDist = Infinity;
        for (const c of centers) {
          const d = labDist2(s, c);
          if (d < minDist) minDist = d;
        }
        if (minDist > bestDist) {
          bestDist = minDist;
          bestSample = s;
        }
      }
      centers.push(bestSample.slice());
    }

    for (let iter = 0; iter < 9; iter++) {
      const sums = Array.from({ length: k }, () => [0, 0, 0, 0]);
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        let bestIdx = 0, bestDist = Infinity;
        for (let c = 0; c < k; c++) {
          const d = labDist2(s, centers[c]);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = c;
          }
        }
        const sum = sums[bestIdx];
        sum[0] += s[0]; sum[1] += s[1]; sum[2] += s[2]; sum[3]++;
      }
      for (let c = 0; c < k; c++) {
        if (sums[c][3] > 0) {
          centers[c] = [sums[c][0] / sums[c][3], sums[c][1] / sums[c][3], sums[c][2] / sums[c][3]];
        }
      }
    }

    const q = new Uint8Array(pixelCount);
    const tmp = [0, 0, 0];
    for (let i = 0; i < pixelCount; i++) {
      const base = i * 3;
      tmp[0] = labFlat[base]; tmp[1] = labFlat[base + 1]; tmp[2] = labFlat[base + 2];
      let bestIdx = 0, bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        const d = labDist2(tmp, centers[c]);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = c;
        }
      }
      q[i] = bestIdx;
    }

    return { q, centers };
  }

  function connectedComponents(q, w, h) {
    const n = q.length;
    const labels = new Int32Array(n);
    const queue = new Int32Array(n);
    const sizes = [0];
    const colors = [0];
    let count = 0;

    for (let start = 0; start < n; start++) {
      if (labels[start] !== 0) continue;
      const id = ++count;
      const col = q[start];
      let head = 0, tail = 0;
      queue[tail++] = start;
      labels[start] = id;

      while (head < tail) {
        const p = queue[head++];
        const x = p % w;
        const y = (p / w) | 0;

        if (x > 0) {
          const a = p - 1;
          if (labels[a] === 0 && q[a] === col) { labels[a] = id; queue[tail++] = a; }
        }
        if (x + 1 < w) {
          const a = p + 1;
          if (labels[a] === 0 && q[a] === col) { labels[a] = id; queue[tail++] = a; }
        }
        if (y > 0) {
          const a = p - w;
          if (labels[a] === 0 && q[a] === col) { labels[a] = id; queue[tail++] = a; }
        }
        if (y + 1 < h) {
          const a = p + w;
          if (labels[a] === 0 && q[a] === col) { labels[a] = id; queue[tail++] = a; }
        }
      }
      sizes[id] = tail;
      colors[id] = col;
    }

    return { labels, count, sizes, colors };
  }

  function mergeSmallRegions(comp, w, h, minArea, centers) {
    let labels = comp.labels;
    let count = comp.count;
    let colors = comp.colors;
    let passes = 0;

    while (passes < 6) {
      const sizes = new Uint32Array(count + 1);
      const labSums = Array.from({ length: count + 1 }, () => [0, 0, 0]);
      for (let p = 0; p < labels.length; p++) {
        const id = labels[p];
        sizes[id]++;
        const c = centers[colors[id]];
        labSums[id][0] += c[0]; labSums[id][1] += c[1]; labSums[id][2] += c[2];
      }

      const adj = Array.from({ length: count + 1 }, () => new Map());
      const addEdge = (a, b) => {
        if (a === b) return;
        adj[a].set(b, (adj[a].get(b) || 0) + 1);
        adj[b].set(a, (adj[b].get(a) || 0) + 1);
      };

      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const p = row + x;
          const a = labels[p];
          if (x + 1 < w && labels[p + 1] !== a) addEdge(a, labels[p + 1]);
          if (y + 1 < h && labels[p + w] !== a) addEdge(a, labels[p + w]);
        }
      }

      const small = [];
      for (let id = 1; id <= count; id++) {
        if (sizes[id] > 0 && sizes[id] < minArea) small.push(id);
      }
      if (!small.length) break;
      small.sort((a, b) => sizes[a] - sizes[b]);

      const parent = new Int32Array(count + 1);
      for (let i = 1; i <= count; i++) parent[i] = i;
      const find = x => {
        let r = x;
        while (parent[r] !== r) r = parent[r];
        while (parent[x] !== x) {
          const nxt = parent[x];
          parent[x] = r;
          x = nxt;
        }
        return r;
      };

      let merged = 0;
      for (const id0 of small) {
        const id = find(id0);
        if (id !== id0) continue;
        let best = 0, bestScore = Infinity;
        const ca = [labSums[id][0] / sizes[id], labSums[id][1] / sizes[id], labSums[id][2] / sizes[id]];

        for (const [other0, edgeLen] of adj[id]) {
          const other = find(other0);
          if (other === id || sizes[other] === 0) continue;
          const cb = [labSums[other][0] / sizes[other], labSums[other][1] / sizes[other], labSums[other][2] / sizes[other]];
          const dist = Math.sqrt(labDist2(ca, cb));
          const score = dist / (1 + Math.log1p(edgeLen) * 1.8);
          if (score < bestScore) {
            bestScore = score;
            best = other;
          }
        }
        if (best) {
          parent[id] = best;
          merged++;
        }
      }
      if (!merged) break;

      const remap = new Map();
      const nextLabels = new Int32Array(labels.length);
      let nextCount = 0;
      for (let p = 0; p < labels.length; p++) {
        const root = find(labels[p]);
        let id = remap.get(root);
        if (!id) {
          id = ++nextCount;
          remap.set(root, id);
        }
        nextLabels[p] = id;
      }

      const nextColors = new Uint8Array(nextCount + 1);
      for (const [root, id] of remap) nextColors[id] = colors[root];
      labels = nextLabels;
      colors = nextColors;
      count = nextCount;
      passes++;
    }

    const remap = new Map();
    const out = new Uint32Array(labels.length);
    const finalColors = [0];
    const finalSizes = [0];
    let finalCount = 0;

    for (let p = 0; p < labels.length; p++) {
      const old = labels[p];
      let id = remap.get(old);
      if (!id) {
        id = ++finalCount;
        remap.set(old, id);
        finalColors[id] = colors[old];
        finalSizes[id] = 0;
      }
      out[p] = id;
      finalSizes[id]++;
    }

    return { labels: out, count: finalCount, colors: finalColors, sizes: finalSizes };
  }

  // Generate binary PBNR v1 file
  function makeRegionFile(labels, w, h, regionCount, regionColors) {
    const useShort = regionCount <= MAX_REGIONS;
    const bytesPer = useShort ? 2 : 4;
    const buffer = new ArrayBuffer(24 + regionCount * 8 + labels.length * bytesPer);
    const view = new DataView(buffer);
    let o = 0;

    view.setUint32(o, 0x50424e52, false); o += 4; // Magic: PBNR
    view.setUint32(o, 1, false); o += 4;          // Version: 1
    view.setUint32(o, w, false); o += 4;          // Width
    view.setUint32(o, h, false); o += 4;          // Height
    view.setUint32(o, regionCount, false); o += 4;// Region Count
    view.setUint32(o, useShort ? 1 : 2, false); o += 4; // FormatType

    // Region -> Color mapping
    for (let id = 1; id <= regionCount; id++) {
      view.setUint32(o, id, false); o += 4;
      view.setUint32(o, regionColors[id] + 1, false); o += 4;
    }

    // Pixels matrix
    for (let i = 0; i < labels.length; i++) {
      const lbl = labels[i];
      if (useShort) {
        view.setUint16(o, lbl, false); o += 2;
      } else {
        view.setUint32(o, lbl, false); o += 4;
      }
    }

    return new Blob([buffer], { type: 'application/octet-stream' });
  }

  // Draw preview canvas with Zoom support & color highlight
  function draw(viewMode) {
    if (!state.labels) return;
    const canvas = $('pbnCanvas');
    const ctx = canvas.getContext('2d');
    const w = state.width;
    const h = state.height;
    const n = w * h;

    canvas.width = w;
    canvas.height = h;

    const img = ctx.createImageData(w, h);
    const d = img.data;
    const selColor = state.selectedColor;

    for (let p = 0; p < n; p++) {
      const i = p * 4;
      const id = state.labels[p];
      const colorNum = state.regions.colors[id] + 1;
      const col = state.palette[colorNum - 1].rgb;

      if (viewMode === 'original') {
        d[i] = state.source[i];
        d[i + 1] = state.source[i + 1];
        d[i + 2] = state.source[i + 2];
      } else if (viewMode === 'color') {
        if (selColor !== null && colorNum !== selColor) {
          // Dim non-selected colors
          d[i] = Math.round(col[0] * 0.35 + 160);
          d[i + 1] = Math.round(col[1] * 0.35 + 160);
          d[i + 2] = Math.round(col[2] * 0.35 + 160);
        } else {
          d[i] = col[0];
          d[i + 1] = col[1];
          d[i + 2] = col[2];
        }
      } else {
        // Numbered view background
        if (selColor !== null && colorNum === selColor) {
          d[i] = 254;
          d[i + 1] = 243;
          d[i + 2] = 199; // Soft yellow highlight
        } else {
          d[i] = 255;
          d[i + 1] = 255;
          d[i + 2] = 255;
        }
      }
      d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);

    if (viewMode !== 'number') return;

    // Draw borders
    const bd = ctx.createImageData(w, h);
    const bdata = bd.data;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const id = state.labels[p];
        const isEdge =
          (x > 0 && state.labels[p - 1] !== id) ||
          (x + 1 < w && state.labels[p + 1] !== id) ||
          (y > 0 && state.labels[p - w] !== id) ||
          (y + 1 < h && state.labels[p + w] !== id);
        if (isEdge) {
          const i = p * 4;
          bdata[i] = 30;
          bdata[i + 1] = 41;
          bdata[i + 2] = 59;
          bdata[i + 3] = 255;
        }
      }
    }
    ctx.putImageData(bd, 0, 0);

    // Calculate region centroids for text placement
    const stats = Array.from({ length: state.regionCount + 1 }, () => ({
      sumX: 0, sumY: 0, count: 0, minX: w, minY: h, maxX: 0, maxY: 0
    }));

    for (let p = 0; p < n; p++) {
      const s = stats[state.labels[p]];
      const x = p % w;
      const y = (p / w) | 0;
      s.sumX += x;
      s.sumY += y;
      s.count++;
      if (x < s.minX) s.minX = x;
      if (x > s.maxX) s.maxX = x;
      if (y < s.minY) s.minY = y;
      if (y > s.maxY) s.maxY = y;
    }

    const minLabelArea = Math.max(80, Number($('pbnMin').value) * 0.5);
    ctx.fillStyle = '#0f172a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineJoin = 'round';

    for (let id = 1; id <= state.regionCount; id++) {
      const s = stats[id];
      if (!s || s.count < minLabelArea) continue;
      const cx = s.sumX / s.count;
      const cy = s.sumY / s.count;

      let bestIdx = -1;
      let bestDist = Infinity;
      const y0 = Math.max(0, Math.floor(cy) - 10);
      const y1 = Math.min(h - 1, Math.ceil(cy) + 10);
      const x0 = Math.max(0, Math.floor(cx) - 10);
      const x1 = Math.min(w - 1, Math.ceil(cx) + 10);

      for (let y = y0; y <= y1; y++) {
        const row = y * w;
        for (let x = x0; x <= x1; x++) {
          const p = row + x;
          if (state.labels[p] !== id) continue;
          const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
          if (d2 < bestDist) {
            bestDist = d2;
            bestIdx = p;
          }
        }
      }
      if (bestIdx < 0) continue;

      const x = bestIdx % w;
      const y = (bestIdx / w) | 0;
      const span = Math.min(s.maxX - s.minX + 1, s.maxY - s.minY + 1);
      const fontSize = clamp(Math.min(Math.sqrt(s.count) * 0.22, span * 0.55), 7, 14);
      const label = String(state.regions.colors[id] + 1);

      ctx.font = `800 ${fontSize.toFixed(1)}px system-ui, sans-serif`;
      ctx.lineWidth = 2.4;
      ctx.strokeText(label, x, y);
      ctx.fillText(label, x, y);
    }
  }

  function renderPalette() {
    const box = $('pbnPalette');
    box.innerHTML = '';
    $('paletteCount').textContent = state.palette.length;

    for (const item of state.palette) {
      const swatch = document.createElement('span');
      swatch.className = 'pbn-swatch';
      if (state.selectedColor === item.number) swatch.classList.add('active');

      const chip = document.createElement('i');
      chip.style.background = item.hex;

      swatch.append(chip, document.createTextNode(`#${item.number} ${item.hex}`));

      swatch.addEventListener('click', () => {
        if (state.selectedColor === item.number) {
          state.selectedColor = null;
          swatch.classList.remove('active');
        } else {
          state.selectedColor = item.number;
          document.querySelectorAll('.pbn-swatch').forEach(s => s.classList.remove('active'));
          swatch.classList.add('active');
        }
        draw(state.view);
      });

      box.append(swatch);
    }
  }

  function setupZoomControls() {
    const canvas = $('pbnCanvas');
    const zoomText = $('zoomLevel');

    const updateZoom = (newZoom) => {
      state.zoom = clamp(newZoom, 0.5, 3.0);
      canvas.style.transform = `scale(${state.zoom})`;
      canvas.style.transformOrigin = 'top center';
      if (zoomText) zoomText.textContent = `${Math.round(state.zoom * 100)}%`;
    };

    $('btnZoomIn').addEventListener('click', () => updateZoom(state.zoom + 0.25));
    $('btnZoomOut').addEventListener('click', () => updateZoom(state.zoom - 0.25));
    $('btnZoomReset').addEventListener('click', () => updateZoom(1.0));
  }

  function getValidatedArtworkId() {
    const id = $('pbnId').value.trim();
    if (!ID_PATTERN.test(id)) {
      throw new Error('Artwork ID must contain only letters, numbers, underscores or hyphens.');
    }
    return id;
  }

  async function generate() {
    if (!state.file) return;
    $('pbnGenerate').disabled = true;
    resetExportButtons();

    let objectUrl = '';
    try {
      const id = getValidatedArtworkId();
      const k = Number($('pbnColors').value);
      const minArea = Number($('pbnMin').value);
      const maxW = Number($('pbnWidth').value);
      const quality = Number($('pbnQuality').value) / 100;

      setProgress(5, 'Loading and scaling original image…');
      objectUrl = URL.createObjectURL(state.file);
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('Failed to load image file.'));
        img.src = objectUrl;
      });

      const scale = Math.min(1, maxW / img.naturalWidth, MAX_HEIGHT / img.naturalHeight);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));

      if (w * h > MAX_PIXELS) {
        throw new Error('Resized image pixel count exceeds maximum allowed limit.');
      }

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(objectUrl);
      objectUrl = '';

      const raw = ctx.getImageData(0, 0, w, h);
      state.source = new Uint8ClampedArray(raw.data);
      state.width = w;
      state.height = h;

      setProgress(20, 'Clustering colors in CIE Lab space…');
      await yieldUI();
      const quant = quantizeLab(raw.data, k);

      setProgress(50, 'Extracting contiguous shape regions…');
      await yieldUI();
      const components = connectedComponents(quant.q, w, h);

      setProgress(70, 'Merging small regions for optimal paintability…');
      await yieldUI();
      const regions = mergeSmallRegions(components, w, h, minArea, quant.centers);

      if (regions.count > MAX_REGIONS) {
        throw new Error(`Total regions (${regions.count}) exceed max limit 65,535. Increase minimum region area.`);
      }

      state.labels = regions.labels;
      state.regions = regions;
      state.regionCount = regions.count;
      state.selectedColor = null;

      state.palette = quant.centers.map((lab, idx) => {
        const rgb = labToRgb(lab[0], lab[1], lab[2]);
        return { number: idx + 1, hex: toHex(rgb), rgb };
      });

      state.paletteText = JSON.stringify({
        version: 1,
        colors: state.palette.map(p => ({ number: p.number, hex: p.hex }))
      }, null, 2);

      setProgress(88, 'Encoding WebP image and PBNR binary format…');
      await yieldUI();

      state.imageBlob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          blob => (blob ? resolve(blob) : reject(new Error('WebP encoding failed.'))),
          'image/webp',
          quality
        );
      });

      state.regionsBlob = makeRegionFile(state.labels, w, h, state.regionCount, regions.colors);

      $('pbnOutImage').textContent = `${id}.webp`;
      $('pbnOutPalette').textContent = `${id}.json`;
      $('pbnOutRegions').textContent = `${id}.regions`;

      // Build statistics UI
      const statsBox = $('pbnStats');
      statsBox.innerHTML = '';
      const smallest = regions.count > 0 ? Math.min(...regions.sizes.slice(1)) : 0;
      const statsData = [
        ['Resolution', `${w} × ${h} px`],
        ['Total Regions', state.regionCount.toLocaleString()],
        ['Palette Colors', state.palette.length],
        ['Paintable Pixels', (w * h).toLocaleString()],
        ['PBNR File Size', `${(state.regionsBlob.size / 1024).toFixed(1)} KB`],
        ['Min Region Size', `${smallest} px`]
      ];

      for (const [title, val] of statsData) {
        const card = document.createElement('div');
        card.className = 'pbn-stat-card';
        card.innerHTML = `<span class="title">${title}</span><span class="value">${val}</span>`;
        statsBox.append(card);
      }

      renderPalette();
      $('pbnResults').hidden = false;
      $('pbnDownload').disabled = false;
      $('pbnDownloadCatalog').disabled = false;

      state.view = 'number';
      syncTabs('number');
      draw('number');

      setProgress(100, 'Generation complete! Review preview and export files.');
      setTimeout(() => {
        $('pbnProgress').hidden = true;
      }, 1200);

    } catch (err) {
      console.error(err);
      setStatus('Generation failed: ' + err.message);
      $('pbnProgress').hidden = true;
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      $('pbnGenerate').disabled = false;
    }
  }

  function syncTabs(activeView) {
    document.querySelectorAll('.pbn-tabs button').forEach(btn => {
      const isActive = btn.dataset.view === activeView;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
  }

  async function buildCatalog() {
    const id = getValidatedArtworkId();
    const orderRaw = Number($('pbnOrder') ? $('pbnOrder').value : 2);
    const order = Number.isFinite(orderRaw) && orderRaw > 0 ? Math.round(orderRaw) : 2;
    const entry = {
      id,
      order,
      enabled: true,
      title: $('pbnTitle').value.trim() || id,
      width: state.width,
      height: state.height
    };

    let existing = { version: 2, artworks: [] };
    try {
      const res = await fetch('/paint-by-number/catalog.json', { cache: 'no-store' });
      if (res.ok) {
        const parsed = await res.json();
        if (parsed && Array.isArray(parsed.artworks)) existing = parsed;
      }
    } catch (_err) {
      // Fallback
    }

    const artworks = existing.artworks.filter(a => a && a.id !== id);
    artworks.push(entry);
    artworks.sort((a, b) => (a.order || 9999) - (b.order || 9999));
    return { version: Math.max(2, Number(existing.version) || 1), artworks };
  }

  async function downloadZip() {
    if (!state.regionsBlob || !state.imageBlob) return;
    if (typeof window.JSZip !== 'function') {
      setExportStatus('Export failed: JSZip library missing.');
      return;
    }
    try {
      const id = getValidatedArtworkId();
      const catalogData = await buildCatalog();
      const zip = new window.JSZip();

      zip.file(`images/${id}.webp`, state.imageBlob);
      zip.file(`palettes/${id}.json`, state.paletteText);
      zip.file(`regions/${id}.regions`, state.regionsBlob);
      zip.file('catalog.json', JSON.stringify(catalogData, null, 2));

      const blob = await zip.generateAsync({ type: 'blob' });
      triggerDownload(blob, `${id}-paint-by-number-assets.zip`);
      setExportStatus('ZIP package generated successfully!');
    } catch (err) {
      setExportStatus('Export failed: ' + err.message);
    }
  }

  async function downloadCatalogOnly() {
    if (!state.regionsBlob) return;
    try {
      const catalogData = await buildCatalog();
      const blob = new Blob([JSON.stringify(catalogData, null, 2)], { type: 'application/json' });
      triggerDownload(blob, 'catalog.json');
      setExportStatus('catalog.json downloaded.');
    } catch (err) {
      setExportStatus('Catalog export failed: ' + err.message);
    }
  }

  // Individual Sub Downloads
  function bindSubDownloads() {
    $('dlWebp').addEventListener('click', () => {
      if (!state.imageBlob) return;
      const id = getValidatedArtworkId();
      triggerDownload(state.imageBlob, `${id}.webp`);
    });

    $('dlJson').addEventListener('click', () => {
      if (!state.paletteText) return;
      const id = getValidatedArtworkId();
      const blob = new Blob([state.paletteText], { type: 'application/json' });
      triggerDownload(blob, `${id}.json`);
    });

    $('dlRegions').addEventListener('click', () => {
      if (!state.regionsBlob) return;
      const id = getValidatedArtworkId();
      triggerDownload(state.regionsBlob, `${id}.regions`);
    });

    $('dlCatalog').addEventListener('click', downloadCatalogOnly);
  }

  function resetAll() {
    state.file = null;
    state.source = null;
    state.labels = null;
    state.regions = null;
    state.palette = null;
    state.imageBlob = null;
    state.regionsBlob = null;
    state.paletteText = null;
    state.selectedColor = null;

    $('pbnFile').value = '';
    $('pbnFileName').textContent = 'No image selected.';
    $('pbnResults').hidden = true;
    $('pbnGenerate').disabled = true;
    $('pbnProgress').hidden = true;
    resetExportButtons();
    setStatus('Select an image to start generation.');
  }

  // Initialize Event Listeners
  bindSlidersAndPresets();
  bindDropZone();
  setupZoomControls();
  bindSubDownloads();

  $('pbnGenerate').addEventListener('click', generate);
  $('pbnReset').addEventListener('click', resetAll);
  $('pbnDownload').addEventListener('click', downloadZip);
  $('pbnDownloadCatalog').addEventListener('click', downloadCatalogOnly);

  document.querySelectorAll('.pbn-tabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      syncTabs(state.view);
      draw(state.view);
    });
  });
})();
