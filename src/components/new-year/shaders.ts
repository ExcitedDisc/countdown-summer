const COMMON = /* wgsl */ `
struct Splat { place: vec4f, force: vec4f, ink: vec4f } // x y radius radial | force | absorbance
struct Uniforms {
  res: vec2f, time: f32, dt: f32,
  aspect: f32, motion: f32, slotCount: f32, splatCount: f32,
  bevel: f32, pad0: f32, pad1: f32, pad2: f32,
  slots: array<vec4f, 8>,  // x, y, height, glyph
  morph: array<vec4f, 8>,  // previous glyph, progress, palette, seconds since change
  splats: array<Splat, 24>,
}
@group(0) @binding(0) var<uniform> U: Uniforms;
fn toUv(p: vec2f) -> vec2f { return vec2f(p.x / U.aspect * 0.5 + 0.5, 0.5 - p.y * 0.5); }
fn toWorld(uv: vec2f) -> vec2f { return vec2f((uv.x * 2.0 - 1.0) * U.aspect, 1.0 - uv.y * 2.0); }
fn hash3(p: vec3f) -> vec3f {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.xxy + q.yxx) * q.zyx);
}
`;

const FLUID = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var velocity: texture_2d<f32>;
@group(0) @binding(3) var field: texture_2d<f32>;
@group(0) @binding(4) var dest: texture_storage_2d<rgba16float, write>;

fn at(tex: texture_2d<f32>, c: vec2i) -> vec4f {
  return textureLoad(tex, clamp(c, vec2i(0), vec2i(textureDimensions(tex)) - 1), 0);
}
fn worldAt(c: vec2u) -> vec2f { return toWorld((vec2f(c) + 0.5) / vec2f(textureDimensions(dest))); }
fn falloff(p: vec2f, s: Splat) -> f32 { let d = p - s.place.xy; return exp(-dot(d, d) / (s.place.z * s.place.z)); }
`;

/** Semi-Lagrangian advection, forces and vorticity confinement. */
export const VELOCITY = /* wgsl */ `
${FLUID}
fn curl(c: vec2i) -> f32 {
  return at(velocity, c + vec2i(1, 0)).y - at(velocity, c - vec2i(1, 0)).y
       - at(velocity, c - vec2i(0, 1)).x + at(velocity, c + vec2i(0, 1)).x;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dest))) { return; }
  let p = worldAt(id.xy);
  let c = vec2i(id.xy);
  let origin = p - at(velocity, c).xy * U.dt;
  var v = textureSampleLevel(velocity, samp, toUv(origin), 0.0).xy * exp(-0.7 * U.dt);
  // A touch of viscosity damps grid-scale ripples.
  let around = at(velocity, c + vec2i(1, 0)) + at(velocity, c - vec2i(1, 0)) + at(velocity, c + vec2i(0, 1)) + at(velocity, c - vec2i(0, 1));
  v = mix(v, around.xy * 0.25, 0.12);
  let grad = vec2f(abs(curl(c + vec2i(1, 0))) - abs(curl(c - vec2i(1, 0))),
                   abs(curl(c - vec2i(0, 1))) - abs(curl(c + vec2i(0, 1))));
  let n = grad / (length(grad) + 1e-3);
  v += vec2f(n.y, -n.x) * curl(c) * 3.0 * U.dt;
  v += vec2f(sin(p.y * 3.1 + U.time * 0.31), cos(p.x * 2.3 - U.time * 0.23)) * 0.09 * U.motion * U.dt;
  for (var i = 0; i < i32(U.splatCount); i++) { v += U.splats[i].force.xy * falloff(p, U.splats[i]) * U.dt; }
  textureStore(dest, id.xy, vec4f(clamp(v, vec2f(-4), vec2f(4)), 0, 1));
}
`;

export const DIVERGENCE = /* wgsl */ `
${FLUID}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dest))) { return; }
  let c = vec2i(id.xy);
  var d = 0.5 * (at(velocity, c + vec2i(1, 0)).x - at(velocity, c - vec2i(1, 0)).x
               + at(velocity, c - vec2i(0, 1)).y - at(velocity, c + vec2i(0, 1)).y);
  // Bursts act as fluid sources, so pigment is pushed outwards.
  let p = worldAt(id.xy);
  let cell = 2.0 / f32(textureDimensions(dest).y);
  for (var i = 0; i < i32(U.splatCount); i++) { d -= U.splats[i].place.w * falloff(p, U.splats[i]) * cell; }
  textureStore(dest, id.xy, vec4f(d, 0, 0, 1));
}
`;

/** One Jacobi iteration. Here "velocity" is the pressure and "field" the divergence. */
export const PRESSURE = /* wgsl */ `
${FLUID}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dest))) { return; }
  let c = vec2i(id.xy);
  let sum = at(velocity, c + vec2i(1, 0)).x + at(velocity, c - vec2i(1, 0)).x
          + at(velocity, c + vec2i(0, 1)).x + at(velocity, c - vec2i(0, 1)).x;
  textureStore(dest, id.xy, vec4f((sum - at(field, c).x) * 0.25, 0, 0, 1));
}
`;

export const PROJECT = /* wgsl */ `
${FLUID}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dest))) { return; }
  let c = vec2i(id.xy);
  let g = 0.5 * vec2f(at(field, c + vec2i(1, 0)).x - at(field, c - vec2i(1, 0)).x,
                      at(field, c - vec2i(0, 1)).x - at(field, c + vec2i(0, 1)).x);
  textureStore(dest, id.xy, vec4f(at(velocity, c).xy - g, 0, 1));
}
`;

/** Carries pigment. Stored as absorbance, so inks mix like watercolour. */
export const INK = /* wgsl */ `
${FLUID}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dest))) { return; }
  let p = worldAt(id.xy);
  let v = textureSampleLevel(velocity, samp, toUv(p), 0.0).xy;
  var ink = textureSampleLevel(field, samp, toUv(p - v * U.dt), 0.0).rgb;
  ink *= exp(-(0.2 + 0.35 * max(ink.r, max(ink.g, ink.b))) * U.dt);
  for (var i = 0; i < i32(U.splatCount); i++) { ink += U.splats[i].ink.rgb * falloff(p, U.splats[i]) * U.dt; }
  textureStore(dest, id.xy, vec4f(min(ink, vec3f(2.5)), 1));
}
`;

/** Merges all numerals into one gooey distance field: rgb colour, a distance. */
export const NUMERALS = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var atlas: texture_2d<f32>;
@group(0) @binding(4) var dest: texture_storage_2d<rgba16float, write>;

const CELL = vec2f(1.28, 1.6);
const TOP = array<vec3f, 5>(vec3f(1.0, 0.22, 0.42), vec3f(1.0, 0.68, 0.0), vec3f(0.0, 0.80, 0.52), vec3f(0.62, 0.30, 1.0), vec3f(0.0, 0.66, 1.0));
const LOW = array<vec3f, 5>(vec3f(1.0, 0.50, 0.16), vec3f(1.0, 0.34, 0.12), vec3f(0.0, 0.62, 0.94), vec3f(1.0, 0.24, 0.70), vec3f(0.34, 0.30, 1.0));

fn glyph(g: f32, p: vec2f) -> f32 {
  let q = vec2f(p.x, -p.y) / CELL + 0.5;
  let c = clamp(q, vec2f(0.01), vec2f(0.99));
  return textureSampleLevel(atlas, samp, vec2f((g + c.x) / 10.0, c.y), 0.0).r + length((q - c) * CELL);
}

@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dest);
  if (any(id.xy >= size)) { return; }
  let p = toWorld((vec2f(id.xy) + 0.5) / vec2f(size));
  var dist = 9.0;
  var color = vec3f(0);
  var weight = 1e-9;
  for (var i = 0; i < i32(U.slotCount); i++) {
    let s = U.slots[i];
    let m = U.morph[i];
    var q = (p - s.xy) / s.z;
    // Each change lands with a damped jelly squash.
    let wobble = exp(-m.w * 5.0) * sin(m.w * 19.0) * 0.09 * U.motion;
    q = q / vec2f(1.0 + wobble, 1.0 - wobble);
    q.x += sin(q.y * 4.0 + U.time * 1.1 + f32(i)) * 0.006 * U.motion;
    let pour = clamp(m.y * 1.35 - 0.35 * (0.5 - q.y), 0.0, 1.0);
    let blend = pour * pour * (3.0 - 2.0 * pour);
    let d = (mix(glyph(m.x, q), glyph(s.w, q), blend) + 0.05 * sin(blend * 3.14159)) * s.z;
    let k = 0.035 * s.z;
    let h = max(k - abs(dist - d), 0.0) / k;
    dist = min(dist, d) - h * h * k * 0.25;
    let w = exp(-max(d, -0.2 * s.z) * 30.0 / s.z);
    let tone = u32(m.z) % 5u;
    color += w * mix(LOW[tone], TOP[tone], smoothstep(-0.5, 0.5, q.y));
    weight += w;
  }
  textureStore(dest, id.xy, vec4f(color / weight, dist));
}
`;

export const COMPOSITE = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var ink: texture_2d<f32>;
@group(0) @binding(3) var field: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}
fn numeral(p: vec2f) -> vec4f { return textureSampleLevel(field, samp, toUv(p), 0.0); }

// Dropping the shared grey part keeps overlapping inks clean, never muddy.
fn inkAt(p: vec2f) -> vec3f {
  let raw = textureSampleLevel(ink, samp, toUv(p), 0.0).rgb;
  let vivid = raw - 0.92 * min(raw.r, min(raw.g, raw.b));
  return vivid / (1.0 + 0.9 * max(vivid.r, max(vivid.g, vivid.b)));
}

@fragment fn fs(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let p = toWorld(frag.xy / U.res);
  let b = U.bevel;
  let here = numeral(p);

  let pigment = inkAt(p);
  var c = vec3f(0.992, 0.994, 1.0) * exp(-pigment * 0.62);

  // Light tinted by the gel lands on the paper, with a bright caustic inside it.
  let tint = numeral(p + vec2f(-0.35, 0.8) * b);
  let shade = 1.0 - smoothstep(-1.2 * b, 1.6 * b, tint.a);
  c *= mix(vec3f(1), mix(tint.rgb, vec3f(0.62, 0.6, 0.78), 0.3), shade * 0.55);
  c += tint.rgb * exp(-pow((tint.a + 0.35 * b) / (0.4 * b), 2.0)) * 0.16;

  let e = max(b * 0.2, 2.0 / U.res.y);
  let slope = vec2f(numeral(p + vec2f(e, 0)).a - numeral(p - vec2f(e, 0)).a,
                    numeral(p + vec2f(0, e)).a - numeral(p - vec2f(0, e)).a) / (2.0 * e);
  let t = clamp(-here.a / b, 0.0, 1.0);
  let dome = sqrt(1.0 - (1.0 - t) * (1.0 - t));
  let n = normalize(vec3f(slope * (1.0 - t), dome + 0.12));

  let bent = inkAt(p - n.xy * b * 1.6);
  var body = here.rgb * exp(-bent * 0.22);
  body *= 0.93 + 0.2 * n.y;
  // Thickness glow on the side opposite the light.
  body += here.rgb * pow(1.0 - t, 2.0) * max(0.0, dot(n.xy, normalize(vec2f(0.4, -0.9)))) * 0.55;
  let rim = pow(1.0 - n.z, 2.5);
  let film = 0.5 + 0.5 * cos(6.2831853 * (n.z * 1.4 + p.x * 0.35 + U.time * 0.05 + vec3f(0.0, 0.33, 0.67)));
  body = mix(body, film, rim * 0.38);
  let r = reflect(vec3f(0, 0, -1), n);
  let softbox = smoothstep(0.50, 0.62, r.y) * (1.0 - smoothstep(0.86, 0.95, r.y)) * smoothstep(-0.75, -0.4, r.x) * (1.0 - smoothstep(0.35, 0.7, r.x));
  let glint = pow(max(0.0, dot(n, normalize(vec3f(-0.38, 0.52, 0.76)))), 90.0);
  body += softbox * 0.42 + glint * 0.55;

  let aa = 1.5 / U.res.y;
  c = mix(c, body, 1.0 - smoothstep(-aa, aa, here.a));
  c += (hash3(vec3f(frag.xy, 1.0)).x - 0.5) / 255.0;
  return vec4f(clamp(c, vec3f(0), vec3f(1)), 1.0);
}
`;

/** Paper confetti: closed-form drag and flutter, so nothing is simulated. */
export const CONFETTI = /* wgsl */ `
${COMMON}
struct Burst { x: f32, y: f32, age: f32, seed: f32, dx: f32, dy: f32, power: f32, pad: f32 }
@group(0) @binding(1) var<storage, read> bursts: array<Burst>;
override PIECES: u32 = 300u;
const CORNERS = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1));
const PAPER = array<vec3f, 7>(vec3f(1.0, 0.22, 0.42), vec3f(1.0, 0.72, 0.0), vec3f(0.0, 0.8, 0.55), vec3f(0.0, 0.62, 1.0), vec3f(0.55, 0.3, 1.0), vec3f(1.0, 0.36, 0.75), vec3f(1.0, 0.45, 0.14));

struct Piece { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec4f, @location(2) @interpolate(flat) kind: f32 }

@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Piece {
  let b = bursts[i / PIECES];
  let n = f32(i % PIECES);
  let h = hash3(vec3f(n * 0.73, b.seed * 71.0, n * 0.117 + 5.0));
  let g = hash3(vec3f(n * 0.31, b.seed * 29.0, n * 0.571 + 1.0));
  let life = 2.2 + 2.2 * g.z;
  if (b.age < 0.0 || b.age > life) { return Piece(vec4f(2, 2, 0, 1), vec2f(0), vec4f(0), 0.0); }

  let a = h.x * 6.2831853;
  let start = (vec2f(cos(a), sin(a)) * sqrt(h.y) * 1.9 + vec2f(b.dx, b.dy)) * b.power * (0.55 + 0.6 * h.z);
  let k = 2.6 + 1.6 * g.x;
  let d = (1.0 - exp(-k * b.age)) / k;
  let fall = 0.34 + 0.22 * g.y;
  let settled = b.age - d;
  let center = vec2f(b.x, b.y) + start * d + vec2f(sin(b.age * (2.0 + 2.0 * g.x) + a) * 0.07 * min(b.age, 1.0), -fall * settled);

  let spin = a + b.age * (h.y - 0.5) * 9.0;
  let flip = cos(b.age * (4.0 + 7.0 * h.z) + a);
  let kind = floor(g.y * 3.0);
  let size = (0.011 + 0.010 * h.z) * select(vec2f(1.0, 0.62), vec2f(1.0, 1.0), kind == 1.0);
  let q = CORNERS[v] * size * vec2f(1.0, max(abs(flip), 0.12));
  let p = center + vec2f(q.x * cos(spin) - q.y * sin(spin), q.x * sin(spin) + q.y * cos(spin));
  let color = mix(PAPER[u32(h.x * 53.0) % 7u], vec3f(1), 0.3 * smoothstep(0.1, -0.6, flip));
  let alpha = smoothstep(0.0, 0.05, b.age) * (1.0 - smoothstep(life - 0.5, life, b.age));
  return Piece(vec4f(p.x / U.aspect, p.y, 0, 1), CORNERS[v], vec4f(color, alpha), kind);
}
@fragment fn fs(s: Piece) -> @location(0) vec4f {
  if (s.kind == 1.0 && dot(s.uv, s.uv) > 1.0) { discard; }
  return s.color;
}
`;
