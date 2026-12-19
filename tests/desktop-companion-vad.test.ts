import { describe, expect, test } from "bun:test";
import {
  EnergyVad,
  cleanTranscript,
  encodeWavBase64,
  float32ToInt16,
  hasLoudSpeech,
  int16ToBase64,
  normalizedMicLevel,
  rmsDbfsInt16,
} from "../src/features/desktop-companion/vad";

function frameOf(amplitude: number, samples = 320): Int16Array {
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    // Alternating wave so RMS is well-defined
    arr[i] = Math.round(amplitude * Math.sin((i / samples) * Math.PI * 8));
  }
  return arr;
}

describe("EnergyVad", () => {
  test("opens on sustained speech, fires early snapshot on short pause, and closes after hangover silence", () => {
    const vad = new EnergyVad({ rate: 16_000, startMs: 80, earlyPauseMs: 120, hangoverMs: 220 });
    // 5 frames (100ms) of quiet room floor
    for (let i = 0; i < 5; i += 1) {
      expect(vad.feed(frameOf(20))).toEqual([]);
    }
    expect(vad.isSpeaking).toBe(false);

    // 10 frames (200ms) of clear speech
    let started = false;
    for (let i = 0; i < 10; i += 1) {
      const ev = vad.feed(frameOf(6_000));
      if (ev.some((e) => e.kind === "start")) started = true;
    }
    expect(started).toBe(true);
    expect(vad.isSpeaking).toBe(true);

    // 13 frames (260ms) of silence -> fires early at 120ms, then end at 220ms
    let earlyPcm: Int16Array | undefined;
    let endedPcm: Int16Array | undefined;
    for (let i = 0; i < 13; i += 1) {
      const ev = vad.feed(frameOf(10));
      const early = ev.find((e) => e.kind === "early");
      if (early) earlyPcm = early.pcm;
      const end = ev.find((e) => e.kind === "end");
      if (end) endedPcm = end.pcm;
    }
    expect(earlyPcm).toBeDefined();
    expect(endedPcm).toBeDefined();
    expect(endedPcm!.length).toBeGreaterThan(earlyPcm!.length);
    expect(vad.isSpeaking).toBe(false);
  });

  test("escapes steady fan hum without emitting a fake speech utterance", () => {
    const vad = new EnergyVad({ rate: 16_000, startMs: 80, noiseEscapeMs: 300, hangoverMs: 500 });
    for (let i = 0; i < 5; i += 1) vad.feed(frameOf(20));
    // Feed 600ms of steady moderate fan hum (constant amplitude)
    let emittedEnd = false;
    for (let i = 0; i < 30; i += 1) {
      const ev = vad.feed(frameOf(1_200));
      if (ev.some((e) => e.kind === "end")) emittedEnd = true;
    }
    expect(emittedEnd).toBe(false);
    expect(vad.isSpeaking).toBe(false);
    expect(vad.noiseDb).toBeGreaterThan(-45);
  });

  test("encodes valid 16kHz mono RIFF WAV and raw PCM base64", () => {
    const floats = new Float32Array(320);
    for (let i = 0; i < floats.length; i += 1) floats[i] = 0.25 * Math.sin(i * 0.2);
    const pcm = float32ToInt16(floats);
    expect(rmsDbfsInt16(pcm)).toBeGreaterThan(-30);
    expect(normalizedMicLevel(pcm)).toBeGreaterThan(0.5);

    const b64 = encodeWavBase64(pcm, 16_000);
    const decoded = Buffer.from(b64, "base64");
    expect(decoded.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(decoded.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(decoded.length).toBe(44 + pcm.length * 2);

    const raw = Buffer.from(int16ToBase64(pcm), "base64");
    expect(raw.length).toBe(pcm.length * 2);
  });

  test("filters quiet noise clips and silence hallucinations", () => {
    expect(hasLoudSpeech(frameOf(15, 4_800))).toBe(false);
    expect(hasLoudSpeech(frameOf(5_000, 4_800))).toBe(true);
    expect(cleanTranscript("空。")).toBe("");
    expect(cleanTranscript("[SILENCE]")).toBe("");
    expect(cleanTranscript("嗯。")).toBe("");
    expect(cleanTranscript("关闭计算器")).toBe("关闭计算器");
  });
});
