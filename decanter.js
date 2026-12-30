/* A glass decanter with wine you can pour and slosh.

   The wine is a small particle fluid (JS). The glass is a fragment shader: the
   decanter is a solid of revolution, so each pixel's surface direction is known
   exactly, and is used to bend whatever is behind it.

   const scene = createDecanter(canvas, { onPoured })
   scene.pour() / scene.reset() / scene.fill() / scene.view() / scene.active
   Returns null without WebGL 2.

   Units: the decanter's widest radius is 1, y is up, the table is y = 0. */
function createDecanter(canvas, { onPoured = () => {} } = {}) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl) return null;
  const float = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');

  /* ---------- shape ---------- */
  const SHAPE = [[0, 0.5], [0.05, 0.54], [0.1, 0.58], [0.15, 0.67], [0.2, 0.8], [0.3, 0.95], [0.4, 1], [0.5, 0.955],
    [0.6, 0.82], [0.7, 0.63], [0.8, 0.46], [0.9, 0.35], [1, 0.29], [1.2, 0.252], [1.5, 0.262], [1.8, 0.292], [2.14, 0.31], [2.8, 0.31]];
  const ROWS = 512, TOP = 2.8, WALL = 0.028, FLOOR = 0.12, RIM = 2.14;
  const radius = new Float32Array(ROWS), slope = new Float32Array(ROWS);
  for (let i = 0; i < ROWS; i++) { // smooth curve through the points above
    const y = i / (ROWS - 1) * TOP;
    let k = 0;
    while (k < SHAPE.length - 2 && SHAPE[k + 1][0] < y) k++;
    const m = (j) => {
      const a = SHAPE[Math.max(0, j - 1)], b = SHAPE[Math.min(SHAPE.length - 1, j + 1)];
      return (b[1] - a[1]) / (b[0] - a[0]);
    };
    const [y0, r0] = SHAPE[k], [y1, r1] = SHAPE[k + 1], d = y1 - y0, t = (y - y0) / d, t2 = t * t, t3 = t2 * t;
    radius[i] = (2 * t3 - 3 * t2 + 1) * r0 + (t3 - 2 * t2 + t) * d * m(k) + (3 * t2 - 2 * t3) * r1 + (t3 - t2) * d * m(k + 1);
  }
  for (let pass = 0; pass < 6; pass++) for (let i = 1; i < ROWS - 1; i++) radius[i] = (radius[i - 1] + 2 * radius[i] + radius[i + 1]) / 4;
  for (let i = 0; i < ROWS; i++) {
    const a = Math.max(0, i - 1), b = Math.min(ROWS - 1, i + 1);
    slope[i] = (radius[b] - radius[a]) / ((b - a) / (ROWS - 1) * TOP);
  }
  const row = (y) => Math.max(0, Math.min(ROWS - 1, Math.round(y / TOP * (ROWS - 1))));

  /* ---------- wine ---------- */
  const MAX = 2000, SERVING = 1750, H = 0.066, GRAVITY = 9 / 14400;
  const POURING = 0, CLINGING = 1, LOOSE = 2;
  const LANES = [-0.93, -0.5, 0.04, 0.55, 0.94];
  const x = new Float32Array(MAX), y = new Float32Array(MAX), px = new Float32Array(MAX), py = new Float32Array(MAX);
  const density = new Float32Array(MAX), kind = new Uint8Array(MAX), lane = new Uint8Array(MAX), wait = new Uint8Array(MAX);
  const fork = new Uint8Array(MAX), stray = new Float32Array(MAX), bulk = new Float32Array(MAX); // which branch, how far off it, how big
  let n = 0, poured = 0, pouring = false, clock = 0, angle = 0, spin = 0, lean = 0;
  const bottle = { x: 2.6, y: 4.2, a: 1.2, t: 0 };
  const COLS = 64, surface = new Float32Array(COLS).fill(FLOOR - 0.1);
  let wet = 0, stir = 0;

  // world <-> decanter, which rocks about its foot
  const toLocal = (wx, wy) => { const c = Math.cos(angle), s = Math.sin(angle); return [wx * c + wy * s, -wx * s + wy * c]; };
  const toWorld = (lx, ly) => { const c = Math.cos(angle), s = Math.sin(angle); return [lx * c - ly * s, lx * s + ly * c]; };

  function emit() {
    const [lx, ly] = toLocal(bottle.x + 0.01 + (Math.random() - 0.5) * 0.03, bottle.y - 0.1 + (Math.random() - 0.5) * 0.03);
    x[n] = lx; y[n] = ly; px[n] = lx + 0.0052; py[n] = ly + 0.003;
    kind[n] = POURING; lane[n] = (Math.random() * LANES.length) | 0;
    // flow surges between branches, so each one swells, thins and breaks up
    fork[n] = (Math.sin(clock * 2.3 + lane[n] * 1.9) + Math.random() * 2.4 - 1.2 > 0 ? 1 : 0) | (Math.sin(clock * 3.7 + lane[n] * 2.7) + Math.random() * 2.4 - 1.2 > 0 ? 2 : 0);
    stray[n] = (Math.random() + Math.random() - 1) * 0.07; bulk[n] = Math.random() ** 2; wait[n] = 0; n++; poured++;
  }

  // Where a trickle wants to be across the glass (-1..1): each stream forks twice on the way down.
  const ease = (t) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
  function course(i, h) {
    const l = lane[i], a = fork[i] & 1 ? 1 : -1, b = fork[i] & 2 ? 1 : -1, id = l * 4 + fork[i];
    const first = 1.72 - 0.16 * ((l * 3) % 5) / 2 + 0.07 * Math.sin(clock * 0.7 + l * 2), second = first - 0.42 - 0.09 * ((id * 7) % 5);
    const wander = 0.055 * Math.sin(h * 7.5 + id * 2.4 + clock * 0.8) + 0.03 * Math.sin(h * 17 + id * 4.1 - clock * 1.7);
    const at = LANES[l] * 0.93 + a * 0.15 * ease((first - h) / 0.5) + b * 0.085 * ease((second - h) / 0.45) + stray[i] * (1 + ease((1.9 - h) * -4 + 1)) + wander;
    return Math.max(-0.97, Math.min(0.97, at));
  }

  const cells = new Map(), pairs = [];
  function relax() { // double density relaxation (Clavet et al. 2005)
    cells.clear(); pairs.length = 0;
    for (let i = 0; i < n; i++) {
      density[i] = 0; near[i] = 0;
      if (kind[i] !== LOOSE) continue;
      const cx = Math.floor(x[i] / H) + 500, cy = Math.floor(y[i] / H) + 500;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const cell = cells.get((cx + a) * 1000 + cy + b);
        if (cell) for (const j of cell) {
          const dx = x[j] - x[i], dy = y[j] - y[i], d2 = dx * dx + dy * dy;
          if (d2 >= H * H) continue;
          const d = Math.sqrt(d2) || 1e-5, q = 1 - d / H;
          density[i] += q * q; density[j] += q * q; near[i] += q * q * q; near[j] += q * q * q;
          pairs.push(i, j, q, dx / d, dy / d);
        }
      }
      const key = cx * 1000 + cy, own = cells.get(key);
      if (own) own.push(i); else cells.set(key, [i]);
    }
    for (let k = 0; k < pairs.length; k += 5) {
      const i = pairs[k], j = pairs[k + 1], q = pairs[k + 2], ux = pairs[k + 3], uy = pairs[k + 4];
      const p = 0.006 * (density[i] + density[j] - 2 * REST), pn = 0.012 * (near[i] + near[j]);
      const push = Math.min(0.12, p * q + pn * q * q) * H * 0.5;
      // a little viscosity: neighbours drift towards the same speed
      const vx = (x[j] - px[j]) - (x[i] - px[i]), vy = (y[j] - py[j]) - (y[i] - py[i]), mu = 0.018 * q;
      const mx = ux * push - vx * mu, my = uy * push - vy * mu;
      x[i] -= mx; y[i] -= my; x[j] += mx; y[j] += my;
    }
  }
  const near = new Float32Array(MAX), REST = 2.2;

  function contain(i) {
    if (y[i] < FLOOR) { y[i] = FLOOR; px[i] += (x[i] - px[i]) * 0.02; }
    const k = row(y[i]), side = x[i] < 0 ? -1 : 1, len = Math.hypot(1, slope[k]);
    const over = (Math.abs(x[i]) - radius[k] + WALL + 0.012) / len;
    if (over > 0) { x[i] -= side * over / len; y[i] += slope[k] * over / len; }
  }

  function step() {
    clock += 1 / 120;
    spin += ((lean - angle) * 60 - spin * 5) / 120;
    angle += spin / 120;
    const gx = -Math.sin(angle) * GRAVITY - spin * 0.00012, gy = -Math.cos(angle) * GRAVITY;

    // the bottle swings in, tips, and leaves again
    const want = pouring ? 1 : 0;
    bottle.t += Math.max(-1 / 150, Math.min(1 / 190, want - bottle.t));
    const e = bottle.t * bottle.t * (3 - 2 * bottle.t);
    bottle.x = 0.26 + (1 - e) * 2.1; bottle.y = 3.02 + (1 - e) * 0.9; bottle.a = 0.3 + (1 - e) * 0.75;
    if (pouring && bottle.t >= 1) {
      emit(); if (Math.random() < 0.45) emit();
      if (poured >= SERVING || n >= MAX) { pouring = false; }
    }

    for (let i = 0; i < n; i++) {
      if (wait[i]) { if (--wait[i] === 0) { // out of the aerator, onto the glass
        const a = LANES[lane[i]] + stray[i] * 3;
        x[i] = px[i] = a * 0.22; y[i] = 1.93 + Math.random() * 0.02; py[i] = y[i] + 0.002; px[i] -= a * 0.004; kind[i] = CLINGING;
      } continue; }
      let vx = x[i] - px[i], vy = y[i] - py[i];
      if (kind[i] === CLINGING) {
        const goal = course(i, y[i]) * (radius[row(y[i])] - WALL);
        vx = vx * 0.8 + (goal - x[i]) * 0.045;
        vy *= 0.900 + 0.040 * bulk[i]; // fat drops outrun thin ones
        if (y[i] < 0.66 || y[i] < level(x[i]) + 0.1) { kind[i] = LOOSE; if (Math.random() < 0.07) { vy = 0.006 + Math.random() * 0.006; vx += (Math.random() - 0.5) * 0.012; } }
      }
      px[i] = x[i]; py[i] = y[i];
      const cap = 0.028, sp = Math.hypot(vx, vy), f = (sp > cap ? cap / sp : 1) * 0.9985;
      x[i] += vx * f + gx; y[i] += vy * f + gy;
      if (kind[i] === POURING && y[i] < 2.42) wait[i] = 30 + Math.random() * 4;
    }
    relax();
    for (let i = 0; i < n; i++) if (!wait[i] && kind[i] !== POURING) contain(i);
    if (n && poured >= SERVING && !pouring && !done && !kind.subarray(0, n).some((k) => k !== LOOSE)) { done = true; onPoured(); }
  }
  let done = false;

  const level = (lx) => surface[Math.max(0, Math.min(COLS - 1, Math.round((lx + 1) / 2 * (COLS - 1))))];
  const tops = new Float32Array(COLS), tmp = new Float32Array(COLS);
  function findSurface(rate) { // the pool's surface, from the highest packed particle in each column
    tops.fill(-1);
    let pool = 0;
    for (let i = 0; i < n; i++) {
      if (kind[i] !== LOOSE || density[i] < REST * 0.55) continue;
      pool++;
      const c = Math.round((x[i] + 1) / 2 * (COLS - 1));
      for (let k = Math.max(0, c - 1); k <= Math.min(COLS - 1, c + 1); k++) tops[k] = Math.max(tops[k], y[i] + 0.008);
    }
    let sum = 0, m = 0;
    for (const t of tops) if (t > 0) { sum += t; m++; }
    const mean = m ? sum / m : FLOOR - 0.05;
    for (let c = 0; c < COLS; c++) if (tops[c] < 0) { // outside the pool: carry on from its edge
      let v = mean;
      for (let d = 1; d < COLS; d++) {
        if (c - d >= 0 && tops[c - d] > 0) { v = tops[c - d]; break; }
        if (c + d < COLS && tops[c + d] > 0) { v = tops[c + d]; break; }
      }
      tmp[c] = v;
    } else tmp[c] = tops[c];
    for (let pass = 0; pass < 14; pass++) for (let c = 0; c < COLS; c++) {
      tops[c] = (tmp[Math.max(0, c - 1)] + tmp[c] * 2 + tmp[Math.min(COLS - 1, c + 1)]) / 4;
      if (c === COLS - 1) tmp.set(tops);
    }
    for (let c = 0; c < COLS; c++) surface[c] += (tmp[c] - surface[c]) * rate;
    const target = Math.min(1, pool / 90);
    wet += (target - wet) * rate;
    let falling = 0;
    for (let i = 0; i < n; i++) if (kind[i] === CLINGING) falling++;
    stir += (Math.min(1, falling / 60 + Math.abs(spin) * 1.5) - stir) * rate * 0.3;
  }

  /* ---------- shaders ---------- */
  function build(vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, '#version 300 es\nprecision highp float;\n' + src); gl.compileShader(s); gl.attachShader(p, s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s));
    }
    gl.linkProgram(p);
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const { name } = gl.getActiveUniform(p, i); u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }
  const SCREEN = 'void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0., 1.); }';

  // The room: fairy lights out of focus, a warm glow, a dark table.
  const room = build(SCREEN, `
    uniform vec2 res, mid; uniform float scale; out vec4 o;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    void main() {
      vec2 p = (gl_FragCoord.xy - mid) / scale;
      vec3 c = mix(vec3(.030, .075, .062), vec3(.012, .030, .034), smoothstep(0., 4., p.y));
      c += vec3(1., .56, .26) * .62 * exp(-dot((p - vec2(0., 1.15)) * vec2(.8, .72), (p - vec2(0., 1.15)) * vec2(.8, .72)));
      for (int l = 0; l < 3; l++) {
        float size = .62 - float(l) * .13;
        vec2 g = p / size + float(l) * 7.3, id = floor(g);
        for (int a = -1; a <= 1; a++) for (int b = -1; b <= 1; b++) {
          vec2 k = id + vec2(a, b); float h = hash(k + float(l));
          if (h < .52) continue;
          vec2 at = k + .5 + .7 * (vec2(hash(k + 3.1), hash(k + 8.7)) - .5);
          float d = length(g - at), r = .13 + .2 * hash(k + 5.5);
          float disc = smoothstep(r, r - .07, d) * (.55 + .30 * smoothstep(r * .5, r, d));
          vec3 tint = h > .9 ? vec3(1., .25, .16) : h > .82 ? vec3(.35, .8, .5) : vec3(1., .70, .34);
          c += tint * disc * (.10 + .34 * hash(k + 1.9)) * smoothstep(.25, .8, at.y * size - float(l) * 7.3 * size);
        }
      }
      float table = smoothstep(.34, .22, p.y);
      vec3 wood = vec3(.105, .050, .030) + vec3(.40, .19, .08) * exp(-dot(p * vec2(.75, 1.9), p * vec2(.75, 1.9)));
      wood *= .93 + .07 * sin(p.y * 90. + sin(p.x * 2.) * 3.);
      c = mix(c, wood, table);
      o = vec4(sqrt(c), 1.);
    }`);

  const splat = build(`
    layout(location = 0) in vec4 at; // position, velocity
    layout(location = 1) in float size;
    uniform vec2 res, mid; uniform float scale; out vec2 q;
    void main() {
      q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2. - 1.;
      float sp = length(at.zw);
      vec2 d = sp > .0001 ? at.zw / sp : vec2(0., 1.);
      vec2 w = at.xy + size * (d * q.y * (1. + min(2.6, sp * 260.)) + vec2(-d.y, d.x) * q.x);
      gl_Position = vec4((w * scale + mid) / res * 2. - 1., 0., 1.);
    }`, 'in vec2 q; out vec4 o; void main() { float a = max(0., 1. - dot(q, q)); o = vec4(a * a * .62); }');

  const glass = build(SCREEN, `
    uniform sampler2D back, wine, shape, pool;
    uniform vec2 res, mid; uniform float scale, angle, wet, stir, time; uniform vec3 bottle;
    out vec4 o;
    const float WALL = ${WALL}, FLOOR = ${FLOOR}, RIM = ${RIM};
    float px;

    vec2 prof(float y) { // radius, slope
      float f = clamp(y / ${TOP.toFixed(1)}, 0., 1.) * ${ROWS - 1}.; int i = int(f);
      return mix(texelFetch(shape, ivec2(i, 0), 0).rg, texelFetch(shape, ivec2(min(i + 1, ${ROWS - 1}), 0), 0).rg, fract(f));
    }
    float level(float x) {
      float f = clamp(x * .5 + .5, 0., 1.) * ${COLS - 1}.; int i = int(f); float t = fract(f);
      return mix(texelFetch(pool, ivec2(i, 0), 0).r, texelFetch(pool, ivec2(min(i + 1, ${COLS - 1}), 0), 0).r, t * t * (3. - 2. * t));
    }
    vec3 behind(vec2 p, float blur) { vec3 c = textureLod(back, (p * scale + mid) / res, blur).rgb; return c * c; }
    // see through something that bends light, splitting the colours slightly
    vec3 bent(vec2 p, vec2 off, float blur) {
      return vec3(behind(p + off * .93, blur).r, behind(p + off, blur).g, behind(p + off * 1.08, blur).b);
    }
    float bar(float v, float a, float b, float s) { return smoothstep(a - s, a + s, v) * smoothstep(b + s, b - s, v); }
    // the studio lights that show up as highlights
    vec3 lights(vec3 n) {
      vec3 r = reflect(vec3(0., 0., -1.), n);
      vec3 c = vec3(1., .97, .92) * 1.5 * bar(n.x, -.66, -.42, .03) * bar(n.y, -.42, .50, .10);
      c += vec3(1., .86, .68) * .9 * bar(n.x, .56, .64, .015) * bar(n.y, -.45, .45, .1);
      c += vec3(1., .75, .45) * .22 * smoothstep(.2, .95, r.y);
      return c;
    }
    float hash(vec2 v) { return fract(sin(dot(v, vec2(127.1, 311.7))) * 43758.5453); }
    // a rope of wine: a curved lens, dark at its rim, with light gathered on the side away from the lamp
    vec3 rope(vec2 w, vec3 n, float f) {
      float th = .13 + .75 * smoothstep(.35, 1.9, f);
      vec3 c = bent(w, -n.xy * .5, .5) * exp(-th * vec3(1.25, 6.0, 5.0)) * 1.5 + vec3(.022, .0004, .0025);
      c *= mix(.55, 1., smoothstep(.32, .60, f));
      c += vec3(.80, .035, .035) * .42 * pow(max(0., dot(n.xy, vec2(.62, -.55))), 1.6) * smoothstep(.36, .6, f);
      vec3 r = reflect(-normalize(vec3(-.5, .6, .75)), n);
      c += vec3(1., .90, .84) * .60 * smoothstep(.93, .995, r.z);
      c += vec3(1., .80, .66) * .30 * smoothstep(.955, .99, dot(n, normalize(vec3(.72, .1, .68))));
      return c;
    }
    float noise(vec2 v) {
      vec2 i = floor(v), t = fract(v); t = t * t * (3. - 2. * t);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), t.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), t.x), t.y);
    }
    // thickness of falling wine: the particles, pulled about and streaked by the flow
    float film(vec2 w) {
      float f = texture(wine, (w * scale + mid) / res).r;
      if (f < .01) return f;
      float a = noise(vec2(w.x * 22., w.y * 5. + time * 4.)), b = noise(vec2(w.x * 60. + 9., w.y * 8. + time * 6.));
      f = texture(wine, ((w + vec2(a - .5, b - .5) * vec2(.014, .008)) * scale + mid) / res).r;
      return f * (.78 + .30 * a + .18 * b);
    }
    float inside(float d) { return clamp(d / px + .5, 0., 1.); }

    void main() {
      px = 1. / scale;
      vec2 w = (gl_FragCoord.xy - mid) / scale;
      vec3 col = behind(w, 0.);

      // contact shadow, and ruby light thrown on the table through the wine
      vec2 s = (w - vec2(0., -.03)) / vec2(.74, .085);
      col *= 1. - .78 * exp(-dot(s, s) * 1.1);
      s = (w - vec2(.12, -.17)) / vec2(.85, .13);
      col += vec3(.20, .006, .012) * wet * exp(-dot(s, s) * 1.6);
      s = (w - vec2(.1, -.15)) / vec2(.34, .035);
      col += vec3(.8, .16, .08) * (.10 + .16 * wet) * exp(-dot(s, s));

      float ca = cos(angle), sa = sin(angle);
      vec2 p = vec2(w.x * ca + w.y * sa, -w.x * sa + w.y * ca);

      float f = film(w), tx = max(.0065, 1.5 * px);
      vec2 grad = vec2(0.);
      if (f > .02) grad = vec2(film(w + vec2(tx, 0.)) - film(w - vec2(tx, 0.)), film(w + vec2(0., tx)) - film(w - vec2(0., tx)));
      vec3 ns = normalize(vec3(-grad * 1.5, .62));
      float stream = smoothstep(.30, .46, f);

      /* ----- decanter ----- */
      vec2 pr = prof(p.y);
      float R = pr.x, y0 = p.y;
      float ax = abs(p.x), d = (R - ax) / sqrt(1. + pr.y * pr.y);
      d = min(d, y0 + .05 * sqrt(max(0., 1. - ax * ax / (R * R)))); // the foot, seen from slightly above
      float body = inside(d) * inside(RIM - y0);
      if (body > 0. || (f > .02 && y0 < RIM)) {
        float t = clamp(p.x / max(R, .001), -1., 1.), z = sqrt(max(0., 1. - t * t));
        vec3 n = normalize(vec3(t, -pr.y, z + .02));
        float k = 1. - n.z;
        vec2 off = -n.xy * (.10 + .75 * k * k);
        vec3 c = bent(w, off, 2. * k);
        c *= mix(vec3(1.), vec3(.50, .60, .58), smoothstep(.25, 1., k));
        c *= .90;

        // solid glass foot
        float dip = .045 * sqrt(max(0., 1. - ax * ax / (R * R)));            // the floor is round too
        float foot = inside(FLOOR - dip - y0);
        c = mix(c, bent(w, vec2(-p.x * .9, .5 - y0 * 2.), 2.) * vec3(.72, .78, .76) + vec3(.22, .006, .012) * wet * smoothstep(-.05, FLOOR, y0), foot);

        float ri = max(.0, R - WALL * sqrt(1. + pr.y * pr.y));
        float in_ = clamp((ri - ax) / px / sqrt(1. + pr.y * pr.y) + .5, 0., 1.) * inside(y0 - FLOOR + dip);

        // rivulets and splashes
        vec3 sc = rope(w, ns, f);
        float wash = smoothstep(.03, .24, f) * in_;                       // the thin film wine leaves on glass
        c = mix(c, bent(w, -ns.xy * .12, .5) * vec3(.86, .34, .34), wash * .75);
        c = mix(c, sc, stream * in_);

        // the pool: a lens of wine, with the ellipse of its surface seen from slightly above
        if (wet > .003) {
          float h = level(p.x), rl = prof(h).x - WALL, e = .085 * sqrt(max(0., 1. - p.x * p.x / (rl * rl))) * smoothstep(0., .5, wet);
          float chord = 2. * sqrt(max(0., ri * ri - ax * ax));
          // looking through the bowl: a thick lens that flips the room, red where thin, near black where deep
          float low = clamp((h - y0) / max(.1, h - FLOOR), 0., 1.);
          vec3 lens = bent(w, vec2(-p.x * 1.75, 1.15 - y0 * 1.5), 1.5);
          vec3 deep = lens * exp(-(chord + .25 * low) * vec3(1.55, 6.5, 5.4)) * (.5 + 2.2 * lens.r) * 1.9 + vec3(.012, .0002, .0018);
          deep += vec3(.70, .022, .026) * .42 * pow(1. - z, 2.2) * (.4 + .6 * low);       // glow round the thin sides
          float arc = y0 - FLOOR - .055 - .20 * p.x * p.x;
          deep += vec3(.80, .030, .025) * .13 * exp(-arc * arc / .0022) * (1. - .6 * abs(p.x)); // light gathered at the bottom
          deep += vec3(.55, .012, .016) * .10 * exp(-max(0., h - e - y0) / .035);             // and under the surface
          // the surface: ripples spreading from where the wine lands, mirroring the room
          float slopeX = (level(p.x + .05) - level(p.x - .05)) * 10.;
          vec2 sp = vec2(p.x, (y0 - h) / .085 * rl), rip = vec2(0.);
          float foam = 0.;
          for (int i = 0; i < 3; i++) {
            vec2 to = sp - vec2(float(i - 1) * .52 * rl, .25 - .3 * float(i == 1)); float l = length(to) + .02;
            rip += to / l * sin(l * 38. - time * 11. + float(i) * 2.) * exp(-l * 3.2);
            foam += exp(-l * l * 16.);
          }
          rip = rip * stir * .55 + .05 * vec2(sin(sp.x * 9. + time * 1.3), cos(sp.y * 7. - time));
          vec3 sky = behind(vec2(w.x * .75 + slopeX * .25 + rip.x * .30, 1.55 + sp.y * .35 + rip.y * .35), 2.);
          float fr = .16 + .30 * smoothstep(-.3, 1., sp.y / rl);
          float shore = length(vec2(p.x / rl, sp.y / rl));
          vec3 face = vec3(.050, .001, .005) + vec3(.30, .006, .012) * pow(clamp(shore, 0., 1.), 9.) + sky * fr * vec3(.62, .21, .20);
          face += vec3(1., .72, .62) * .35 * smoothstep(.55, .95, rip.x * .8 + rip.y * .9 + slopeX * .15);
          vec2 g = sp * vec2(20., 20.), id = floor(g);
          float seed = hash(id + floor(time * 1.6 + hash(id) * 9.) * 3.7), rad = .18 + .26 * hash(id + 4.);
          float bd = length(fract(g) - .5) - rad;
          float bub = step(1. - .75 * stir * clamp(foam + .35 * smoothstep(.8, .97, shore), 0., 1.), seed);
          face = mix(face, face * .7 + vec3(.42, .07, .08) * smoothstep(-.18, 0., bd), bub * smoothstep(.05, -.03, bd));
          float top = inside(h + e - y0), front = inside(h - e - y0), show = in_ * smoothstep(0., .25, wet);
          c = mix(c, face, top * show * (1. - stream * .75 * smoothstep(h + .02, h + .05, y0)));
          c = mix(c, deep, front * show);
          float line = exp(-pow((y0 - h + e) / .0075, 2.)) + .4 * exp(-pow((y0 - h - e) / .006, 2.));
          c += vec3(1., .34, .28) * .36 * line * show;                     // meniscus
        }

        // rubber stopper inside the neck
        float sr = mix(.262, .235, smoothstep(2.0, 1.93, y0));
        float plug = inside(sr - ax) * inside(y0 - 1.93 + .018 * sqrt(max(0., 1. - ax * ax / (sr * sr))));
        vec3 pn = vec3(p.x / sr, 0., sqrt(max(0., 1. - p.x * p.x / (sr * sr))));
        vec3 rubber = vec3(.012) + lights(pn) * .10 + .02 * bar(fract(y0 * 14.), .1, .25, .05);
        c = mix(c, rubber, plug);

        // front of the glass: reflections, dark refracted edge, bright liquid rim
        float fres = .05 + .95 * pow(k, 4.);
        float facing = smoothstep(.95, .25, abs(n.y)), fade = .55 + .45 * sin(y0 * 5. + 1.2);
        c += vec3(1., .97, .92) * (.30 * bar(t, -.80, -.64, .018) + .10 * bar(t, -.60, -.57, .012)) * facing * fade;
        c += vec3(1., .88, .74) * (.26 * bar(t, .80, .85, .012) + .05 * bar(t, .55, .78, .05)) * facing;
        c += vec3(1., .9, .8) * .10 * fres;
        c *= 1. - .55 * exp(-pow((d - WALL * .95) / (WALL * .38), 2.));
        float lit = .30 + .95 * pow(abs(dot(normalize(n.xy + 1e-4), normalize(vec2(-.72, .69)))), 2.);
        c += vec3(1., .97, .93) * lit * .75 * exp(-pow((d - .006) / .007, 2.));
        c += vec3(.8, .9, 1.) * .10 * smoothstep(.10, 0., d);
        c += vec3(1.) * .35 * exp(-pow((y0 - RIM + .012) / .008, 2.));
        col = mix(col, c, body);
      }

      /* ----- steel funnel ----- */
      float fy = p.y, fr = .300 + .030 * smoothstep(2.17, 2.75, fy) + .012 * exp(-pow((fy - 2.19) / .02, 2.));
      float cut = 2.565 - .30 * p.x, rim = .055 * sqrt(max(0., 1. - p.x * p.x / (fr * fr)));
      float base = 2.165 - .018 * sqrt(max(0., 1. - p.x * p.x / (fr * fr)));
      float across = inside(fr - abs(p.x)) * inside(fy - base);
      float t = clamp(p.x / fr, -1., 1.);
      vec3 mn = vec3(t, .06, sqrt(max(0., 1. - t * t)));
      float brush = fract(sin(floor(fy * 420.) * 12.9898) * 43758.5);
      vec3 steel = vec3(.16, .155, .15) + .55 * bar(t, -.62, -.18, .13) + .28 * bar(t, .42, .60, .07) - .11 * bar(t, .0, .32, .1);
      steel = steel * (.90 + .13 * brush) * vec3(1., .97, .94) + lights(mn) * .16;
      steel += bent(w, vec2(t * .9, .3), 4.) * .25;
      steel *= .55 + .45 * smoothstep(1., .82, abs(t));
      vec3 hollow = vec3(.07, .066, .062) + .24 * bar(-t, -.55, -.1, .2);
      col = mix(col, hollow, across * inside(cut + rim - fy) * inside(fy - cut + rim));

      // falling wine, between the far and near lip of the funnel
      if (f > .02 && p.y > 2.2) {
        vec3 sc = rope(w, ns, f);
        col = mix(col, sc, stream);
      }
      col = mix(col, steel, across * inside(cut - rim - fy));
      col += vec3(1., .96, .9) * .55 * across * (exp(-pow((fy - cut + rim) / .006, 2.)) + .4 * exp(-pow((fy - cut - rim) / .005, 2.)));

      /* ----- bottle ----- */
      vec2 q = w - bottle.xy; float cb = cos(bottle.z), sb = sin(bottle.z);
      q = vec2(q.x * cb + q.y * sb, -q.x * sb + q.y * cb);
      if (q.x > -.03) {
        float sh = smoothstep(.85, 1.45, q.x), br = .112 + .012 * bar(q.x, .015, .085, .006) + .26 * sh;
        float dsh = (smoothstep(.85, 1.45, q.x + .01) - sh) * 26.;
        float m = inside(br - abs(q.y)) * inside(q.x + .02 * sqrt(max(0., 1. - q.y * q.y / (br * br))));
        if (m > 0.) {
          float v = clamp(q.y / br, -1., 1.);
          vec3 bn = normalize(vec3(-dsh, v, sqrt(max(0., 1. - v * v)) + .02));
          bn.xy = vec2(bn.x * cb - bn.y * sb, bn.x * sb + bn.y * cb);
          float bk = 1. - bn.z;
          vec3 g = bent(w, -bn.xy * (.1 + .5 * bk), 2.5) * vec3(.10, .20, .09) + vec3(.004, .010, .006);
          vec3 foil = vec3(.20, .012, .024) * (.45 + .75 * bn.z) + vec3(.03) * brush;
          g = mix(g, foil, bar(q.x, .13, .66, .004));
          g = mix(g, vec3(.62, .43, .18) * (.4 + .7 * bn.z), bar(q.x, .60, .625, .003));
          vec3 r2 = reflect(vec3(0., 0., -1.), bn);
          g += vec3(1., .96, .9) * (.55 * bar(v, .52, .68, .03) + .16 * bar(v, -.80, -.72, .03));
          g += vec3(.9, 1., .9) * .35 * exp(-pow((br - abs(q.y) - .006) / .006, 2.));
          col = mix(col, g, m);
        }
      }

      col = col / (1. + .18 * col);
      col = sqrt(max(col, 0.));
      vec2 vg = gl_FragCoord.xy / res - .5;
      col *= 1. - .45 * dot(vg, vg);
      col += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5) / 128.;
      o = vec4(col, 1.);
    }`);

  /* ---------- buffers ---------- */
  function texture(filter) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR);
    return t;
  }
  const backTex = texture(gl.LINEAR_MIPMAP_LINEAR), wineTex = texture(gl.LINEAR), shapeTex = texture(gl.NEAREST), poolTex = texture(gl.NEAREST);
  const backFbo = gl.createFramebuffer(), wineFbo = gl.createFramebuffer();
  const both = new Float32Array(ROWS * 2);
  for (let i = 0; i < ROWS; i++) { both[i * 2] = radius[i]; both[i * 2 + 1] = slope[i]; }
  gl.bindTexture(gl.TEXTURE_2D, shapeTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, ROWS, 1, 0, gl.RG, gl.FLOAT, both);

  const empty = gl.createVertexArray(), drops = gl.createVertexArray(), dropBuf = gl.createBuffer(), dropData = new Float32Array(MAX * 15);
  gl.bindVertexArray(drops);
  gl.bindBuffer(gl.ARRAY_BUFFER, dropBuf); gl.bufferData(gl.ARRAY_BUFFER, dropData.byteLength, gl.DYNAMIC_DRAW);
  for (const [loc, size, off] of [[0, 4, 0], [1, 1, 16]]) {
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 20, off); gl.vertexAttribDivisor(loc, 1);
  }

  /* ---------- drawing ---------- */
  let W = 0, Hh = 0, scale = 1, mid = [0, 0], dpr = 1;
  // where things are on the page, in CSS pixels
  function view() {
    const s = Math.min(innerHeight / 4.35, innerWidth / 2.45);
    const spare = innerHeight - s * 4.35;
    return { scale: s, x: innerWidth / 2, y: innerHeight - s * 0.85 - spare * 0.5 };
  }
  const common = ({ p, u }, k = 1) => {
    gl.useProgram(p);
    gl.uniform2f(u.res, W * k, Hh * k); gl.uniform2f(u.mid, mid[0] * k, mid[1] * k); gl.uniform1f(u.scale, scale * k);
  };
  function resize() {
    dpr = Math.min(2, devicePixelRatio || 1) * quality;
    W = canvas.width = Math.round(innerWidth * dpr); Hh = canvas.height = Math.round(innerHeight * dpr);
    const v = view();
    scale = v.scale * dpr; mid = [v.x * dpr, Hh - v.y * dpr];
    gl.bindTexture(gl.TEXTURE_2D, backTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, Hh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, backFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, backTex, 0);
    gl.viewport(0, 0, W, Hh);
    gl.bindVertexArray(empty); common(room); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, backTex); gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, wineTex);
    const w = Math.ceil(W / 2), h = Math.ceil(Hh / 2);
    if (float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, wineFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, wineTex, 0);
  }
  function draw() {
    let count = 0;
    const c = Math.cos(angle), s = Math.sin(angle);
    for (let i = 0; i < n; i++) {
      if (wait[i]) continue;
      const vx = x[i] - px[i], vy = y[i] - py[i], [wx, wy] = toWorld(x[i], y[i]);
      dropData.set([wx, wy, vx * c - vy * s, vx * s + vy * c, kind[i] === LOOSE ? 0.040 : kind[i] === POURING ? 0.054 : 0.017 + 0.021 * bulk[i]], count * 5);
      count++;
      if (kind[i] !== CLINGING) continue;
      // on the glass each drop also feeds two neighbouring threads, which keeps them fine but unbroken
      const own = fork[i], off = stray[i], here = course(i, y[i]);
      for (let g = 1; g < 3; g++) {
        const h = Math.min(1.93, y[i] + 0.045 * g);
        fork[i] = own ^ g; stray[i] = off * (g === 1 ? -0.8 : 0.5);
        const wide = radius[row(h)] - WALL, [ax, ay] = toWorld(x[i] / (radius[row(y[i])] - WALL) * wide + (course(i, h) - here) * wide, h);
        dropData.set([ax, ay, vx * c - vy * s, vx * s + vy * c, 0.014 + 0.017 * bulk[(i + g * 7) % n]], count * 5);
        count++;
      }
      fork[i] = own; stray[i] = off;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, wineFbo);
    gl.viewport(0, 0, Math.ceil(W / 2), Math.ceil(Hh / 2));
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    if (count) {
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.bindVertexArray(drops);
      gl.bindBuffer(gl.ARRAY_BUFFER, dropBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, dropData.subarray(0, count * 5));
      common(splat, 0.5);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      gl.disable(gl.BLEND);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, Hh);
    gl.bindVertexArray(empty);
    common(glass);
    [backTex, wineTex, shapeTex, poolTex].forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, COLS, 1, 0, gl.RED, gl.FLOAT, surface);
    gl.activeTexture(gl.TEXTURE0);
    const u = glass.u;
    gl.uniform1i(u.back, 0); gl.uniform1i(u.wine, 1); gl.uniform1i(u.shape, 2); gl.uniform1i(u.pool, 3);
    gl.uniform1f(u.angle, angle); gl.uniform1f(u.wet, wet); gl.uniform1f(u.stir, stir); gl.uniform1f(u.time, clock);
    gl.uniform3f(u.bottle, bottle.x, bottle.y, bottle.a);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /* ---------- running ---------- */
  let last = 0, owed = 0, quality = 1, slow = 0, active = false, dirty = true;
  function frame(now) {
    requestAnimationFrame(frame);
    const ms = last ? now - last : 16;
    last = now;
    if (!active) { if (dirty) { draw(); dirty = false; } return; } // still boxed up: nothing moves
    slow = ms > 26 && ms < 200 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 50 && quality > 0.5) { quality *= 0.75; slow = 0; resize(); } // weaker phones get fewer pixels
    owed = Math.min(owed + ms, 42);
    while (owed >= 8.33) { owed -= 8.33; step(); }
    findSurface(0.16);
    draw();
  }

  let held = null;
  const events = {
    pointerdown(e) { if (active) { held = { id: e.pointerId, x: e.clientX }; canvas.setPointerCapture(e.pointerId); } },
    pointermove(e) { if (held && e.pointerId === held.id) lean = Math.max(-0.2, Math.min(0.2, (held.x - e.clientX) / view().scale * 0.22)); },
    pointerup() { held = null; lean = 0; },
    pointercancel() { held = null; lean = 0; },
  };
  for (const k in events) canvas.addEventListener(k, events[k]);
  addEventListener('resize', () => { resize(); dirty = true; });
  resize();
  requestAnimationFrame(frame);

  function reset() {
    n = poured = 0; pouring = done = false; bottle.t = wet = stir = angle = spin = lean = 0;
    bottle.x = 2.6; bottle.y = 4.2;
    surface.fill(FLOOR - 0.05); dirty = true;
  }
  reset();
  return {
    view, reset,
    pour() { reset(); active = pouring = true; },
    fill() { // straight to the end, for people who prefer less motion
      reset(); active = pouring = true; bottle.t = 1;
      for (let i = 0; i < 4000 && !done; i++) { step(); if (i % 4 === 0) findSurface(0.3); }
      bottle.t = 0;
    },
    set active(v) { active = v; dirty = true; },
    get active() { return active; },
  };
}
