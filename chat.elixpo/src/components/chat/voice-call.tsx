"use client";

import { Mic, MicOff, PhoneOff } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { FromBrowser, ToBrowser } from "@/lib/voice/relay";

const RATE = 24_000;
type Phase = "connecting" | "listening" | "thinking" | "searching" | "speaking" | "ended";
const STATUS: Record<Phase, string> = {
  connecting: "Connecting",
  listening: "Listening",
  thinking: "Thinking",
  searching: "Searching the web",
  speaking: "Speaking",
  ended: "Call ended",
};

const toBase64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
function toSamples(base64: string): Float32Array<ArrayBuffer> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const whole = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
  return Float32Array.from(whole, (value) => value / 32768);
}

/** Plays the reply as it arrives and knows how much of it has been heard. */
class Player {
  private sources = new Set<AudioBufferSourceNode>();
  private end = 0;
  private start = 0;
  private item = "";
  readonly level: AnalyserNode;
  private element = new Audio();

  constructor(
    private context: AudioContext,
    private onIdle: () => void,
  ) {
    this.level = context.createAnalyser();
    // Sound from an audio element is what browsers cancel out of the microphone.
    const output = context.createMediaStreamDestination();
    this.level.connect(output);
    this.element.srcObject = output.stream;
    this.element.play().catch(() => {});
  }

  play(item: string, samples: Float32Array<ArrayBuffer>) {
    if (!samples.length) return;
    const buffer = this.context.createBuffer(1, samples.length, RATE);
    buffer.copyToChannel(samples, 0);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.level);
    const at = Math.max(this.end, this.context.currentTime + 0.05);
    if (item !== this.item) {
      this.item = item;
      this.start = at;
    }
    this.end = at + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      if (this.sources.delete(source) && !this.sources.size) this.onIdle();
    };
    source.start(at);
  }

  get busy() {
    return this.sources.size > 0;
  }

  /** Stops at once. Says what was cut off, if anything was. */
  cut(): { item: string; ms: number } | null {
    if (!this.sources.size) return null;
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.end = 0;
    return { item: this.item, ms: Math.max(0, (this.context.currentTime - this.start) * 1000) };
  }

  close() {
    this.cut();
    this.element.srcObject = null;
  }
}

function loudness(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>) {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const value of buffer) sum += value * value;
  return Math.min(1, Math.sqrt(sum / buffer.length) * 5);
}

export function VoiceCall({
  chatId,
  projectId,
  onClose,
}: {
  chatId?: string;
  projectId?: string;
  /** Called with the chat the call was saved in, if anything was said. */
  onClose: (conversationId?: string) => void;
}) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [heard, setHeard] = useState("");
  const [reply, setReply] = useState({ item: "", text: "" });
  const [searching, setSearching] = useState("");
  const [left, setLeft] = useState<number | null>(null);
  const [ended, setEnded] = useState<{ reason: string; message: string } | null>(null);
  const [muted, setMuted] = useState(false);
  const orb = useRef<HTMLDivElement>(null);
  const microphone = useRef<MediaStream | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const saved = useRef(chatId);
  const close = useRef(onClose);
  close.current = onClose;
  const hungUp = useRef(false);
  const silence = useRef(() => {});
  const timer = useRef(0);

  useEffect(() => {
    let gone = false;
    let frame = 0;
    let context: AudioContext | null = null;
    let player: Player | null = null;
    /** Set when the server has ended the call but the last answer is still playing. */
    let last: { reason: string; message: string } | null = null;

    const release = () => {
      cancelAnimationFrame(frame);
      for (const track of microphone.current?.getTracks() ?? []) track.stop();
      player?.close();
      player = null;
      if (context && context.state !== "closed") context.close();
      orb.current?.style.setProperty("--level", "0");
    };
    const stop = (reason: string, message: string) => {
      if (gone) return;
      gone = true;
      release();
      socket.current?.close();
      setPhase("ended");
      setEnded({ reason, message });
    };
    const send = (event: FromBrowser) => {
      if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(event));
    };

    const receive = (event: ToBrowser) => {
      if (hungUp.current && event.type !== "saved" && event.type !== "ended") return;
      switch (event.type) {
        case "ready":
          setLeft(event.left);
          setPhase("listening");
          break;
        case "speaking": {
          const cut = player?.cut();
          if (cut) send({ type: "interrupt", ...cut });
          setPhase("listening");
          break;
        }
        case "heard":
          setHeard(event.text);
          setPhase((now) => (now === "listening" ? "thinking" : now));
          break;
        case "audio":
          player?.play(event.item, toSamples(event.data));
          setPhase("speaking");
          break;
        case "said":
          setReply((now) => ({ item: event.item, text: (now.item === event.item ? now.text : "") + event.text }));
          break;
        case "searching":
          setSearching(event.query);
          setPhase("searching");
          break;
        case "saved":
          saved.current = event.conversationId;
          setLeft(event.left);
          break;
        case "ended":
          if (player?.busy && !hungUp.current) {
            last = event;
            for (const track of microphone.current?.getTracks() ?? []) track.stop();
          } else stop(event.reason, event.message);
          break;
      }
    };

    const start = async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch {
        return stop("microphone", "Allow microphone access in your browser to talk.");
      }
      if (gone) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      microphone.current = stream;
      const audio = new AudioContext();
      context = audio;
      await audio.audioWorklet.addModule("/voice-capture.js");
      if (gone) return;
      await audio.resume();
      const output = new Player(audio, () => {
        if (last) stop(last.reason, last.message);
        else setPhase((now) => (now === "speaking" ? "listening" : now));
      });
      player = output;
      silence.current = () => output.cut();
      const source = audio.createMediaStreamSource(stream);
      const capture = new AudioWorkletNode(audio, "voice-capture", { numberOfOutputs: 0 });
      const input = audio.createAnalyser();
      source.connect(capture);
      source.connect(input);
      capture.port.onmessage = (event) => send({ type: "audio", data: toBase64(event.data) });

      const buffer = new Float32Array(input.fftSize);
      const draw = () => {
        const level = Math.max(loudness(input, buffer), loudness(output.level, buffer));
        orb.current?.style.setProperty("--level", level.toFixed(3));
        frame = requestAnimationFrame(draw);
      };
      draw();

      const query = new URLSearchParams();
      if (chatId) query.set("chat", chatId);
      else if (projectId) query.set("project", projectId);
      const line = new WebSocket(`${window.location.origin.replace("http", "ws")}/api/voice?${query}`);
      socket.current = line;
      line.onmessage = (event) => receive(JSON.parse(event.data));
      line.onclose = () => {
        if (hungUp.current) {
          gone = true;
          release();
          close.current(saved.current);
        } else if (!last) stop("error", "The call was cut off. Check your connection and try again.");
      };
    };
    start().catch(() => stop("error", "The call could not start in this browser."));

    return () => {
      gone = true;
      clearTimeout(timer.current);
      release();
      socket.current?.close();
    };
  }, [chatId, projectId]);

  const hangUp = () => {
    if (hungUp.current) return;
    hungUp.current = true;
    for (const track of microphone.current?.getTracks() ?? []) track.stop();
    silence.current();
    const line = socket.current;
    if (line?.readyState !== WebSocket.OPEN) return onClose(saved.current);
    // The server saves what was being said and then closes the line.
    setPhase("ended");
    line.send(JSON.stringify({ type: "end" } satisfies FromBrowser));
    timer.current = window.setTimeout(() => onClose(saved.current), 5000);
  };
  const mute = () => {
    for (const track of microphone.current?.getAudioTracks() ?? []) track.enabled = muted;
    setMuted(!muted);
  };

  return (
    <section className="call" aria-label="Voice call">
      <p className="call-left">{left !== null && !ended ? `${Math.floor(left).toLocaleString()} credits left` : ""}</p>
      <div className="call-stage">
        <div className="call-orb" ref={orb} data-phase={phase}>
          <img src="/chat.elixpo.png" alt="" width={150} height={150} />
        </div>
        <p className="call-status" role="status">
          {phase === "listening" && muted ? "You are muted" : STATUS[phase]}
        </p>
        {ended ? (
          <p className="call-end">{ended.message}</p>
        ) : (
          <div className="call-captions">
            {phase === "connecting" && <p className="muted">Lumi is picking up.</p>}
            {phase === "listening" && !heard && !reply.text && (
              <p className="muted">Say hello. You can interrupt at any time.</p>
            )}
            {heard && <p className="call-you">{heard}</p>}
            {phase === "searching" ? <p className="muted">“{searching}”</p> : reply.text && <p>{reply.text}</p>}
          </div>
        )}
      </div>
      {ended ? (
        <div className="call-actions">
          <button type="button" className="btn btn-dark" onClick={() => onClose(saved.current)}>
            Back to the chat
          </button>
          {ended.reason === "credits" && (
            <Link className="btn" href="/settings?section=plan">
              Get more credits
            </Link>
          )}
        </div>
      ) : (
        <div className="call-actions">
          <button type="button" className="call-btn" aria-pressed={muted} onClick={mute}>
            {muted ? <MicOff size={20} /> : <Mic size={20} />}
            <span>{muted ? "Unmute" : "Mute"}</span>
          </button>
          <button type="button" className="call-btn call-hang" onClick={hangUp}>
            <PhoneOff size={20} />
            <span>End</span>
          </button>
        </div>
      )}
    </section>
  );
}
