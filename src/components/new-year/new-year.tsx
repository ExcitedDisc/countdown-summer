"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, Sparkles, Square, Volume2, VolumeX } from "lucide-react";
import { cn } from "@/lib/utils";
import { createEngine, type Engine } from "./engine";
import { layoutScene, type Scene } from "./scene";
import { createSound, type Sound } from "./sound";

const PREVIEW_LEAD = 12;
const PREVIEW_PARTY = 16;
const UNIT_LABELS = ["Days", "Hours", "Minutes", "Seconds"];

/** UTC offsets in force at midnight on 1 January 2027. */
const CITIES = [
  { name: "Kiritimati", offset: 14 },
  { name: "Auckland", offset: 13 },
  { name: "Sydney", offset: 11 },
  { name: "Tokyo", offset: 9 },
  { name: "Delhi", offset: 5.5 },
  { name: "Dubai", offset: 4 },
  { name: "London", offset: 0 },
  { name: "New York", offset: -5 },
  { name: "Los Angeles", offset: -8 },
  { name: "Honolulu", offset: -10 },
];

/** Whole seconds since the epoch at which 2027 begins; null is the visitor's own zone. */
function midnightIn(offset: number | null) {
  const ms = offset === null ? new Date(2027, 0, 1).getTime() : Date.UTC(2027, 0, 1) - offset * 3_600_000;
  return ms / 1000;
}

function subscribeClock(onChange: () => void) {
  const interval = setInterval(onChange, 50);
  return () => clearInterval(interval);
}
const readClock = () => Math.floor(Date.now() / 1000);

function subscribeSize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}
const readAspect = () => window.innerWidth / window.innerHeight;

const pad = (value: number) => String(value).padStart(2, "0");

function split(left: number) {
  return [Math.floor(left / 86400), Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
}

function sceneFor(left: number): Scene {
  if (left <= 0) return { phase: "year", groups: ["2027"] };
  if (left <= 60) return { phase: "final", groups: [left < 10 ? String(left) : pad(left)] };
  const parts = split(left);
  const first = parts.findIndex((part) => part > 0);
  return { phase: "cruise", groups: parts.slice(Math.min(first, 2)).map(pad) };
}

function shortLeft(left: number) {
  if (left <= 0) return "In 2027";
  const [days, hours, minutes, seconds] = split(left);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m ${pad(seconds)}s`;
}

export function NewYear({ fontFamily }: { fontFamily: string }) {
  const now = useSyncExternalStore(subscribeClock, readClock, () => null);
  const aspect = useSyncExternalStore(subscribeSize, readAspect, () => 1.6);
  const [zone, setZone] = useState<string | null>(null);
  const [previewAt, setPreviewAt] = useState<number | null>(null);
  const [renderer, setRenderer] = useState<"loading" | "gpu" | "fallback">("loading");
  const [sound, setSound] = useState<Sound | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const soundRef = useRef<Sound | null>(null);

  const offset = CITIES.find((city) => city.name === zone)?.offset ?? null;
  const previewing = previewAt !== null && now !== null && now < previewAt + PREVIEW_PARTY;
  const target = previewing ? previewAt : midnightIn(offset);
  const left = now === null ? null : Math.max(0, target - now);
  const scene = useMemo(() => (left === null ? null : sceneFor(left)), [left]);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current!;

    document.fonts
      .load(`700 100px ${fontFamily}`, "0123456789")
      .catch(() => [])
      .then(() =>
        cancelled
          ? null
          : createEngine({
              canvas,
              fontFamily,
              reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
              onBurst: () => soundRef.current?.pop(),
              onLost: () => setRenderer("fallback"),
            })
      )
      .catch((error: unknown) => {
        console.error("WebGPU unavailable", error);
        return null;
      })
      .then((engine) => {
        if (cancelled) return engine?.destroy();
        engineRef.current = engine;
        setRenderer(engine ? "gpu" : "fallback");
      });

    return () => {
      cancelled = true;
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [fontFamily]);

  useEffect(() => {
    if (scene) engineRef.current?.setScene(scene);
  }, [scene, renderer]);

  useEffect(() => {
    soundRef.current = sound;
    return () => sound?.close();
  }, [sound]);

  const phase = scene?.phase;
  useEffect(() => {
    if (left === null) return;
    if (left > 0) soundRef.current?.tick(left <= 10);
  }, [left]);
  useEffect(() => {
    if (phase === "year") soundRef.current?.fanfare();
  }, [phase]);

  const togglePreview = useCallback(() => {
    setPreviewAt(previewing ? null : readClock() + PREVIEW_LEAD);
  }, [previewing]);

  const { slots, boxes } = scene ? layoutScene(scene, aspect) : { slots: [], boxes: [] };
  const party = phase === "year";
  const place = zone ? `in ${zone}` : "where you are";
  const button =
    "flex h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full border border-[#1d1b3a]/10 bg-white/80 px-3 text-sm font-medium shadow-sm sm:px-4 backdrop-blur-md transition-colors hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#6a3dff]";

  return (
    <main
      className="fixed inset-0 overflow-hidden bg-[#fdfdff] text-[#1d1b3a] select-none"
      style={{ backgroundImage: renderer === "gpu" ? undefined : WASHES }}
    >
      <canvas
        ref={canvasRef}
        aria-hidden
        className={cn(
          "absolute inset-0 h-full w-full touch-none transition-opacity duration-1000",
          renderer === "gpu" ? "opacity-100" : "opacity-0"
        )}
        onPointerMove={(event) => engineRef.current?.stir(event.clientX, event.clientY)}
        onPointerDown={(event) => engineRef.current?.pop(event.clientX, event.clientY)}
      />

      {renderer === "fallback" &&
        slots.map((slot, i) => (
          <span
            key={i}
            aria-hidden
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 bg-clip-text leading-none font-bold text-transparent"
            style={{
              fontFamily,
              left: `${50 + (slot.x / aspect) * 50}%`,
              top: `${50 - slot.y * 50}%`,
              fontSize: `${slot.height * 68}dvh`,
              backgroundImage: `linear-gradient(${TONES[slot.tone % TONES.length].join(",")})`,
            }}
          >
            {slot.glyph}
          </span>
        ))}

      {scene?.phase === "cruise" &&
        boxes.map((box, i) => (
          <span
            key={i}
            aria-hidden
            className="pointer-events-none absolute -translate-x-1/2 text-sm font-medium text-[#1d1b3a]/80 sm:text-lg"
            style={{
              left: `${50 + (box.x / aspect) * 50}%`,
              top: `calc(${50 - (box.y - box.height / 2) * 50}% + 0.6rem)`,
            }}
          >
            {UNIT_LABELS[UNIT_LABELS.length - boxes.length + i]}
          </span>
        ))}

      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-4 sm:p-6">
        <div>
          <h1 className="text-xl leading-tight font-semibold whitespace-nowrap sm:text-4xl" style={{ fontFamily }}>
            {party ? "Happy New Year" : "Countdown to 2027"}
          </h1>
          <p className="mt-1 max-w-[22ch] text-sm text-[#1d1b3a]/75 sm:max-w-none">
            {previewing ? "Rehearsing midnight" : party ? `It's 2027 ${place}` : `Until midnight ${place}`}
          </p>
          <Link
            href="/"
            className="pointer-events-auto mt-2 inline-flex items-center gap-1.5 py-1 text-sm text-[#1d1b3a]/75 underline-offset-4 hover:text-[#1d1b3a] hover:underline"
          >
            <ArrowLeft className="size-4" aria-hidden /> School holidays
          </Link>
        </div>
        <div className="pointer-events-auto flex gap-2">
          <button type="button" className={button} onClick={togglePreview} disabled={now === null}>
            {previewing ? <Square className="hidden size-4 sm:block" aria-hidden /> : <Sparkles className="hidden size-4 sm:block" aria-hidden />}
            {previewing ? "Stop" : "Preview"}
            <span className="-ml-1 hidden sm:inline">{previewing ? "preview" : "midnight"}</span>
          </button>
          <button
            type="button"
            className={button}
            aria-label="Sound"
            aria-pressed={sound !== null}
            onClick={() => setSound(sound ? null : createSound())}
          >
            {sound ? <Volume2 className="size-4" aria-hidden /> : <VolumeX className="size-4" aria-hidden />}
            <span className="hidden sm:inline">Sound</span>
          </button>
        </div>
      </header>

      <p className="sr-only" role="timer">
        {left === null ? "" : left <= 0 ? "Happy New Year 2027" : `${shortLeft(left)} until 2027 ${place}`}
      </p>

      <nav aria-label="Midnight around the world" className="absolute inset-x-0 bottom-0 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {renderer === "gpu" && (
          <p className="pointer-events-none mb-3 text-center text-sm text-[#1d1b3a]/70">Tap for confetti, drag to paint</p>
        )}
        <ul className="flex [scrollbar-width:none] gap-1 overflow-x-auto px-3 lg:justify-center">
          {[{ name: null, offset: null }, ...CITIES].map((city) => (
            <li key={city.name ?? "here"} className="shrink-0">
              <button
                type="button"
                aria-pressed={zone === city.name}
                onClick={() => {
                  setZone(city.name);
                  setPreviewAt(null);
                }}
                className={cn(
                  "rounded-xl px-3 py-2 text-left transition-colors hover:bg-white/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#6a3dff]",
                  zone === city.name && "bg-white/90 shadow-sm"
                )}
              >
                <span className="block text-sm font-medium">{city.name ?? "Your time"}</span>
                <span className="block min-w-14 text-xs text-[#1d1b3a]/70 tabular-nums">
                  {now === null ? "\u00a0" : shortLeft(Math.max(0, midnightIn(city.offset) - now))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </main>
  );
}

/** Soft colour washes for browsers without WebGPU. */
const WASHES = ["#ff5c8a40 12% 18%", "#ffb30045 88% 14%", "#00cc8540 82% 84%", "#9e4dff38 14% 86%"]
  .map((wash) => {
    const [color, ...at] = wash.split(" ");
    return `radial-gradient(circle at ${at.join(" ")}, ${color}, transparent 45vmax)`;
  })
  .join(",");

const TONES = [
  ["#ff386b", "#ff8029"],
  ["#ffae00", "#ff571f"],
  ["#00cc85", "#009ef0"],
  ["#9e4dff", "#ff3db3"],
  ["#00a8ff", "#574dff"],
];
