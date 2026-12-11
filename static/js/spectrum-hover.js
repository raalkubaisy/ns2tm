/* spectrum-hover.js: hover over a video to pause it and plot the spectrum at the cursor.
 *
 * Use: add data-spectra="<path to the video's .bin file>" to a <video> tag, and load this script once:
 *   <video autoplay muted loop playsinline data-spectra="videos/red_box.bin">...</video>
 *   <script src="./static/js/spectrum-hover.js"></script>
 *
 * While the cursor is over the video, the video pauses. Under the video it plots our reconstructed spectrum at the
 * cursor and the measured spectrum at the nearest mask opening at the nearest measured frame (between measured frames
 * the point is followed there with the learned motion). The cursor (white cross) and that opening (yellow square)
 * are marked on the video. Moving the cursor off the video plays it again.
 * The .bin files are made by export_hover_spectra.py; each loads on the first hover over its video.
 */
(function () {
  'use strict';
  var PLOT_H = 150;                      // px, height of the spectrum plot under each video
  var C_OURS = '#1f77b4', C_MEAS = '#000000', C_OPEN = '#ffd400';
  var SVG = 'http://www.w3.org/2000/svg';

  var css = document.createElement('style');
  css.textContent =
    '.sh-wrap{position:relative;line-height:0}' +
    '.sh-wrap video{display:block;width:100%;height:auto;cursor:crosshair}' +
    '.sh-overlay{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}' +
    '.sh-plot{position:relative;height:' + PLOT_H + 'px;margin-top:4px;font:11px sans-serif;color:#444;line-height:1.2}' +
    '.sh-plot svg{width:100%;height:100%;overflow:visible}' +
    '.sh-hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#888;text-align:center}';
  document.head.appendChild(css);

  function load(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error(url + ': ' + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      var n = new DataView(buf).getUint32(0, true);
      var h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
      var base = 4 + n, T = {uint8: Uint8Array, uint16: Uint16Array, float32: Float32Array};
      h.a = {};
      Object.keys(h.arrays).forEach(function (k) {
        var s = h.arrays[k], len = s.shape.reduce(function (x, y) { return x * y; }, 1);
        h.a[k] = new T[s.dtype](buf, base + s.offset, len);
      });
      h.L = h.wavelengths.length;
      h.nOpen = h.arrays.open_rc.shape[0];
      return h;
    });
  }

  // Where the video's pixels land inside its box, honouring CSS object-fit (fill, contain, cover) and object-position,
  // so the cursor maps to the right pixel even when the video is cropped or letterboxed to match its neighbours.
  function fitBoxFor(video, rect, vw, vh) {
    var cs = getComputedStyle(video), f = cs.objectFit, rw = rect.width, rh = rect.height;
    if (f === 'fill' || !vw || !vh) return {sx: rw / vw, sy: rh / vh, ox: 0, oy: 0};
    var s = f === 'cover' ? Math.max(rw / vw, rh / vh) : f === 'none' ? 1 :
            f === 'scale-down' ? Math.min(1, rw / vw, rh / vh) : Math.min(rw / vw, rh / vh);
    var pos = cs.objectPosition.split(' '), dw = vw * s, dh = vh * s;
    function off(v, free) { return /%$/.test(v) ? free * parseFloat(v) / 100 : parseFloat(v) || 0; }
    return {sx: s, sy: s, ox: off(pos[0] || '50%', rw - dw), oy: off(pos[1] || '50%', rh - dh)};
  }

  function el(tag, attrs, parent) {
    var e = document.createElementNS(SVG, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function setup(video) {
    var wrap = document.createElement('div');
    wrap.className = 'sh-wrap';
    video.parentNode.insertBefore(wrap, video);
    wrap.appendChild(video);
    var canvas = document.createElement('canvas');
    canvas.className = 'sh-overlay';
    wrap.appendChild(canvas);
    var plot = document.createElement('div');
    plot.className = 'sh-plot';
    wrap.parentNode.insertBefore(plot, wrap.nextSibling);
    var hint = document.createElement('div');
    hint.className = 'sh-hint';
    hint.textContent = 'Hover over the video to see the spectra';
    plot.appendChild(hint);
    var svg = el('svg', {}, plot);

    var data = null, loading = null, inside = false, last = null;
    // Time of the frame actually on screen. video.currentTime can lag the shown frame by one after pause(),
    // so where the browser supports requestVideoFrameCallback we use the presented frame's mediaTime.
    var shownTime = null;
    if (video.requestVideoFrameCallback) {
      var onFrame = function (now, meta) { shownTime = meta.mediaTime; if (inside) update(); video.requestVideoFrameCallback(onFrame); };
      video.requestVideoFrameCallback(onFrame);
    }

    function ensure() {
      if (!loading) {
        hint.textContent = 'Loading spectra…';
        loading = load(video.dataset.spectra).then(function (h) { data = h; }, function (e) {
          hint.textContent = 'Could not load the spectra'; console.error(e); loading = null;
        });
      }
      return loading;
    }

    function clearOverlay() {
      canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    }

    function update() {
      if (!data || !last || !inside) return;
      var d = data, rect = video.getBoundingClientRect();
      var vw = video.videoWidth || d.W * d.scale, vh = video.videoHeight || d.H * d.scale;
      var fit = fitBoxFor(video, rect, vw, vh);
      var col = Math.floor((last.x - rect.left - fit.ox) / fit.sx / d.scale);
      var row = Math.floor((last.y - rect.top - fit.oy) / fit.sy / d.scale);
      if (row < 0 || col < 0 || row >= d.H || col >= d.W) return;
      var tNow = shownTime !== null ? shownTime : video.currentTime;
      var frame = Math.min(d.frame_time.length - 1, Math.max(0, Math.floor(tNow * d.fps + 1e-3)));
      var ti = d.frame_time[frame], k = d.measured_frame[ti];
      var nr = d.grid_rows.length, nc = d.grid_cols.length, L = d.L;
      var gi = Math.min(nr - 1, Math.max(0, Math.round((row - d.grid_rows[0]) / d.step)));
      var gj = Math.min(nc - 1, Math.max(0, Math.round((col - d.grid_cols[0]) / d.step)));
      var g = (ti * nr + gi) * nc + gj;
      var ours = new Array(L), meas = new Array(L);
      for (var l = 0; l < L; l++) ours[l] = d.a.recon[g * L + l] / 255 * d.a.recon_max[g];
      var o = d.a.nearest[g], m = k * d.nOpen + o;
      for (l = 0; l < L; l++) meas[l] = d.a.meas[m * L + l] / 255 * d.a.meas_max[m];
      if (d.meas_fit) {                   // least-squares scale of the measured curve onto ours
        var sx = 0, sy = 0;
        for (l = 0; l < L; l++) { sx += meas[l] * ours[l]; sy += meas[l] * meas[l]; }
        var s = sy > 0 ? sx / sy : 1;
        for (l = 0; l < L; l++) meas[l] *= s;
      }
      // markers on the video
      var dpr = devicePixelRatio;
      canvas.width = rect.width * dpr; canvas.height = rect.height * dpr;
      var ctx = canvas.getContext('2d'), sx_ = d.scale * fit.sx * dpr, sy_ = d.scale * fit.sy * dpr;
      var px = function (c) { return (c + 0.5) * sx_ + fit.ox * dpr; }, py = function (r) { return (r + 0.5) * sy_ + fit.oy * dpr; };
      var cx = px(col), cy = py(row), r = 6 * dpr;
      ctx.lineWidth = 1.5 * dpr;
      [['#000', 3], ['#fff', 1.5]].forEach(function (st) {
        ctx.strokeStyle = st[0]; ctx.lineWidth = st[1] * dpr; ctx.beginPath();
        ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();
      });
      var orow = d.a.open_rc[2 * o], ocol = d.a.open_rc[2 * o + 1], q = Math.max(4 * devicePixelRatio, 2 * sx_);
      ctx.strokeStyle = '#000'; ctx.lineWidth = 3 * devicePixelRatio;
      ctx.strokeRect(px(ocol) - q, py(orow) - q, 2 * q, 2 * q);
      ctx.strokeStyle = C_OPEN; ctx.lineWidth = 1.5 * devicePixelRatio;
      ctx.strokeRect(px(ocol) - q, py(orow) - q, 2 * q, 2 * q);
      draw(ours, meas, d.times[ti], k);
    }

    function draw(ours, meas, t, k) {
      hint.style.display = 'none';
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      var w = plot.clientWidth, h = PLOT_H, ml = 10, mr = 6, mt = 34, mb = 30;
      var wl = data.wavelengths, x0 = wl[0], x1 = wl[wl.length - 1];
      var ymax = Math.max.apply(null, ours.concat(meas)) * 1.08 || 1;
      var X = function (v) { return ml + (v - x0) / (x1 - x0) * (w - ml - mr); };
      var Y = function (v) { return mt + (1 - v / ymax) * (h - mt - mb); };
      el('rect', {x: ml, y: mt, width: w - ml - mr, height: h - mt - mb, fill: 'none', stroke: '#999', 'stroke-width': 0.8}, svg);
      [400, 500, 600, 700].forEach(function (v) {
        if (v < x0 || v > x1) return;
        el('line', {x1: X(v), x2: X(v), y1: h - mb, y2: h - mb + 3, stroke: '#999'}, svg);
        el('text', {x: X(v), y: h - mb + 13, 'text-anchor': 'middle', fill: '#444'}, svg).textContent = v;
      });
      el('text', {x: (ml + w - mr) / 2, y: h - 3, 'text-anchor': 'middle', fill: '#444'}, svg).textContent = 'Wavelength (nm)';
      function line(v, colour, dash) {
        el('polyline', {points: v.map(function (y, i) { return X(wl[i]).toFixed(1) + ',' + Y(y).toFixed(1); }).join(' '),
          fill: 'none', stroke: colour, 'stroke-width': 1.8, 'stroke-dasharray': dash || 'none'}, svg);
      }
      line(meas, C_MEAS);
      line(ours, C_OURS, '5 3');
      var leg = [[C_OURS, '5 3', 'Ours, t = ' + t.toFixed(2)],
                 [C_MEAS, 'none', (data.meas_fit ? 'Measured, nearest opening (scaled)' : 'Ground truth, nearest sample') + ', t = ' + k]];
      leg.forEach(function (e, i) {
        var y = 9 + i * 13;
        el('line', {x1: ml, x2: ml + 18, y1: y, y2: y, stroke: e[0], 'stroke-width': 1.8, 'stroke-dasharray': e[1]}, svg);
        el('text', {x: ml + 23, y: y + 4, fill: '#333'}, svg).textContent = e[2];
      });
    }

    video.addEventListener('pointerenter', function (e) {
      inside = true; last = {x: e.clientX, y: e.clientY};
      video.pause();
      ensure().then(update);
    });
    video.addEventListener('pointermove', function (e) {
      last = {x: e.clientX, y: e.clientY};
      if (!inside) { inside = true; video.pause(); ensure(); }
      update();
    });
    video.addEventListener('pointerleave', function () {
      inside = false; clearOverlay(); shownTime = null;
      var p = video.play(); if (p && p.catch) p.catch(function () {});
    });
  }

  function init() {
    Array.prototype.forEach.call(document.querySelectorAll('video[data-spectra]'), setup);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
