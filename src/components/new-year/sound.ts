export type Sound = { tick: (final: boolean) => void; pop: () => void; fanfare: () => void; close: () => void };

const SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5];

/** Everything is synthesised, so the page ships no audio files. */
export function createSound(): Sound {
  const ctx = new AudioContext();
  const master = ctx.createGain();
  master.gain.value = 0.4;
  master.connect(ctx.destination);

  const note = (frequency: number, peak: number, length: number, delay = 0) => {
    const at = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(peak, at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
    osc.connect(gain).connect(master);
    osc.start(at);
    osc.stop(at + length);
  };

  return {
    tick: (final) => (final ? note(392, 0.6, 0.5) : note(1046.5, 0.05, 0.12)),
    pop: () => note(SCALE[Math.floor(Math.random() * SCALE.length)], 0.2, 0.35),
    fanfare: () => SCALE.forEach((frequency, i) => note(frequency, 0.4, 1.4, i * 0.09)),
    close: () => void ctx.close(),
  };
}
