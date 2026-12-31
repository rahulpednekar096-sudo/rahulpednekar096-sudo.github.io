(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const state = {
    file: null,
    source: null,          // original pixel data (for 'original' view)
    processed: null,       // smoothed + line-art enhanced data
    labels: null,          // Int32Array region IDs
    regions: null,         // { labels, count, colors, sizes }
    palette: null,         // [{ number, hex, rgb }]
    regionCount: 0,
    width: 0, height: 0,
    view: 'color',
    imageBlob: null,
    regionsBlob: null,
    paletteText: null,
    lineMask: null,        // Uint8Array (1 = line-art pixel)
    zoom: 1,
    selectedColor: null
  };

  const status = s => $('pbnStatus').textContent = s;
  const progress = (v, s) => {
    $('pbnProgress').hidden = false;
    $('pbnProgressBar').style.width = v + '%';
    if ($('pbnProgressPct')) $('pbnProgressPct').textContent = Math.round(v) + '%';
    if ($('pbnProgressText') && s) $('pbnProgressText').textContent = s;
    if (s) status(s);
  };
  const hex = c => '#' + [c[0], c[1], c[2]].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ---------- INPUT LISTENERS ----------
  $('pbnColors').addEventListener('input', () => $('pbnColorValue').textContent = $('pbnColors').value);
  $('pbnMin').addEventListener('input', () => $('pbnMinValue').textContent = $('pbnMin').value);
  $('pbnQuality').addEventListener('input', () => $('pbnQualityValue').textContent = $('pbnQuality').value + '%');
  if ($('pbnLineThresh')) $('pbnLineThresh').addEventListener('input', () => $('pbnLineThreshValue').textContent = $('pbnLineThresh').value);

  // ---------- PRESETS ----------
  document.querySelectorAll('.btn-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.btn-preset').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const d = btn.dataset;
      if (d.colors) { $('pbnColors').value = d.colors; $('pbnColorValue').textContent = d.colors; }
      if (d.min) { $('pbnMin').value = d.min; $('pbnMinValue').textContent = d.min; }
      if (d.width && $('pbnWidth')) $('pbnWidth').value = d.width;
      if (d.line && $('pbnLineThresh')) { $('pbnLineThresh').value = d.line; $('pbnLineThreshValue').textContent = d.line; }
    });
  });

  // ---------- FILE SELECTION ----------
  function setFile(file) {
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { status('Please choose a JPG, PNG or WebP image.'); return; }
    if (file.size > 20 * 1024 * 1024) { status('Image is larger than 20 MB.'); return; }
    state.file = file;
    state.labels = null;
    state.selectedColor = null;
    $('pbnFileMeta').querySelector('#pbnFileName').textContent = file.name + ' · ' + (file.size / 1048576).toFixed(2) + ' MB';
    $('pbnGenerate').disabled = false;
    $('pbnResults').hidden = true;
    status('Image selected. Configure options and click Generate.');
  }
  $('pbnFile').addEventListener('change', e => setFile(e.target.files[0]));
  const drop = $('pbnDrop');
  ['dragenter', 'dragover'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.add('dragging'); }));
  ['dragleave', 'drop'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.remove('dragging'); }));
  drop.addEventListener('drop', e => setFile(e.dataTransfer.files[0]));

  // ---------- COLOR DISTANCE ----------
  function rgbDist(a, b) {
    const r = a[0] - b[0], g = a[1] - b[1], b0 = a[2] - b[2];
    return r * r * 0.30 + g * g * 0.59 + b0 * b0 * 0.11;
  }

  // ---------- SOBEL LINE-ART DETECTION ----------
  function computeSobelLines(data, w, h, threshold) {
    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    const edges = new Uint8Array(w * h);
    const t = threshold / 100;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx =
          -gray[i - w - 1] + gray[i - w + 1] +
          -2 * gray[i - 1] + 2 * gray[i + 1] +
          -gray[i + w - 1] + gray[i + w + 1];
        const gy =
          -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1] +
          gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
        const mag = Math.sqrt(gx * gx + gy * gy) / 4;
        if (mag > t * 255) edges[i] = 1;
      }
    }
    // Dilate slightly for thicker, more visible lines
    const dilated = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (edges[i] ||
          edges[i - 1] || edges[i + 1] ||
          edges[i - w] || edges[i + w]) {
          dilated[i] = 1;
        }
      }
    }
    return dilated;
  }

  // ---------- QUANTIZE (k-means++) ----------
  function quantize(data, k, skipMask) {
    const n = data.length / 4;
    const sample = [];
    const stride = Math.max(1, Math.floor(n / 50000));
    for (let i = 0; i < n; i += stride) {
      if (skipMask && skipMask[i]) continue;
      const p = i * 4;
      sample.push([data[p], data[p + 1], data[p + 2]]);
    }
    const m = sample.length;
    if (m === 0) return { q: new Uint8Array(n), centers: [] };

    const centers = [sample[Math.floor(m / 2)].slice()];
    const minDist = new Float32Array(m);
    for (let i = 0; i < m; i++) minDist[i] = rgbDist(sample[i], centers[0]);

    for (let j = 1; j < k; j++) {
      let total = 0;
      for (let i = 0; i < m; i++) total += minDist[i];
      let target = Math.random() * total;
      let chosen = 0;
      for (let i = 0; i < m; i++) {
        target -= minDist[i];
        if (target <= 0) { chosen = i; break; }
      }
      centers.push(sample[chosen].slice());
      for (let i = 0; i < m; i++) {
        const d = rgbDist(sample[i], centers[j]);
        if (d < minDist[i]) minDist[i] = d;
      }
    }

    for (let iter = 0; iter < 15; iter++) {
      const sums = Array.from({ length: k }, () => [0, 0, 0, 0]);
      const counts = new Int32Array(k);
      for (let i = 0; i < m; i++) {
        const p = sample[i];
        let bi = 0, bd = Infinity;
        for (let c = 0; c < k; c++) {
          const d = rgbDist(p, centers[c]);
          if (d < bd) { bd = d; bi = c; }
        }
        const a = sums[bi];
        a[0] += p[0]; a[1] += p[1]; a[2] += p[2]; a[3]++;
        counts[bi]++;
      }
      for (let c = 0; c < k; c++) {
        if (counts[c] > 0) {
          centers[c] = [sums[c][0] / counts[c], sums[c][1] / counts[c], sums[c][2] / counts[c]];
        }
      }
    }

    const q = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const v = [data[p], data[p + 1], data[p + 2]];
      let bi = 0, bd = Infinity;
      for (let c = 0; c < k; c++) {
        const d = rgbDist(v, centers[c]);
        if (d < bd) { bd = d; bi = c; }
      }
      q[i] = bi;
    }
    return { q, centers: centers.map(c => c.map(Math.round)) };
  }

  // ---------- BUILD REGIONS ----------
  function buildRegions(q, w, h, k, minArea, centers, lineMask) {
    const n = q.length;
    const labels = new Int32Array(n);
    const queue = new Int32Array(n);
    const sizes = [0];
    const colors = [0];
    let count = 0;

    for (let start = 0; start < n; start++) {
      if (labels[start]) continue;
      const cid = ++count;
      const col = q[start];
      const startIsLine = lineMask ? lineMask[start] : 0;
      let head = 0, tail = 0;
      queue[tail++] = start;
      labels[start] = cid;

      while (head < tail) {
        const p = queue[head++];
        const x = p % w, y = (p / w) | 0;

        const checkNeighbor = (a) => {
          if (labels[a]) return;
          if (q[a] !== col) return;
          // If lineMask is active, do not cross between line-art pixel and non-line-art pixel
          if (lineMask && lineMask[a] !== startIsLine) return;
          labels[a] = cid;
          queue[tail++] = a;
        };

        if (x > 0) checkNeighbor(p - 1);
        if (x < w - 1) checkNeighbor(p + 1);
        if (y > 0) checkNeighbor(p - w);
        if (y < h - 1) checkNeighbor(p + w);
      }
      sizes[cid] = tail;
      colors[cid] = col;
    }

    const parent = new Int32Array(count + 1);
    for (let i = 1; i <= count; i++) parent[i] = i;
    const find = x => {
      let a = x;
      while (parent[a] !== a) a = parent[a];
      while (parent[x] !== x) { const t = parent[x]; parent[x] = a; x = t; }
      return a;
    };

    if (minArea > 1) {
      for (let p = 0; p < n; p++) {
        const id = labels[p];
        if (sizes[id] >= minArea) continue;
        // Don't merge line-art detail pixels into surrounding regions during min-area cleanup
        if (lineMask && lineMask[p]) continue;

        const x = p % w, y = (p / w) | 0;
        let best = 0, bestScore = Infinity;
        const near = [];
        if (x) near.push(labels[p - 1]);
        if (x < w - 1) near.push(labels[p + 1]);
        if (y) near.push(labels[p - w]);
        if (y < h - 1) near.push(labels[p + w]);
        for (const other0 of near) {
          const other = find(other0);
          if (other !== id && sizes[other] >= minArea) {
            const score = rgbDist(centers[colors[id]], centers[colors[other]]);
            if (score < bestScore) { bestScore = score; best = other; }
          }
        }
        if (best) parent[id] = best;
      }
    }

    const map = new Map();
    const out = new Uint16Array(n);
    const regionColors = [0];
    const newSizes = [0];
    let newCount = 0;

    for (let p = 0; p < n; p++) {
      const root = find(labels[p]);
      let id = map.get(root);
      if (!id) {
        id = ++newCount;
        map.set(root, id);
        regionColors[id] = colors[root];
      }
      out[p] = id;
      newSizes[id] = (newSizes[id] || 0) + 1;
    }

    return { labels: out, count: newCount, colors: regionColors, sizes: newSizes };
  }

  // ---------- REGION FILE (PBNR v1) ----------
  function regionFile(labels, w, h, regionCount, regionColors) {
    const useShort = regionCount <= 65535;
    const bytesPer = useShort ? 2 : 4;
    const buf = new ArrayBuffer(24 + regionCount * 8 + labels.length * bytesPer);
    const v = new DataView(buf);
    let o = 0;
    v.setUint32(o, 0x50424E52); o += 4;
    v.setUint32(o, 1); o += 4;
    v.setUint32(o, w); o += 4;
    v.setUint32(o, h); o += 4;
    v.setUint32(o, regionCount); o += 4;
    v.setUint32(o, useShort ? 1 : 2); o += 4;
    for (let id = 1; id <= regionCount; id++) {
      v.setUint32(o, id); o += 4;
      v.setUint32(o, regionColors[id] + 1); o += 4; // 1-based palette color number
    }
    for (let i = 0; i < labels.length; i++) {
      if (useShort) { v.setUint16(o, labels[i]); o += 2; }
      else { v.setUint32(o, labels[i]); o += 4; }
    }
    return new Blob([buf], { type: 'application/octet-stream' });
  }

  // ---------- DRAW ----------
  function draw(view) {
    if (!state.labels) return;
    const c = $('pbnCanvas');
    const ctx = c.getContext('2d');

    const renderScale = computeRenderScale();

    const renderW = Math.round(state.width * renderScale);
    const renderH = Math.round(state.height * renderScale);

    c.width = renderW;
    c.height = renderH;

    // Render offscreen base image at native state.width x state.height
    const offscreen = document.createElement('canvas');
    offscreen.width = state.width;
    offscreen.height = state.height;
    const offCtx = offscreen.getContext('2d');
    const n = state.width * state.height;
    const img = offCtx.createImageData(state.width, state.height);
    const d = img.data;

    const selCol = state.selectedColor; // 1-based selected palette color number

    for (let p = 0; p < n; p++) {
      const i = p * 4;
      const id = state.labels[p];
      const colorIdx = state.regions.colors[id];
      const col = state.palette[colorIdx].rgb;
      const colorNum = colorIdx + 1;

      if (view === 'original') {
        d[i] = state.source[i]; d[i + 1] = state.source[i + 1]; d[i + 2] = state.source[i + 2];
      } else if (view === 'lineart') {
        const isLine = state.lineMask && state.lineMask[p];
        d[i] = d[i + 1] = d[i + 2] = isLine ? 20 : 255;
      } else if (view === 'color') {
        if (selCol != null) {
          if (colorNum === selCol) {
            d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2];
          } else {
            // Dim unselected color regions so selected color stands out
            d[i] = Math.round(col[0] * 0.35 + 180 * 0.65);
            d[i + 1] = Math.round(col[1] * 0.35 + 180 * 0.65);
            d[i + 2] = Math.round(col[2] * 0.35 + 180 * 0.65);
          }
        } else {
          d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2];
        }
      } else { // 'number' view
        if (selCol != null && colorNum === selCol) {
          d[i] = 254; d[i + 1] = 243; d[i + 2] = 199; // Light yellow highlight for selected color
        } else {
          d[i] = d[i + 1] = d[i + 2] = 255;
        }
      }
      d[i + 3] = 255;
    }
    offCtx.putImageData(img, 0, 0);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(offscreen, 0, 0, renderW, renderH);

    if (view === 'number') {
      // 1. Draw crisp boundary lines (#333333 - exact Android app match)
      ctx.fillStyle = '#333333';
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          const p = y * state.width + x;
          const id = state.labels[p];
          const isBorder =
            (x === 0 || x === state.width - 1 || y === 0 || y === state.height - 1) ||
            (x + 1 < state.width && state.labels[p + 1] !== id) ||
            (y + 1 < state.height && state.labels[p + state.width] !== id);
          if (isBorder) {
            const rx = Math.floor(x * renderScale);
            const ry = Math.floor(y * renderScale);
            const rw = Math.max(1, Math.ceil(renderScale));
            const rh = Math.max(1, Math.ceil(renderScale));
            ctx.fillRect(rx, ry, rw, rh);
          }
        }
      }

      // 2. Compute region bounds + interior-closest-to-centroid (exact Android app)
      const regions = Array.from({ length: state.regionCount + 1 }, () => ({
        id: 0, colorNum: 0,
        minX: 1e9, maxX: -1, minY: 1e9, maxY: -1,
        sumX: 0, sumY: 0, count: 0,
        bestX: 0, bestY: 0, bestDist: Infinity
      }));

      for (let p = 0; p < n; p++) {
        const id = state.labels[p];
        const r = regions[id];
        const x = p % state.width;
        const y = (p / state.width) | 0;
        r.count++;
        r.sumX += x; r.sumY += y;
        if (x < r.minX) r.minX = x;
        if (x > r.maxX) r.maxX = x;
        if (y < r.minY) r.minY = y;
        if (y > r.maxY) r.maxY = y;
      }
      for (let id = 1; id <= state.regionCount; id++) {
        regions[id].id = id;
        regions[id].colorNum = state.regions.colors[id] + 1; // 1-based palette color number!
      }

      for (let p = 0; p < n; p++) {
        const id = state.labels[p];
        const r = regions[id];
        if (r.count === 0) continue;
        const x = p % state.width;
        const y = (p / state.width) | 0;
        if (x > 0 && x < state.width - 1 && y > 0 && y < state.height - 1) {
          if (state.labels[p - 1] === id && state.labels[p + 1] === id &&
            state.labels[p - state.width] === id && state.labels[p + state.width] === id) {
            const avgX = r.sumX / r.count;
            const avgY = r.sumY / r.count;
            const dx = x - avgX, dy = y - avgY;
            const dist = dx * dx + dy * dy;
            if (dist < r.bestDist) {
              r.bestDist = dist;
              r.bestX = x;
              r.bestY = y;
            }
          }
        }
      }
      for (let id = 1; id <= state.regionCount; id++) {
        const r = regions[id];
        if (r.bestDist === Infinity && r.count > 0) {
          r.bestX = r.sumX / r.count;
          r.bestY = r.sumY / r.count;
        }
      }

      // 3. Draw numbers with exact Android app visibility logic
      const minRegionScreenPx = 16 / zoom;

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 12px Arial, system-ui, sans-serif';
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';

      for (let id = 1; id <= state.regionCount; id++) {
        const r = regions[id];
        if (r.count === 0) continue;

        const regionW = r.maxX - r.minX + 1;
        const regionH = r.maxY - r.minY + 1;

        if (regionW < minRegionScreenPx || regionH < minRegionScreenPx) continue;

        const drawX = (r.bestX + 0.5) * renderScale;
        const drawY = (r.bestY + 0.5) * renderScale;

        const isSelected = selCol != null && r.colorNum === selCol;

        if (isSelected) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.strokeText(String(r.colorNum), drawX, drawY);
          ctx.fillStyle = '#DC2626'; // High-contrast red accent for selected color
          ctx.fillText(String(r.colorNum), drawX, drawY);
        } else {
          ctx.strokeStyle = '#FFFFFF';
          ctx.strokeText(String(r.colorNum), drawX, drawY);
          ctx.fillStyle = '#222222';
          ctx.fillText(String(r.colorNum), drawX, drawY);
        }
      }
    }

    applyZoom();
  }

  // ---------- ZOOM ----------
  // ---------- ZOOM ----------
  function computeRenderScale() {
    const vp = $('pbnViewport');
    const vpW = Math.max(100, vp.clientWidth - 32);
    const vpH = Math.max(100, vp.clientHeight - 32);
    const fit = Math.min(vpW / state.width, vpH / state.height, 1);
    const maxDim = Math.min(4000 / state.width, 4000 / state.height);
    return Math.min(fit * state.zoom, maxDim);
  }

  function applyZoom() {
    const c = $('pbnCanvas');
    const vp = $('pbnViewport');
    if (!c || !vp) return;

    const isZoomed = state.zoom !== 1;
    vp.classList.toggle('zoomed', isZoomed);

    if (isZoomed) {
      const vpW = Math.max(100, vp.clientWidth - 32);
      const vpH = Math.max(100, vp.clientHeight - 32);
      const fit = Math.min(vpW / state.width, vpH / state.height, 1);
      c.style.width = Math.round(state.width * fit * state.zoom) + 'px';
      c.style.height = Math.round(state.height * fit * state.zoom) + 'px';
      c.style.maxWidth = 'none';
      c.style.maxHeight = 'none';
    } else {
      c.style.width = '';
      c.style.height = '';
      c.style.maxWidth = '';
      c.style.maxHeight = '';
    }

    if ($('zoomLevel')) $('zoomLevel').textContent = Math.round(state.zoom * 100) + '%';
  }

  // ---------- RESIZE ----------
  window.addEventListener('resize', () => {
    if (state.labels) draw(state.view);
  });

  // ---------- ZOOM BUTTONS ----------
  if ($('btnZoomIn')) $('btnZoomIn').addEventListener('click', () => {
    state.zoom = clamp(state.zoom * 1.3, 0.5, 12);
    if (state.labels) draw(state.view);
  });
  if ($('btnZoomOut')) $('btnZoomOut').addEventListener('click', () => {
    state.zoom = clamp(state.zoom / 1.3, 0.5, 12);
    if (state.labels) draw(state.view);
  });
  if ($('btnZoomReset')) $('btnZoomReset').addEventListener('click', () => {
    state.zoom = 1;
    if (state.labels) draw(state.view);
  });

  // ---------- PALETTE SWATCH SELECTION ----------
  function renderPalette() {
    const box = $('pbnPalette');
    box.innerHTML = '';
    if ($('paletteCount')) $('paletteCount').textContent = state.palette.length;
    state.palette.forEach((p, i) => {
      const el = document.createElement('span');
      el.className = 'pbn-swatch';
      if (state.selectedColor === i + 1) el.classList.add('selected');
      const sw = document.createElement('i');
      sw.style.background = p.hex;
      el.append(sw, document.createTextNode((i + 1) + ' ' + p.hex));
      el.addEventListener('click', () => {
        state.selectedColor = state.selectedColor === i + 1 ? null : i + 1;
        renderPalette();
        draw(state.view); // Re-draw canvas to highlight selected color
      });
      box.append(el);
    });
  }

  // ---------- GENERATE ----------
  async function generate() {
    if (!state.file) return;
    try {
      $('pbnGenerate').disabled = true;
      progress(3, 'Loading image…');
      const url = URL.createObjectURL(state.file);
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = url; });

      const maxW = +$('pbnWidth').value;
      const scale = Math.min(1, maxW / im.naturalWidth, 1600 / im.naturalHeight);
      const w = Math.max(1, Math.round(im.naturalWidth * scale));
      const h = Math.max(1, Math.round(im.naturalHeight * scale));
      if (w * h > 16000000) throw Error('Image is too large after resizing.');

      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0, w, h);
      URL.revokeObjectURL(url);

      const raw = ctx.getImageData(0, 0, w, h);
      state.source = new Uint8ClampedArray(raw.data);
      state.width = w;
      state.height = h;

      progress(15, 'Detecting internal line art (Sobel)…');
      await new Promise(r => setTimeout(r, 20));
      const lineMode = $('pbnLineArt').value;
      let lineMask = null;
      if (lineMode !== 'disabled') {
        const thresh = +$('pbnLineThresh').value;
        lineMask = computeSobelLines(state.source, w, h, thresh);
      }
      state.lineMask = lineMask;

      progress(35, 'Quantizing colors (k-means++)…');
      await new Promise(r => setTimeout(r, 20));
      const quant = quantize(state.source, +$('pbnColors').value, lineMask);

      progress(60, 'Building connected regions…');
      await new Promise(r => setTimeout(r, 20));
      const regions = buildRegions(quant.q, w, h, quant.centers.length, +$('pbnMin').value, quant.centers, lineMask);
      state.labels = regions.labels;
      state.regions = regions;
      state.regionCount = regions.count;

      if (state.regionCount > 65535) {
        throw Error('Generated more than 65,535 regions. Increase Min Region Area or reduce width.');
      }

      state.palette = quant.centers.map((rgb, i) => ({ number: i + 1, hex: hex(rgb), rgb }));

      const paletteJson = {
        version: 1,
        colors: state.palette.map(p => ({ number: p.number, hex: p.hex }))
      };
      state.paletteText = JSON.stringify(paletteJson, null, 2);

      progress(80, 'Encoding WebP and PBNR binary…');
      state.imageBlob = await new Promise((res, rej) =>
        c.toBlob(b => b ? res(b) : rej(Error('WebP encoding failed.')), 'image/webp', +$('pbnQuality').value / 100)
      );
      state.regionsBlob = regionFile(state.labels, w, h, state.regionCount, regions.colors);

      if (state.labels.some(v => v === 0)) throw Error('Validation failed: pixel without region ID.');

      const id = $('pbnId').value.trim();
      if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id)) throw Error('Artwork ID: letters, numbers, _ and - only.');

      $('pbnOutImage').textContent = id + '.webp';
      $('pbnOutPalette').textContent = id + '.json';
      $('pbnOutRegions').textContent = id + '.regions';

      $('pbnStats').innerHTML = '';
      [
        ['Image size', w + ' × ' + h],
        ['Regions', state.regionCount.toLocaleString()],
        ['Palette colors', state.palette.length],
        ['Paintable pixels', (w * h).toLocaleString()]
      ].forEach(([a, b]) => {
        const d = document.createElement('div');
        d.className = 'pbn-stat';
        d.textContent = a + ': ' + b;
        $('pbnStats').append(d);
      });

      renderPalette();
      $('pbnResults').hidden = false;
      $('pbnDownload').disabled = false;
      $('pbnDownloadCatalog').disabled = false;
      state.view = 'color';
      document.querySelectorAll('.pbn-tabs button').forEach(b =>
        b.classList.toggle('active', b.dataset.view === 'color')
      );
      draw('color');

      progress(100, 'Generation complete!');
      setTimeout(() => $('pbnProgress').hidden = true, 900);
    } catch (e) {
      console.error(e);
      status('Generation failed: ' + e.message);
      $('pbnProgress').hidden = true;
    } finally {
      $('pbnGenerate').disabled = false;
    }
  }
  $('pbnGenerate').addEventListener('click', generate);

  // ---------- VIEW TABS ----------
  document.querySelectorAll('.pbn-tabs button').forEach(b =>
    b.addEventListener('click', () => {
      document.querySelectorAll('.pbn-tabs button').forEach(x => x.classList.toggle('active', x === b));
      state.view = b.dataset.view;
      draw(state.view);
    })
  );

  // ---------- CATALOG ----------
  async function catalog() {
    const id = $('pbnId').value.trim();
    const entry = {
      id,
      order: $('pbnOrder') ? +$('pbnOrder').value : 2,
      enabled: true,
      title: $('pbnTitle').value.trim() || id,
      width: state.width,
      height: state.height
    };
    let existing = { version: 1, artworks: [] };
    try {
      const response = await fetch('/paint-by-number/catalog.json', { cache: 'no-store' });
      if (response.ok) {
        const data = await response.json();
        if (Array.isArray(data.artworks)) existing = data;
      }
    } catch (_e) { }
    const items = (existing.artworks || []).filter(a => a.id !== id);
    items.push(entry);
    items.sort((a, b) => (a.order || 9999) - (b.order || 9999));
    return { version: Math.max(1, existing.version || 1), artworks: items };
  }

  // ---------- DOWNLOAD HELPERS ----------
  function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  $('pbnDownload').addEventListener('click', async () => {
    if (!state.regionsBlob) return;
    try {
      const zip = new JSZip();
      const id = $('pbnId').value.trim();
      zip.file('images/' + id + '.webp', state.imageBlob);
      zip.file('palettes/' + id + '.json', state.paletteText);
      zip.file('regions/' + id + '.regions', state.regionsBlob);
      zip.file('catalog.json', JSON.stringify(await catalog(), null, 2));
      const blob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(blob, id + '-paint-by-number-assets.zip');
      $('pbnExportStatus').textContent = 'ZIP generated. Upload files to matching folders and merge catalog.json entry.';
    } catch (e) {
      $('pbnExportStatus').textContent = 'Export failed: ' + e.message;
    }
  });

  $('pbnDownloadCatalog').addEventListener('click', async () => {
    const data = await catalog();
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'catalog.json');
  });

  // Individual download buttons
  if ($('dlWebp')) $('dlWebp').addEventListener('click', () => state.imageBlob && downloadBlob(state.imageBlob, $('pbnOutImage').textContent));
  if ($('dlJson')) $('dlJson').addEventListener('click', () => state.paletteText && downloadBlob(new Blob([state.paletteText], { type: 'application/json' }), $('pbnOutPalette').textContent));
  if ($('dlRegions')) $('dlRegions').addEventListener('click', () => state.regionsBlob && downloadBlob(state.regionsBlob, $('pbnOutRegions').textContent));
  if ($('dlCatalog')) $('dlCatalog').addEventListener('click', async () => {
    const data = await catalog();
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'catalog.json');
  });

  $('pbnReset').addEventListener('click', () => {
    state.file = null;
    state.labels = null;
    state.regions = null;
    state.palette = null;
    state.lineMask = null;
    state.selectedColor = null;
    state.zoom = 1;
    $('pbnFile').value = '';
    if ($('pbnFileName')) $('pbnFileName').textContent = 'No image selected.';
    $('pbnResults').hidden = true;
    $('pbnGenerate').disabled = true;
    $('pbnProgress').hidden = true;
    status('Select an image to begin.');
  });

})();
