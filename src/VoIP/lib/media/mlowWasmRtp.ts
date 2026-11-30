/**
 * ============================================================================
 * STACK LAYER 5 — Audio codec (MLow, WASM)
 * ============================================================================
 *
 * Encodes with WhatsApp's proprietary MLow codec via the libopus_mlow-wasm
 * module (useSmpl=true), producing genuine MLow packets (CTL 4050) at a
 * constant 60 ms / 960-sample frame.
 *
 * Flow:
 *   1) Decode source audio to 16 kHz mono float PCM with ffmpeg.
 *   2) Encode complete PCM frames as they arrive, with backpressure.
 *   3) Push frames out one at a time at 60 ms intervals.
 *
 * Why this shape:
 *   - It matches the Docker backend's real-time pacing behavior.
 *   - It avoids bursty delivery, which can make playback drift or sound slow.
 *   - The downstream pipeline only needs bare MLow payloads plus a dummy RTP
 *     header; mediaPipeline / rtpEngine can re-frame them later.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  createEncoder,
  opusGlobalCreate,
  Application,
  type OpusEncoderHandle,
} from "../../vendor/libopus-wasm/index.js";

export interface MlowWasmSenderOptions {
  source: string;
  payloadType?: number;
  ssrc?: number;
  bitrateBps?: number;
  audioFilter?: string;
  onPacket: (packet: { kind: "rtp" | "rtcp"; packet: Uint8Array }) => void | Promise<void>;
  ffmpegPath?: string;
  onError?: (error: Error) => void;
}

const MLOW_FRAME_MS = 60;
const MLOW_SAMPLES_PER_FRAME = (16000 * MLOW_FRAME_MS) / 1000; // 960 samples @ 16 kHz
const MLOW_TIMESTAMP_STEP_48K = (48000 * MLOW_FRAME_MS) / 1000; // 2880 @ 48 kHz RTP clock

type SenderRuntime = {
  spawn: typeof spawn;
  opusGlobalCreate: typeof opusGlobalCreate;
  createEncoder: typeof createEncoder;
};

export class MlowWasmRtpSender {
  #runtime: SenderRuntime;
  #ffmpegPath: string;
  #payloadType: number;
  #ssrc: number;
  #bitrateBps: number;
  #audioFilter: string;
  #onPacket: (packet: { kind: "rtp" | "rtcp"; packet: Uint8Array }) => void | Promise<void>;
  #source: string;

  #session: { abort: AbortController; child: ChildProcess | null } | null = null;
  #startPromise: Promise<void> | null = null;
  #onError?: (error: Error) => void;

  #seq = 0;
  #timestamp = 0;

  constructor(options: MlowWasmSenderOptions, runtime: SenderRuntime = { spawn, opusGlobalCreate, createEncoder }) {
    this.#runtime = runtime;
    this.#ffmpegPath = options.ffmpegPath || "ffmpeg";
    this.#payloadType = options.payloadType ?? 120;
    this.#ssrc = options.ssrc ?? ((Math.random() * 0xffffffff) >>> 0);
    this.#bitrateBps = options.bitrateBps ?? 25000;
    this.#audioFilter = options.audioFilter ?? "aresample=resampler=swr:cutoff=0.99";
    this.#onPacket = options.onPacket;
    this.#source = options.source;
    this.#onError = options.onError;
  }

  start(): Promise<void> {
    if (this.#startPromise) return this.#startPromise;
    const session = { abort: new AbortController(), child: null as ChildProcess | null };
    this.#session = session;
    let ready = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    this.#startPromise = started;
    void this.#run(session, () => {
      if (!ready) { ready = true; resolveReady(); }
    }).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!ready) rejectReady(failure);
      else if (!session.abort.signal.aborted) {
        if (!this.#onError) console.error("MLow sender failed", failure);
        else try { this.#onError(failure); } catch (callbackError) {
          console.error("MLow sender error callback failed", callbackError);
        }
      }
    }).finally(() => {
      if (this.#session === session) { this.#session = null; this.#startPromise = null; }
    });
    return started;
  }

  async #run(session: { abort: AbortController; child: ChildProcess | null }, ready: () => void): Promise<void> {
    const signal = session.abort.signal;
    let encoder: OpusEncoderHandle | null = null;
    try {
      await this.#runtime.opusGlobalCreate();
      signal.throwIfAborted();
      encoder = await this.#runtime.createEncoder({
        sampleRate: 16000, channels: 1, application: Application.Voip,
        bitrate: this.#bitrateBps, complexity: 9, frameSize: MLOW_SAMPLES_PER_FRAME,
        useSmpl: true, dtx: true,
      });
      signal.throwIfAborted();
      // Re-open finite sources after EOF, preserving the existing repeat behavior
      // without retaining all decoded or encoded frames in memory.
      while (!signal.aborted) await this.#decodePass(session, encoder, ready);
    } finally {
      if (encoder) encoder.free();
    }
  }

  async #emitFrame(mlow: Uint8Array, signal: AbortSignal): Promise<void> {
    const pkt = new Uint8Array(12 + mlow.length);

    pkt[0] = 0x80;
    pkt[1] = this.#payloadType & 0x7f;

    pkt[2] = (this.#seq >> 8) & 0xff;
    pkt[3] = this.#seq & 0xff;

    pkt[4] = (this.#timestamp >>> 24) & 0xff;
    pkt[5] = (this.#timestamp >>> 16) & 0xff;
    pkt[6] = (this.#timestamp >>> 8) & 0xff;
    pkt[7] = this.#timestamp & 0xff;

    pkt[8] = (this.#ssrc >>> 24) & 0xff;
    pkt[9] = (this.#ssrc >>> 16) & 0xff;
    pkt[10] = (this.#ssrc >>> 8) & 0xff;
    pkt[11] = this.#ssrc & 0xff;

    pkt.set(mlow, 12);

    this.#seq = (this.#seq + 1) & 0xffff;
    this.#timestamp = (this.#timestamp + MLOW_TIMESTAMP_STEP_48K) >>> 0;

    signal.throwIfAborted();
    const delivered = Promise.resolve(this.#onPacket({ kind: "rtp", packet: pkt }));
    await new Promise<void>((resolve, reject) => {
      const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      delivered.then(
        () => { signal.removeEventListener("abort", abort); resolve(); },
        (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
      );
    });
  }

  async #decodePass(
    session: { abort: AbortController; child: ChildProcess | null },
    encoder: OpusEncoderHandle,
    ready: () => void,
  ): Promise<void> {
    const signal = session.abort.signal;
    signal.throwIfAborted();
    const inputArgs = this.#source.startsWith("lavfi:")
      ? ["-f", "lavfi", "-i", this.#source.slice("lavfi:".length)]
      : ["-i", this.#source];
    const args = ["-hide_banner", "-loglevel", "error", ...inputArgs, "-vn", "-map", "0:a:0",
      ...(this.#audioFilter ? ["-af", this.#audioFilter] : []), "-ac", "1", "-ar", "16000",
      "-af", "atempo=1.17", "-f", "f32le", "pipe:1"];
    const child = this.#runtime.spawn(this.#ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    session.child = child;
    let stderr = Buffer.alloc(0);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk.subarray(-1024)]).subarray(-1024);
    });
    const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      let spawnError: Error | undefined;
      child.once("error", (error) => { spawnError = error; });
      child.once("close", (code) => resolve({ code, error: spawnError }));
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      child.stdout.destroy();
      child.kill("SIGTERM");
      killTimer = setTimeout(() => { child.kill("SIGKILL"); }, 1000);
      killTimer.unref();
    };
    child.once("close", () => { if (killTimer) clearTimeout(killTimer); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const frameBytes = MLOW_SAMPLES_PER_FRAME * 4;
    const pending = Buffer.alloc(frameBytes);
    let used = 0;
    let frames = 0;
    let nextFrameAt = 0;
    const emitPending = async () => {
      const wait = Math.max(0, nextFrameAt - performance.now());
      if (wait) await delay(wait, undefined, { signal });
      signal.throwIfAborted();
      const samples = new Float32Array(MLOW_SAMPLES_PER_FRAME);
      for (let i = 0; i < samples.length; i++) samples[i] = pending.readFloatLE(i * 4);
      const encoded = encoder.encodeFloat(samples);
      if (!encoded || encoded.length === 0) throw new Error("MLow WASM encoder produced an empty frame");
      await this.#emitFrame(encoded, signal);
      signal.throwIfAborted();
      frames++;
      ready();
      nextFrameAt = performance.now() + MLOW_FRAME_MS;
      used = 0;
    };
    try {
      for await (const data of child.stdout) {
        const chunk = data as Buffer;
        let offset = 0;
        while (offset < chunk.length) {
          signal.throwIfAborted();
          const bytes = Math.min(frameBytes - used, chunk.length - offset);
          chunk.copy(pending, used, offset, offset + bytes);
          used += bytes;
          offset += bytes;
          if (used === frameBytes) await emitPending();
        }
      }
      const result = await closed;
      signal.throwIfAborted();
      if (result.error) throw result.error;
      if (result.code !== 0) throw new Error(`ffmpeg exit ${result.code}: ${stderr.toString().slice(-200)}`);
      if (used) {
        if (used % 4 !== 0) throw new Error("ffmpeg produced incomplete PCM sample");
        pending.fill(0, used);
        await emitPending();
      }
      if (!frames) throw new Error("MLow WASM encoder produced no frames");
      // Pace the last frame before starting the next pass.
      const wait = Math.max(0, nextFrameAt - performance.now());
      if (wait) await delay(wait, undefined, { signal });
    } finally {
      signal.removeEventListener("abort", abort);
      if (session.child === child) session.child = null;
      if (!signal.aborted && child.exitCode === null && child.signalCode === null) abort();
    }
  }

  stop(): void {
    const session = this.#session;
    this.#session = null;
    this.#startPromise = null;
    session?.abort.abort(new Error("MLow sender stopped"));
  }

}

export const MLOW_WASM_RTP_TIMESTAMP_STEP_48K = MLOW_TIMESTAMP_STEP_48K;