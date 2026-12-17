// Automatic walkthrough of a point cloud scene. No dependencies, no user input needed.
// The camera follows a smooth path through the scan positions and now and then glances sideways, up or down.
(() => {
  const cv = document.getElementById('cloud'), ctx = cv.getContext('2d');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EYE = 1.6, SPEED = 0.9, PT = 0.04, MAXW = 1024, BG = 0xff17110d;
  // Glances: yaw offset from the walking direction (rad), pitch (rad, positive = up). Played in order, one per cycle.
  const GLANCES = [{ yaw: -1.1, pitch: 0.05 }, { yaw: 0.2, pitch: 0.85 }, { yaw: 1.1, pitch: -0.05 }, { yaw: 0.5, pitch: -0.55 }];
  const CYCLE = 11, GLANCE = 4.5;
  let mode = 'sem', dirty = true, visible = true;

  // <<< CLASS COLOURS: return any CSS colour for class id c (paste your own palette here)
  // const semColor = c => `hsl(${(c * 137.5) % 360} 70% 58%)`;
  const SEM_STOPS = [
    [109, 158, 93],   // Green
    [255, 255, 127],  // Yellow
    [194, 108, 54],   // Orange-brown
    [85, 63, 50],     // Dark brown
    [255, 255, 255]   // White
  ];

  const SPECIAL_SEM = {79: 'rgb(68, 1, 64)'};
  
  const semColor = c => {
    // Special semantic class
    if (c === 79) return SPECIAL_SEM[79];

  //   // Preserve your demo colors when real data is not used
  //   if (!real) return DEMO_SEM[c];

    // Normalize c to the range 0–1
    const t = Math.max(0, Math.min(1, c / 78));

    // Find the segment of the color scale
    const pos = t * (SEM_STOPS.length - 1);
    const i = Math.min(Math.floor(pos), SEM_STOPS.length - 2);
    const f = pos - i;

    // Linear interpolation between neighboring colors
    const rgb = SEM_STOPS[i].map((v, k) =>
      Math.round(v + (SEM_STOPS[i + 1][k] - v) * f)
    );

    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  };

  // Intensity colour ramp: blue -> green -> yellow -> red (position 0..1, [r, g, b])
  const STOPS = [[0, [40, 80, 255]], [1/3, [0, 200, 90]], [2/3, [255, 230, 0]], [1, [230, 30, 30]]];
  const RAMP = new Uint32Array(256).map((_, v) => {
    const t = Math.min(1, Math.max(0, (v - 60) / 195));          // 60..255 = plage écrite par l'export
    let k = 0; while (k < 2 && t > STOPS[k + 1][0]) k++;
    const [t0, c0] = STOPS[k], [t1, c1] = STOPS[k + 1], u = (t - t0) / (t1 - t0);
    const [r, g, b] = c0.map((x, j) => Math.round(x + (c1[j] - x) * u));
    return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  });

  const probe = document.createElement('canvas'); probe.width = probe.height = 1;
  const pctx = probe.getContext('2d', { willReadFrequently: true });
  const pack = css => { pctx.clearRect(0, 0, 1, 1); pctx.fillStyle = css; pctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = pctx.getImageData(0, 0, 1, 1).data; return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0; };

  // --- data ------------------------------------------------------------------
  let N = 0, P, colRGB, colSEM, floorY = 0, center = [0, 0];
  let path = [], cum = [0], L = 0;

  async function load() {
    const d = await (await fetch('assets/scene.json')).json();
    N = d.label.length; P = new Float32Array(N * 3); colRGB = new Uint32Array(N); colSEM = new Uint32Array(N);
    const src = d.xyz_cm || d.xyz, k = d.xyz_cm ? 0.01 : 1, sem = {}, ys = new Float32Array(N);
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let i = 0; i < N; i++) {
      for (let a = 0; a < 3; a++) { const v = src[3 * i + a] * k; P[3 * i + a] = v; if (v < lo[a]) lo[a] = v; if (v > hi[a]) hi[a] = v; }
      ys[i] = P[3 * i + 1];
      // grey scale
      // const r = d.gray ? d.gray[i] : d.rgb[3 * i], g = d.gray ? d.gray[i] : d.rgb[3 * i + 1], b = d.gray ? d.gray[i] : d.rgb[3 * i + 2];
      // colRGB[i] = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
      // blue,green,yellow,red scale
      colRGB[i] = d.gray ? RAMP[d.gray[i]]: ((255 << 24) | (d.rgb[3 * i + 2] << 16) | (d.rgb[3 * i + 1] << 8) | d.rgb[3 * i]) >>> 0;
      const l = d.label[i]; colSEM[i] = sem[l] ?? (sem[l] = pack(semColor(l)));
    }
    ys.sort(); floorY = ys[Math.floor(N * 0.02)];
    center = [(lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2];
    buildPath((d.tour && d.tour.length ? d.tour : d.scans) || []);
    dirty = true;
  }

  // Catmull-Rom spline through the waypoints (x, z), sampled into a polyline with cumulative length.
  function buildPath(wp) {
    path = []; cum = [0]; L = 0;
    if (wp.length < 2) { path = [wp.length ? [wp[0][0], wp[0][2]] : center]; return; }
    const A = wp.map(p => [p[0], p[2]]), n = A.length;
    for (let i = 0; i < n - 1; i++) {
      const p0 = A[Math.max(0, i - 1)], p1 = A[i], p2 = A[i + 1], p3 = A[Math.min(n - 1, i + 2)];
      for (let j = 0; j < 24; j++) { const t = j / 24, t2 = t * t, t3 = t2 * t;
        path.push([0, 1].map(a => 0.5 * (2 * p1[a] + (-p0[a] + p2[a]) * t + (2 * p0[a] - 5 * p1[a] + 4 * p2[a] - p3[a]) * t2 + (-p0[a] + 3 * p1[a] - 3 * p2[a] + p3[a]) * t3))); }
    }
    path.push(A[n - 1]);
    for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
    L = cum[cum.length - 1];
  }
  function at(s) {
    if (path.length < 2) return path[0];
    let lo = 0, hi = cum.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; cum[m] <= s ? lo = m : hi = m; }
    const f = (s - cum[lo]) / ((cum[hi] - cum[lo]) || 1);
    return [path[lo][0] + (path[hi][0] - path[lo][0]) * f, path[lo][1] + (path[hi][1] - path[lo][1]) * f];
  }
  const wrap = a => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  // --- camera state ----------------------------------------------------------
  let t = 0, sTot = 0, heading = null, cam = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  function step(dt) {
    t += dt;
    const n = Math.floor(t / CYCLE), u = ((t % CYCLE) - (CYCLE - GLANCE)) / GLANCE;
    const sn = u > 0 ? Math.min(1, 2 * Math.sin(Math.PI * u)) : 0, g = sn * sn * (3 - 2 * sn), gl = GLANCES[n % GLANCES.length];
    let s = 0, dir = 1;
    if (L > 0) {
      const edge = Math.min(sTot % (2 * L), 2 * L - (sTot % (2 * L)), L);        // distance to the nearest end of the path
      sTot += SPEED * Math.min(1, 0.25 + edge / 1.5) * (1 - 0.6 * g) * dt;       // slow down at the ends and during glances
      const m = sTot % (2 * L); dir = m <= L ? 1 : -1; s = dir > 0 ? m : 2 * L - m;
    }
    const [x, z] = at(s);
    let target = heading ?? 0;
    if (L > 0) { const a = at(Math.min(L, s + 0.4)), b = at(Math.max(0, s - 0.4)); target = Math.atan2((a[0] - b[0]) * dir, -(a[1] - b[1]) * dir); }
    else target = t * 0.15;
    heading = heading === null ? target : heading + wrap(target - heading) * (1 - Math.exp(-dt * 2));
    cam = { x, z, y: floorY + EYE + 0.02 * Math.sin(sTot * 9) * (1 - g), yaw: heading + gl.yaw * g, pitch: gl.pitch * g };
  }

  // --- rendering (software splatting with a depth buffer) --------------------
  let img, u32, zb;
  function size() {
    const d = devicePixelRatio || 1, w = Math.min(Math.round(cv.clientWidth * d), MAXW);
    cv.width = w; cv.height = Math.round(w * cv.clientHeight / cv.clientWidth);
    img = ctx.createImageData(cv.width, cv.height); u32 = new Uint32Array(img.data.buffer); zb = new Float32Array(cv.width * cv.height);
    dirty = true;
  }
  function render() {
    const W = cv.width, H = cv.height; u32.fill(BG); zb.fill(1e9);
    const q = cam, cY = Math.cos(q.yaw), sY = Math.sin(q.yaw), cP = Math.cos(q.pitch), sP = Math.sin(q.pitch);
    const f = H / (2 * Math.tan(1.25 / 2)), cols = mode === 'sem' ? colSEM : colRGB;
    for (let i = 0; i < N; i++) {
      const dx = P[3 * i] - q.x, dy = P[3 * i + 1] - q.y, dz = P[3 * i + 2] - q.z;
      const x1 = dx * cY + dz * sY, z1 = -dx * sY + dz * cY, y2 = dy * cP + z1 * sP, d = dy * sP - z1 * cP;
      if (d < 0.2) continue;
      const s = Math.min(7, Math.max(1, Math.round(f * PT / d)));
      const x0 = Math.round(W / 2 + f * x1 / d - s / 2), y0 = Math.round(H / 2 - f * y2 / d - s / 2);
      if (x0 + s < 0 || y0 + s < 0 || x0 >= W || y0 >= H) continue;
      const c = cols[i];
      for (let yy = Math.max(0, y0); yy < Math.min(H, y0 + s); yy++)
        for (let xx = Math.max(0, x0), o = yy * W; xx < Math.min(W, x0 + s); xx++)
          if (d < zb[o + xx]) { zb[o + xx] = d; u32[o + xx] = c; }
    }
    ctx.putImageData(img, 0, 0);
  }

  let last = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (!N || !visible) return;
    if (still) { if (!dirty) return; step(0); }
    else step(dt);
    dirty = false; render();
  }

  size(); addEventListener('resize', size);
  new IntersectionObserver(e => visible = e[0].isIntersecting).observe(cv);      // pause when scrolled out of view
  load().catch(e => { document.getElementById('hint').textContent = 'Could not load assets/scene.json. Serve the folder with python3 -m http.server.'; console.warn(e); });
  requestAnimationFrame(frame);

  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
    mode = b.dataset.mode; dirty = true;
    document.querySelectorAll('[data-mode]').forEach(o => o.setAttribute('aria-pressed', o === b));
  });
  const copy = document.getElementById('copy');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(document.getElementById('bibtex').textContent); copy.textContent = 'Copied'; }
    catch { copy.textContent = 'Select and copy manually'; }
    setTimeout(() => copy.textContent = 'Copy BibTeX', 1800);
  };

  // For the Table of Contents
  // highlights the current section, updates the dropdown title
  (() => {
    const toc = document.querySelector('.table_of_contents'); if (!toc) return;
    const details = toc.querySelector('details'), title = document.getElementById('toc-title');
    const items = [...toc.querySelectorAll('a[href^="#"]')]
      .map(link => ({ link, el: document.getElementById(decodeURIComponent(link.hash.slice(1))) }))
      .filter(x => x.el);
    if (!items.length) { console.warn('TOC: no link matches a section id'); return; }

    const wide = matchMedia('(min-width: 1500px)');
    const syncOpen = () => { details.open = wide.matches; };       // always open on the wide rail
    wide.addEventListener('change', syncOpen); syncOpen();

    const update = () => {
      let cur = null;
      for (const it of items) if (it.el.getBoundingClientRect().top <= 140) cur = it;
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) cur = items[items.length - 1];
      items.forEach(it => it.link.classList.toggle('active', it === cur));
      if (title) title.textContent = cur ? cur.link.textContent.trim() : '☰ Table of Contents';
    };
    addEventListener('scroll', update, { passive: true }); addEventListener('resize', update); update();
    items.forEach(it => it.link.addEventListener('click', () => { if (!wide.matches) details.open = false; }));
  })();


  // To add Copy code to huggingface python code 
  document.querySelectorAll('.code-container .copy-btn').forEach(btn => btn.onclick = async () => {
  const label = btn.textContent;
  try { await navigator.clipboard.writeText(btn.parentElement.querySelector('code').textContent); btn.textContent = 'Copied'; }
  catch { btn.textContent = 'Select and copy manually'; }
  setTimeout(() => btn.textContent = label, 1800);
  });

  // For the Code button in github documentation page -> the ideas is to link 2 repo
  document.addEventListener('click', e => document.querySelectorAll('details.dropdown[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; }));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('details.dropdown[open]').forEach(d => d.open = false); });

  // For the slideshow
  document.querySelectorAll('.slideshow').forEach(s => {
  const track = s.querySelector('.slides'), n = track.children.length, dots = s.querySelector('.dots');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const idx = () => Math.round(track.scrollLeft / track.clientWidth);
  const go = i => track.scrollTo({ left: ((i + n) % n) * track.clientWidth, behavior: calm ? 'auto' : 'smooth' });
  const mark = () => [...dots.children].forEach((d, i) => d.setAttribute('aria-current', i === idx()));
  for (let i = 0; i < n; i++) {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('aria-label', 'Slide ' + (i + 1));
    b.onclick = () => go(i); dots.appendChild(b);
  }
  s.querySelector('.prev').onclick = () => go(idx() - 1);
  s.querySelector('.next').onclick = () => go(idx() + 1);
  track.addEventListener('scroll', mark, { passive: true }); mark();
  });
  // Insert inside for each if want auto play
  // let hover = true;
  // s.onmouseenter = () => hover = true; s.onmouseleave = () => hover = false;
  // if (!calm) setInterval(() => { if (!hover && !document.hidden) go(idx() + 1); }, 5000);


  // First jet for the plot of number of points
  document.querySelectorAll(".bars").forEach(chart => {
  const bars = [...chart.querySelectorAll(".bar[data-value]")];
  const vals = bars.map(b => Number(b.dataset.value)).filter(v => v > 0 && Number.isFinite(v));
  if (!vals.length) return;

  const lmin = Math.floor(Math.log10(Math.min(...vals)));
  const lmax = Math.ceil(Math.log10(Math.max(...vals)));
  const fmt = v => v >= 1e9 ? (v / 1e9).toFixed(2) + " B" : (v / 1e6).toFixed(1) + " M";   // défini AVANT usage

  const plot = chart.querySelector(".plot");
  plot.style.setProperty("--n", chart.querySelectorAll(".group").length);

  // axe y : une graduation par puissance de dix
  const axis = document.createElement("div"); axis.className = "yaxis";
  for (let k = lmin; k <= lmax; k++) {
    const t = document.createElement("div"); t.className = "tick";
    t.style.bottom = (100 * (k - lmin) / (lmax - lmin)) + "%";
    t.innerHTML = "<span>10<sup>" + k + "</sup></span>";
    axis.appendChild(t);
  }
  plot.prepend(axis);

  bars.forEach(bar => {
    const v = Number(bar.dataset.value); if (!(v > 0)) return;
    bar.style.setProperty("--h", Math.max(2, 100 * (Math.log10(v) - lmin) / (lmax - lmin)));
    const name = bar.closest(".group").querySelector("p").textContent, s = bar.querySelector("span");
    if (s) s.textContent = name + ": " + fmt(v); else bar.title = name + ": " + fmt(v);   // infobulle au survol
  });

  document.fonts.ready.then(() => {                      // place sous l'axe pour le plus long libellé
    const h = Math.max(...[...chart.querySelectorAll(".group p")].map(p => p.offsetHeight));
    plot.style.marginBottom = (h + 16) + "px";
  });
});

})();
