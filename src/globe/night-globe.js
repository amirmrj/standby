// Night globe from the approved Night Flight design: an orthographic Earth at night with
// great-circle routes, labels and a plane. Inputs come from the itinerary: airports, paths and
// the cancelled connection.
//
// Rendering (adapted from the Night Flight globe.js reference):
//  - #earth   2D canvas: the sky (gradient, stars, atmosphere ring), painted once per layout.
//  - #sphere  WebGL2 canvas: the night map is uploaded once; rotation only changes uniforms.
//  - veil     a stationary CSS gradient that fades the lower globe into the trip tray.
//  - #routes  2D canvas: routes, plane, pins and labels, redrawn in the same frame as the sphere.
// Pointer movement is coalesced to one draw per animation frame and nothing renders at rest.
// Without WebGL2 (or after a lost context) the per-pixel Canvas projection draws the surface.
// Night imagery: NASA Earth Observatory, Black Marble 2016.
import { AIRPORTS } from '../../shared/scenario.js';

const VERTEX = `#version 300 es
void main(){
  vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
  gl_Position=vec4(p,0.,1.);
}`;
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D night;
uniform vec3 center, rotation;
out vec4 color;
void main(){
  vec2 uv=(gl_FragCoord.xy-center.xy)/center.z;
  float k=1.-dot(uv,uv);
  if(k<0.){color=vec4(0.);return;}
  float z=sqrt(k);
  float latitude=asin(clamp(uv.y*rotation.y+z*rotation.z,-1.,1.));
  float longitude=atan(uv.x,z*rotation.y-uv.y*rotation.z)+rotation.x;
  vec2 st=vec2(.5+longitude/6.28318530718,.5-latitude/3.14159265359);
  vec3 rgb=texture(night,st).rgb*255.;
  float city=max(0.,rgb.r-35.);
  float glow=pow(1.-z,4.)*(.65+.35*uv.y-.26*uv.x);
  color=vec4((rgb*vec3(1.08,1.19,1.21)+city*vec3(.52,.21,0.)+vec3(78.,151.,230.)*glow+vec3(3.,5.,12.))/255.,1.);
}`;

export function createNightGlobe({ world, earth, routes, heading, tray, textureUrl, reducedMotion, forceCanvas = false }) {
  const layer = earth, top = routes, ctx = top.getContext('2d'), bg = layer.getContext('2d');
  const pi = Math.PI, rad = pi / 180, tau = pi * 2, { sin, cos, sqrt, atan2, asin } = Math;
  const cities = Object.fromEntries(Object.values(AIRPORTS).map((a) => [a.code, [a.lon, a.lat, a.city]]));
  let from = 'HND', to = 'LHR', paths = [], compare = null, cancelled = [], showOriginal = false;
  let w = 0, h = 0, r, x, y, lon, lat, scale = 1, dpr, drag = null, raf = 0, anim = 0, progress = 1, reduce = reducedMotion, dead = false;
  let trayTop = 0, ceiling = 0, skyValid = false, image = null, tex = null, gl = null, renderGPU = null;
  const listen = new AbortController(), on = { signal: listen.signal };

  // The WebGL surface and the stationary veil sit between the sky and the routes.
  const sphere = document.createElement('canvas'), veil = document.createElement('div');
  sphere.id = 'sphere';
  for (const el of [sphere, veil]) {
    el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    el.setAttribute('aria-hidden', 'true');
    top.before(el);
  }
  veil.style.background = 'linear-gradient(#03091600 46%,#050c1b88 75.16%,#060d1ef7 90.28%,#080f20)';

  function gpuRenderer() {
    if (!gl || gl.isContextLost() || gl.getParameter(gl.MAX_TEXTURE_SIZE) < image.width) return null;
    const program = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type); gl.shaderSource(shader, src); gl.compileShader(shader);
      gl.attachShader(program, shader); gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('Using the Canvas globe:', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    gl.useProgram(program);
    const target = gl.TEXTURE_2D;
    gl.bindTexture(target, gl.createTexture());
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.enable(gl.SCISSOR_TEST);
    const center = gl.getUniformLocation(program, 'center'), rotation = gl.getUniformLocation(program, 'rotation');
    return () => {
      const H = sphere.height;
      // Shade only the disc's bounding box; the rest of the buffer stays transparent.
      const left = Math.max(0, Math.floor((x - r) * dpr) - 1), right = Math.min(sphere.width, Math.ceil((x + r) * dpr) + 1);
      const low = Math.max(0, Math.floor(H - (y + r) * dpr) - 1), high = Math.min(H, Math.ceil(H - (y - r) * dpr) + 1);
      gl.viewport(0, 0, sphere.width, H);
      gl.scissor(0, 0, sphere.width, H); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      if (right <= left || high <= low) return;
      gl.scissor(left, low, right - left, high - low);
      gl.uniform3f(center, x * dpr, H - y * dpr, r * dpr);
      gl.uniform3f(rotation, lon * rad, cos(lat * rad), sin(lat * rad));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
  }
  function lost(e) { e.preventDefault(); renderGPU = null; sphere.hidden = true; skyValid = false; draw(); }
  function restored() { renderGPU = gpuRenderer(); sphere.hidden = !renderGPU; skyValid = false; draw(); }

  const loaded = (async () => {
    image = new Image(); image.src = textureUrl;
    await image.decode();
    if (dead) return;
    if (!forceCanvas) try { gl = sphere.getContext('webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: true }); } catch { gl = null; }
    renderGPU = gpuRenderer();
    sphere.hidden = !renderGPU;
    sphere.addEventListener('webglcontextlost', lost, on);
    sphere.addEventListener('webglcontextrestored', restored, on);
    draw();
  })();

  function home() { lon = (cities[from][0] + cities[to][0]) / 2; lat = 11; scale = 1; }
  // Layout: read the DOM and size canvases only when something changed, never while dragging.
  function view() {
    const previous = [w, h, dpr, r, y];
    w = top.clientWidth; h = top.clientHeight;
    dpr = Math.min(2, Math.max(window.devicePixelRatio, 1.5));
    x = w * 0.5;
    const box = top.getBoundingClientRect();
    const headingBottom = heading.getBoundingClientRect().bottom - box.top;
    trayTop = tray.getBoundingClientRect().top - box.top;
    ceiling = headingBottom + 5;
    const horizon = headingBottom + Math.min(42, h * 0.043);
    const base = Math.max(60, Math.min(w * 0.573, (trayTop - horizon - 40) / 0.757));
    y = horizon + base;
    r = base * scale;
    if (w === previous[0] && h === previous[1] && dpr === previous[2] && r === previous[3] && y === previous[4]) return;
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    for (const canvas of [layer, top, sphere]) {
      if (canvas.width !== cw) canvas.width = cw;
      if (canvas.height !== ch) canvas.height = ch;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bg.setTransform(dpr, 0, 0, dpr, 0, 0);
    skyValid = false;
  }
  function sky() {
    const c = bg;
    const space = c.createRadialGradient(x, y, r * 0.66, x, y, r * 1.6);
    space.addColorStop(0, '#1d4386'); space.addColorStop(0.47, '#091833'); space.addColorStop(1, '#030814'); c.fillStyle = space; c.fillRect(0, 0, w, h);
    let seed = 88; const random = () => ((seed = seed * 16807 % 2147483647) / 2147483647);
    for (let j = 0; j < w * h / 520; j++) { const s = random() ** 4 * 1.45 + 0.35; c.fillStyle = 'rgba(223,235,255,' + (0.08 + random() * 0.68) + ')'; c.fillRect(w * random(), h * random(), s, s); }
    const outer = c.createRadialGradient(x, y, r - 0.5, x, y, r * 1.14);
    for (const [k, col] of [[0, '#bddfff'], [0.017, '#549fff'], [0.07, '#3477ed99'], [0.25, '#2267eb35'], [1, '#1456f200']]) outer.addColorStop(k, col);
    c.fillStyle = outer; c.fillRect(0, 0, w, h);
    skyValid = true;
  }

  // Canvas fallback: the per-pixel projection, at a lighter sample density while dragging.
  let buffer = null, bufferImage = null;
  function cpu(fast) {
    if (!tex) {
      const s = document.createElement('canvas'); s.width = image.width; s.height = image.height;
      const c = s.getContext('2d'); c.drawImage(image, 0, 0);
      tex = { data: c.getImageData(0, 0, image.width, image.height).data, w: image.width, h: image.height };
    }
    const left = Math.max(x - r, 0), up = Math.max(y - r, 0), cssW = Math.min(w, x + r) - left, cssH = Math.min(h, y + r) - up;
    const s = fast ? Math.min(dpr, Math.max(0.5, sqrt(250000 / Math.max(1, cssW * cssH)))) : dpr;
    const ww = Math.ceil(cssW * s), hh = Math.ceil(cssH * s);
    if (ww <= 0 || hh <= 0) return;
    if (!buffer || buffer.width !== ww || buffer.height !== hh) {
      buffer = document.createElement('canvas'); buffer.width = ww; buffer.height = hh;
      bufferImage = buffer.getContext('2d').createImageData(ww, hh);
    }
    const out = bufferImage.data;
    out.fill(0);
    const cl = cos(lat * rad), sl = sin(lat * rad), L = lon * rad, tw = tex.w, th = tex.h, px = tex.data;
    for (let b = 0; b < hh; b++) {
      const v = (y - up - b / s) / r, vcl = v * cl, vsl = v * sl, vv = v * v;
      for (let a = 0; a < ww; a++) {
        const u = (a / s + left - x) / r, k = 1 - u * u - vv;
        if (k < 0) continue;
        const z = sqrt(k), ph = asin(vcl + z * sl), lm = atan2(u, z * cl - vsl) + L;
        const X = (((lm / tau + 1.5) * tw) | 0) % tw, Y = ((0.5 - ph / pi) * th) | 0;
        const at = (Y * tw + X) * 4, p = (b * ww + a) * 4;
        const glow = (1 - z) ** 4, sun = 0.65 + 0.35 * v - 0.26 * u, blue = glow * sun, cityLight = Math.max(0, px[at] - 35);
        out[p] = px[at] * 1.08 + cityLight * 0.52 + 78 * blue + 3;
        out[p + 1] = px[at + 1] * 1.19 + cityLight * 0.21 + 151 * blue + 5;
        out[p + 2] = px[at + 2] * 1.21 + 230 * blue + 12;
        out[p + 3] = 255;
      }
    }
    buffer.getContext('2d').putImageData(bufferImage, 0, 0);
    bg.drawImage(buffer, left, up, ww / s, hh / s);
  }

  function draw(moving = false) {
    if (!image?.naturalWidth || dead || !top.clientWidth) return;
    if (!moving) view();
    if (!w || !h) return;
    if (!skyValid) sky();
    if (renderGPU) renderGPU();
    else cpu(moving);
    overlay();
  }
  function project(pt) {
    const a = (pt[0] - lon) * rad, b = pt[1] * rad, t = lat * rad;
    const l = cos(b) * cos(a);
    return [x + r * cos(b) * sin(a), y - r * (sin(b) * cos(t) - l * sin(t)), sin(b) * sin(t) + l * cos(t)];
  }
  function circle(c, cx, cy, cr) { c.beginPath(); c.arc(cx, cy, cr, 0, tau); }
  function arc(a, b, lift) {
    const v = (pt) => { const l = pt[0] * rad, p = pt[1] * rad; return [cos(l) * cos(p), sin(l) * cos(p), sin(p)]; };
    const A = v(cities[a]), B = v(cities[b]), d = Math.acos(Math.min(1, A.reduce((sum, j, i) => sum + j * B[i], 0)));
    return Array.from({ length: 101 }, (_, i) => {
      const t = i / 100, [m, n, o] = A.map((j, k) => (j * sin((1 - t) * d) + B[k] * sin(t * d)) / sin(d));
      const [ax, ay, z] = project([atan2(n, m) / rad, asin(o) / rad]);
      return [ax, ay - lift * r * sin(t * pi), z];
    });
  }
  // A path of airport codes: the long first leg arcs higher than the short European hop.
  const route = (codes) => codes.slice(1).flatMap((code, i) => arc(codes[i], code, i === 0 ? (codes.length > 2 ? 0.105 : 0.12) : 0.045));
  function overlay() {
    if (!image?.naturalWidth || !w || dead) return;
    const c = ctx, small = w < 610, ink = '#fff';
    c.clearRect(0, 0, w, h);
    function trace(p, clr, width, dash = [], limit = 1) {
      c.beginPath(); let last = false;
      for (const [ax, ay, z] of p.slice(0, Math.ceil(limit * p.length))) { if (z >= 0) last ? c.lineTo(ax, ay) : c.moveTo(ax, ay); last = z >= 0; }
      c.setLineDash(dash); c.lineWidth = width; c.strokeStyle = clr; c.stroke(); c.setLineDash([]);
    }
    if (showOriginal) for (const [a, b] of cancelled) trace(arc(a, b, 0), a === from ? '#ffc59094' : '#ffb379', a === from ? 1.4 : 1.8, [5, 5]);
    const comparing = compare && compare.map((p) => p.join()).join('|') !== paths.map((p) => p.join()).join('|');
    if (comparing) for (const p of compare) trace(route(p), '#97d0ff', 1.8, [5, 5]);
    c.shadowColor = '#4994ff'; c.shadowBlur = 8;
    for (const p of paths) trace(route(p), ink, 2.3, [], Math.min(1, progress * 1.15));
    c.shadowBlur = 0;
    if (paths.length) {
      const p = arc(paths[0][0], paths[0][1], paths[0].length > 2 ? 0.105 : 0.12);
      const j = Math.max(0, Math.min(98, Math.round(44 * progress))), [px, py, pz] = p[j], f = p[j + 1];
      if (pz > 0 && progress > 0.03) {
        const angle = atan2(f[1] - py, f[0] - px);
        c.save(); c.translate(px, py); c.rotate(angle); const size = small ? 0.72 : 1;
        c.scale(size, size); c.fillStyle = ink; c.strokeStyle = '#10234a'; c.lineWidth = 2; c.lineJoin = 'round';
        c.stroke(PLANE); c.fill(PLANE); c.restore();
      }
    }
    const placed = [];
    const vias = [...new Set(paths.flatMap((p) => p.slice(1, -1)))];
    const keys = [...vias, to, from];
    const cancelledStops = [...new Set(cancelled.flat())].filter((k) => k !== from && k !== to);
    if (showOriginal) keys.push(...cancelledStops.filter((k) => !keys.includes(k)));
    const alts = comparing ? [...new Set(compare.flatMap((p) => p.slice(1, -1)))].filter((k) => !keys.includes(k)) : [];
    keys.push(...alts);
    const pins = keys.map((key) => project(cities[key]));
    for (const [index, key] of keys.entries()) {
      const [ax, ay, z] = pins[index];
      if (z < 0 || ay > trayTop || ax < 0 || ax > w || ay < 0) continue;
      const cancel = showOriginal && cancelledStops.includes(key) && !vias.includes(key), alt = alts.includes(key);
      const col = cancel ? '#ffb179' : alt ? '#92cbff' : ink;
      circle(c, ax, ay, small ? 8 : 11); c.fillStyle = cancel ? '#ffb17940' : '#85bfff55'; c.fill();
      circle(c, ax, ay, small ? 4.2 : 5); c.lineWidth = 2.4; c.strokeStyle = col; c.fillStyle = '#102755'; c.fill(); c.stroke();
      const name = cities[key][2], font = small ? 15 : 19;
      c.font = '700 ' + font + 'px Geist';
      const wid = c.measureText(name).width + 12, dy = small ? 25 : 31;
      const above = (vias.includes(key) || alt) && cities[key][1] > 45;
      const dx = key === to ? -18 : cancel ? -22 : 0;
      const positions = [[dx, above ? -dy : dy], [dx, above ? dy : -dy], [-wid / 2 - 12, 0], [wid / 2 + 12, 0], [dx + 42, dy], [dx - 35, -dy]];
      for (const [sx, sy] of positions) {
        const lx = Math.max(wid / 2 + 5, Math.min(w - wid / 2 - 5, ax + sx)), ly = ay + sy;
        const codeY = ly + (sy < 0 ? -18 : 18);
        const cy = (ly + codeY) / 2;
        if (cy - 19 < ceiling || cy + 20 > trayTop || placed.some(([a, b, l]) => Math.abs(lx - a) < (wid + l) / 2 && Math.abs(cy - b) < 42)) continue;
        if (pins.some(([a, b, k]) => k >= 0 && Math.abs(lx - a) < wid / 2 + 4 && Math.abs(cy - b) < 24)) continue;
        placed.push([lx, cy, wid]);
        c.textAlign = 'center'; c.textBaseline = 'middle';
        c.shadowColor = '#020812'; c.shadowBlur = 6; c.strokeStyle = '#061227ad'; c.lineWidth = 3; c.strokeText(name, lx, ly);
        c.fillStyle = col; c.fillText(name, lx, ly);
        c.font = '500 ' + (small ? 10 : 12) + 'px Mono'; c.fillStyle = cancel || alt ? col : '#dceaff';
        c.strokeText(key, lx, codeY); c.fillText(key, lx, codeY); c.shadowBlur = 0;
        break;
      }
    }
  }

  function rotate(dx, dy) { lon = ((lon + dx + 540) % 360) - 180; lat = Math.max(-80, Math.min(80, lat + dy)); }
  // One draw per frame, however many pointer events arrive.
  function queue(moving) {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; draw(moving); });
  }
  top.addEventListener('pointerdown', (e) => {
    if (!r || drag || !e.isPrimary || e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
    top.setPointerCapture(e.pointerId);
  }, on);
  top.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    rotate((drag.x - e.clientX) * 70 / r, (e.clientY - drag.y) * 70 / r);
    drag.x = e.clientX; drag.y = e.clientY;
    queue(true);
  }, on);
  const release = (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    drag = null;
    // The GPU already drew the last move at full resolution: nothing to redraw. The Canvas
    // fallback sharpens its lighter drag frame once, on the next frame.
    if (!renderGPU) { cancelAnimationFrame(raf); raf = 0; queue(false); }
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) top.addEventListener(type, release, on);
  top.addEventListener('keydown', (e) => {
    const i = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].indexOf(e.key);
    if (i >= 0) { e.preventDefault(); rotate([-6, 6, 0, 0][i], [0, 0, 6, -6][i]); draw(); }
  }, on);
  top.addEventListener('dblclick', () => { home(); draw(); }, on);
  // Layout changes (window, heading wrap, tray height) re-measure once per frame.
  const ro = new ResizeObserver(() => { if (!drag) { cancelAnimationFrame(raf); raf = 0; queue(false); } });
  for (const el of [world, heading, tray]) ro.observe(el);
  home();

  function zoom(n) { if (!n) home(); else scale = Math.min(1.6, Math.max(0.68, scale + 0.16 * n)); draw(); }
  /** spec: { from, to, paths: [[codes]], cancelled: [[a, b]], label } */
  function set(spec, animate = true) {
    const key = JSON.stringify([spec.from, spec.to, spec.paths]);
    const same = key === set.last;
    set.last = key;
    from = spec.from; to = spec.to; paths = spec.paths; cancelled = spec.cancelled ?? [];
    top.setAttribute('aria-label', `${spec.label}. Drag or use arrow keys to rotate. Double-click to recenter.`);
    if (same) { overlay(); return; }
    compare = null; home();
    cancelAnimationFrame(anim);
    const start = performance.now(); progress = animate && !reduce ? 0 : 1; draw();
    function tick() { progress = 1 - (1 - Math.min(1, Math.max(0, (performance.now() - start) / 790))) ** 3; overlay(); if (progress < 1) anim = requestAnimationFrame(tick); }
    if (!progress) anim = requestAnimationFrame(tick);
  }
  return {
    loaded, set, zoom,
    hint(p) { compare = p; overlay(); },
    original(on) { showOriginal = on; overlay(); },
    setReducedMotion(v) { reduce = v; },
    /** For the preview tests: which surface renderer is active. */
    renderer: () => (renderGPU ? 'webgl2' : 'canvas'),
    destroy() {
      dead = true; drag = null;
      ro.disconnect(); listen.abort();
      cancelAnimationFrame(raf); cancelAnimationFrame(anim);
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      sphere.remove(); veil.remove();
      tex = null; buffer = bufferImage = null;
    },
  };
}

const PLANE = typeof Path2D === 'function'
  ? new Path2D('M16 0 Q15 -2.5 10 -2.5 L4 -2.5 L-4 -14 L-7 -14 L-4 -2.5 L-11 -2 L-14 -6 L-16 -6 L-15 0 L-16 6 L-14 6 L-11 2 L-4 2.5 L-7 14 L-4 14 L4 2.5 L10 2.5 Q15 2.5 16 0')
  : null;
