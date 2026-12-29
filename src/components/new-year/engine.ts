/// <reference types="@webgpu/types" />

import { buildGlyphAtlas, CELL_HEIGHT, CELL_WIDTH } from "./glyph-atlas";
import { layoutScene, type Scene } from "./scene";
import { COMPOSITE, CONFETTI, DIVERGENCE, INK, NUMERALS, PRESSURE, PROJECT, VELOCITY } from "./shaders";

const HALF: GPUTextureFormat = "rgba16float";
const WORKGROUP = 8;
const MAX_SPLATS = 24;
const SPLATS_AT = 76;
const UNIFORM_FLOATS = SPLATS_AT + MAX_SPLATS * 12;
const BURSTS = 16;
const BURST_FLOATS = 8;
const MORPH_SECONDS = 0.5;

/** Stepped down automatically when frames run long. */
const QUALITY = [
  { dpr: 2, numerals: 0.6, iterations: 18 },
  { dpr: 1.5, numerals: 0.6, iterations: 14 },
  { dpr: 1.25, numerals: 0.55, iterations: 10 },
  { dpr: 1, numerals: 0.5, iterations: 8 },
];

type Color = [number, number, number];
/** Ink colours matching the numeral tones. */
const INKS: Color[] = [
  [1, 0.3, 0.42],
  [1, 0.7, 0.1],
  [0.1, 0.82, 0.62],
  [0.68, 0.36, 1],
  [0.1, 0.62, 1],
];

type Splat = {
  x: number;
  y: number;
  radius: number;
  radial: number;
  fx: number;
  fy: number;
  color: Color;
  strength: number;
  until: number;
};
type Burst = { x: number; y: number; at: number; seed: number; dx: number; dy: number; power: number; heard: boolean };

export type EngineOptions = {
  canvas: HTMLCanvasElement;
  fontFamily: string;
  reducedMotion: boolean;
  onBurst: () => void;
  onLost: () => void;
};

export type Engine = {
  setScene: (scene: Scene) => void;
  stir: (clientX: number, clientY: number) => void;
  pop: (clientX: number, clientY: number) => void;
  destroy: () => void;
};

export async function createEngine(options: EngineOptions): Promise<Engine | null> {
  const { canvas, reducedMotion } = options;
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  device.addEventListener("uncapturederror", (event) => console.error("WebGPU error", event.error.message));
  const context = canvas.getContext("webgpu");
  if (!context) {
    device.destroy();
    return null;
  }
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({
    device,
    format,
    alphaMode: "opaque",
    // Same numbers, wider gamut: noticeably richer inks on P3 phones.
    colorSpace: window.matchMedia("(color-gamut: p3)").matches ? "display-p3" : "srgb",
  });

  const small = Math.min(window.innerWidth, window.innerHeight) < 600;
  const simShort = small ? 112 : 176;
  const inkShort = small ? 320 : 560;
  const PIECES = small ? 150 : 260;

  const uniforms = new Float32Array(UNIFORM_FLOATS);
  const uniformBuffer = device.createBuffer({
    size: uniforms.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const burstData = new Float32Array(BURSTS * BURST_FLOATS);
  const burstBuffer = device.createBuffer({
    size: burstData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const atlas = device.createTexture({
    size: [CELL_WIDTH * 10, CELL_HEIGHT],
    format: "r16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: atlas },
    buildGlyphAtlas(options.fontFamily),
    { bytesPerRow: CELL_WIDTH * 10 * 2 },
    [CELL_WIDTH * 10, CELL_HEIGHT]
  );
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

  const compute = (code: string) =>
    device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint: "main" },
    });
  const draw = (code: string, blend?: GPUBlendState, constants?: Record<string, number>) => {
    const shader = device.createShaderModule({ code });
    return device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs", constants },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format, blend }] },
    });
  };
  const over: GPUBlendComponent = { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" };

  const pipelines = await Promise.all([
    compute(VELOCITY),
    compute(DIVERGENCE),
    compute(PRESSURE),
    compute(PROJECT),
    compute(INK),
    compute(NUMERALS),
    draw(COMPOSITE),
    draw(CONFETTI, { color: over, alpha: over }, { PIECES }),
  ]).catch((error: unknown) => {
    console.error("WebGPU pipeline setup failed", error);
    return null;
  });
  if (!pipelines) {
    device.destroy();
    return null;
  }
  const [velocity, divergence, pressure, project, ink, numerals, composite, confetti] = pipelines;

  const bind = (pipeline: GPUComputePipeline | GPURenderPipeline, resources: Record<number, GPUBindingResource>) =>
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: Object.entries(resources).map(([binding, resource]) => ({ binding: Number(binding), resource })),
    });
  const U = { buffer: uniformBuffer };
  const confettiGroup = bind(confetti, { 0: U, 1: { buffer: burstBuffer } });

  type Surface = { view: GPUTextureView; width: number; height: number; texture: GPUTexture };
  const surface = (width: number, height: number): Surface => {
    const size = [Math.max(8, Math.round(width)), Math.max(8, Math.round(height))];
    const texture = device.createTexture({
      size,
      format: HALF,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    return { texture, view: texture.createView(), width: size[0], height: size[1] };
  };

  /** Ping-pong state is indexed by the parity of the frame that reads it. */
  function createFluid(aspect: number) {
    const sized = (short: number) =>
      aspect > 1 ? surface(short * Math.min(aspect, 2.4), short) : surface(short, short / Math.max(aspect, 0.4));
    const v = [sized(simShort), sized(simShort)];
    const forced = sized(simShort);
    const div = sized(simShort);
    const p = [sized(simShort), sized(simShort)];
    const dye = [sized(inkShort), sized(inkShort)];
    const flip = [0, 1];
    return {
      aspect,
      sim: v[0],
      inkSize: dye[0],
      dye,
      velocity: flip.map((i) => bind(velocity, { 0: U, 1: sampler, 2: v[i].view, 4: forced.view })),
      divergence: bind(divergence, { 0: U, 2: forced.view, 4: div.view }),
      pressure: flip.map((i) => bind(pressure, { 2: p[i].view, 3: div.view, 4: p[1 - i].view })),
      project: flip.map((i) => bind(project, { 2: forced.view, 3: p[0].view, 4: v[1 - i].view })),
      ink: flip.map((i) => bind(ink, { 0: U, 1: sampler, 2: v[1 - i].view, 3: dye[i].view, 4: dye[1 - i].view })),
      destroy: () => [...v, forced, div, ...p, ...dye].forEach((item) => item.texture.destroy()),
    };
  }

  let quality = small ? 1 : 0;
  let fluid: ReturnType<typeof createFluid> | null = null;
  let digits: (Surface & { quality: number; screen: string; group: GPUBindGroup; composite: GPUBindGroup[] }) | null = null;

  let scene: Scene | null = null;
  let celebrate = false;
  let shown: { glyph: number; tone: number; before: number; at: number }[] = [];
  let splats: Splat[] = [];
  let bursts: Burst[] = [];
  let stirred: { x: number; y: number; at: number } | null = null;
  let nextParty = 0;
  let parity = 0;
  let frame = 0;
  let previous = performance.now();
  let slowFrames = 0;
  let countedFrames = 0;
  let destroyed = false;

  const seconds = () => performance.now() / 1000;
  const toWorld = (clientX: number, clientY: number) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: (((clientX - box.left) / box.width) * 2 - 1) * (box.width / box.height),
      y: 1 - ((clientY - box.top) / box.height) * 2,
    };
  };
  const calm = reducedMotion ? 0.3 : 1;
  const anyInk = () => INKS[Math.floor(Math.random() * INKS.length)];
  const bloom = (x: number, y: number, radius: number, color: Color, push = 1, hold = 0.22) => {
    const angle = Math.random() * Math.PI * 2;
    splats.push({
      x,
      y,
      radius,
      radial: 9 * push * calm,
      fx: Math.cos(angle) * 3 * push * calm,
      fy: Math.sin(angle) * 3 * push * calm,
      color,
      strength: 5,
      until: seconds() + hold,
    });
  };
  const toss = (x: number, y: number, dx: number, dy: number, power: number, delay = 0) => {
    bursts.push({ x, y, at: seconds() + delay, seed: Math.random(), dx, dy, power, heard: false });
    if (bursts.length > BURSTS) bursts.shift();
  };

  function render(nowMs: number) {
    if (destroyed) return;
    frame = requestAnimationFrame(render);
    const elapsed = nowMs - previous;
    previous = nowMs;
    const time = seconds();
    const dt = Math.min(Math.max(elapsed, 1) / 1000, 1 / 30);

    // Gaps over 400ms are tab switches, not slow frames.
    if (elapsed < 400 && ++countedFrames >= 50) {
      if (slowFrames > 30 && quality < QUALITY.length - 1) quality++;
      countedFrames = slowFrames = 0;
    } else if (elapsed > 24) slowFrames++;
    const tier = QUALITY[quality];

    const dpr = Math.min(window.devicePixelRatio || 1, tier.dpr);
    const limit = device.limits.maxTextureDimension2D;
    const width = Math.min(limit, Math.max(2, Math.round(canvas.clientWidth * dpr)));
    const height = Math.min(limit, Math.max(2, Math.round(canvas.clientHeight * dpr)));
    const aspect = width / height;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    // Mobile toolbars nudge the height constantly; only rebuild on real changes.
    let rebuilt = false;
    if (!fluid || Math.abs(fluid.aspect / aspect - 1) > 0.25) {
      fluid?.destroy();
      fluid = createFluid(aspect);
      rebuilt = true;
    }
    const screen = `${width}x${height}`;
    if (rebuilt || !digits || digits.screen !== screen || digits.quality !== quality) {
      digits?.texture.destroy();
      const field = surface(width * tier.numerals, height * tier.numerals);
      const dye = fluid.dye;
      digits = {
        ...field,
        quality,
        screen,
        group: bind(numerals, { 0: U, 1: sampler, 2: atlas.createView(), 4: field.view }),
        composite: dye.map((item) => bind(composite, { 0: U, 1: sampler, 2: item.view, 3: field.view })),
      };
    }

    const slots = scene ? layoutScene(scene, aspect).slots : [];
    const fresh = shown.length !== slots.length;
    if (fresh) shown = slots.map((slot) => ({ glyph: slot.glyph, tone: slot.tone, before: slot.glyph, at: time }));
    slots.forEach((slot, i) => {
      const state = shown[i];
      const changed = state.glyph !== slot.glyph;
      if (changed) shown[i] = { glyph: slot.glyph, tone: slot.tone, before: state.glyph, at: time };
      if (changed || fresh) bloom(slot.x, slot.y, slot.height * 0.3, INKS[slot.tone % INKS.length], 0.5 + slot.height * 0.6);
    });

    if (celebrate) {
      celebrate = false;
      for (let i = 0; i < 9; i++) {
        const angle = (i / 9) * Math.PI * 2;
        bloom(Math.cos(angle) * aspect * 0.5, Math.sin(angle) * 0.45, 0.2, INKS[i % INKS.length], 1.2, 0.3);
      }
      for (const side of [-1, 1]) {
        toss(side * aspect, -0.9, -side * 1.6 * Math.min(aspect, 1.4), 3.6, 1.5);
        toss(side * aspect, -0.4, -side * 1.8 * Math.min(aspect, 1.4), 2.6, 1.4, 0.25);
      }
      toss(0, 0, 0, 1, 1.9, 0.05);
      nextParty = time + 1;
    }
    if (scene?.phase === "year" && time > nextParty) {
      const x = (Math.random() * 1.7 - 0.85) * aspect;
      const y = Math.random() * 1.1 - 0.2;
      toss(x, y, 0, 0.6, 0.7 + Math.random() * 0.5);
      bloom(x, y, 0.11, anyInk(), 0.9);
      nextParty = time + (reducedMotion ? 2.5 : 0.35 + Math.random() * 0.6);
    }

    // Slow wandering brushes keep a wash of colour drifting near the edges.
    const active: Splat[] = [0, 1, 2].map((i) => {
      const t = time * 0.12 * calm + i * 2.1;
      return {
        x: Math.cos(t * 1.3 + i) * aspect * 0.9,
        y: Math.sin(t * 1.7 + i * 1.4) * 0.85,
        radius: 0.24,
        radial: 0,
        fx: -Math.sin(t * 1.3) * 0.7 * calm,
        fy: Math.cos(t * 1.7) * 0.7 * calm,
        color: INKS[(Math.floor(time / 7) + i * 2) % INKS.length],
        strength: 0.42,
        until: 0,
      };
    });
    splats = splats.filter((splat) => splat.until > time).slice(-(MAX_SPLATS - active.length));
    active.push(...splats);

    uniforms.set([width, height, time % 3600, dt, aspect, calm, slots.length, active.length], 0);
    uniforms[8] = (slots[0]?.height ?? 0.5) * 0.115;
    slots.forEach((slot, i) => {
      const { before, at, tone } = shown[i];
      uniforms.set([slot.x, slot.y, slot.height, slot.glyph], 12 + i * 4);
      uniforms.set([before, Math.min(1, (time - at) / MORPH_SECONDS), tone, time - at], 44 + i * 4);
    });
    active.forEach((splat, i) => {
      const absorb = splat.color.map((channel) => (1 - channel) * splat.strength);
      uniforms.set([splat.x, splat.y, splat.radius, splat.radial, splat.fx, splat.fy, 0, 0, ...absorb, 0], SPLATS_AT + i * 12);
    });
    device.queue.writeBuffer(uniformBuffer, 0, uniforms);

    bursts = bursts.filter((burst) => time - burst.at < 4.5);
    bursts.forEach((burst, i) => {
      burstData.set([burst.x, burst.y, time - burst.at, burst.seed, burst.dx, burst.dy, burst.power, 0], i * BURST_FLOATS);
      if (!burst.heard && time >= burst.at) {
        burst.heard = true;
        options.onBurst();
      }
    });
    if (bursts.length) device.queue.writeBuffer(burstBuffer, 0, burstData);

    const encoder = device.createCommandEncoder();
    const steps = encoder.beginComputePass();
    const run = (pipeline: GPUComputePipeline, group: GPUBindGroup, size: { width: number; height: number }) => {
      steps.setPipeline(pipeline);
      steps.setBindGroup(0, group);
      steps.dispatchWorkgroups(Math.ceil(size.width / WORKGROUP), Math.ceil(size.height / WORKGROUP));
    };
    run(velocity, fluid.velocity[parity], fluid.sim);
    run(divergence, fluid.divergence, fluid.sim);
    // An even count always leaves the newest pressure in texture 0.
    for (let i = 0; i < tier.iterations; i++) run(pressure, fluid.pressure[i % 2], fluid.sim);
    run(project, fluid.project[parity], fluid.sim);
    run(ink, fluid.ink[parity], fluid.inkSize);
    run(numerals, digits.group, digits);
    steps.end();

    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: context!.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" }],
    });
    pass.setPipeline(composite);
    pass.setBindGroup(0, digits.composite[1 - parity]);
    pass.draw(3);
    if (bursts.length) {
      pass.setPipeline(confetti);
      pass.setBindGroup(0, confettiGroup);
      pass.draw(6, bursts.length * PIECES);
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
    parity = 1 - parity;
  }

  void device.lost.then((info) => {
    if (destroyed) return;
    destroyed = true;
    cancelAnimationFrame(frame);
    console.warn("WebGPU device lost", info.message);
    options.onLost();
  });
  frame = requestAnimationFrame(render);

  return {
    setScene(next) {
      if (next.phase === "year" && scene?.phase !== "year") celebrate = true;
      scene = next;
    },
    stir(clientX, clientY) {
      const point = toWorld(clientX, clientY);
      const at = seconds();
      if (stirred && at - stirred.at < 0.2) {
        const span = Math.max(at - stirred.at, 1 / 120);
        const speed = (delta: number) => Math.max(-3, Math.min(3, delta / span)) * 9 * calm;
        splats.push({
          ...point,
          radius: 0.07,
          radial: 0,
          fx: speed(point.x - stirred.x),
          fy: speed(point.y - stirred.y),
          color: INKS[Math.floor(at * 1.5) % INKS.length],
          strength: 3.5,
          until: at + 0.05,
        });
      }
      stirred = { ...point, at };
    },
    pop(clientX, clientY) {
      const { x, y } = toWorld(clientX, clientY);
      bloom(x, y, 0.1, anyInk(), 1.1);
      toss(x, y, 0, 0.8, 0.85);
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(frame);
      device.destroy();
    },
  };
}
