import { useEffect, useRef, useState } from 'react';

export interface Player {
  playing: boolean;
  position: number;
  volume: number;
  toggle: () => void;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  setVolume: (value: number) => void;
}

/** Plays the rendered mix buffer and tracks the playhead. */
export function usePlayer(buffer: AudioBuffer | null): Player {
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const offsetRef = useRef(0);
  const startedAtRef = useRef(0);
  const rafRef = useRef(0);
  const playingRef = useRef(false);
  const bufferRef = useRef<AudioBuffer | null>(buffer);
  bufferRef.current = buffer;

  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [volume, setVolumeState] = useState(0.9);

  const duration = buffer ? buffer.duration : 0;

  const stopNodes = () => {
    if (sourceRef.current) {
      sourceRef.current.onended = null;
      try {
        sourceRef.current.stop();
      } catch {
        /* already stopped */
      }
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    playingRef.current = false;
    setPlaying(false);
  };

  const tick = () => {
    const ctx = contextRef.current;
    if (!ctx) return;
    const next = offsetRef.current + (ctx.currentTime - startedAtRef.current);
    const limit = bufferRef.current?.duration ?? 0;
    if (next >= limit) {
      stopNodes();
      setPosition(limit);
      offsetRef.current = 0;
      return;
    }
    setPosition(next);
    rafRef.current = requestAnimationFrame(tick);
  };

  const start = async (from: number) => {
    const buf = bufferRef.current;
    if (!buf) return;
    if (!contextRef.current) {
      contextRef.current = new AudioContext();
      gainRef.current = contextRef.current.createGain();
      gainRef.current.connect(contextRef.current.destination);
    }
    const ctx = contextRef.current;
    if (ctx.state === 'suspended') await ctx.resume();
    if (!gainRef.current) {
      gainRef.current = ctx.createGain();
      gainRef.current.connect(ctx.destination);
    }
    stopNodes();
    const startAt = Math.max(0, Math.min(from, buf.duration - 0.02));
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(gainRef.current);
    node.onended = () => {
      if (playingRef.current && sourceRef.current === node) {
        stopNodes();
        setPosition(0);
        offsetRef.current = 0;
      }
    };
    node.start(0, startAt);
    sourceRef.current = node;
    gainRef.current.gain.value = volume;
    offsetRef.current = startAt;
    startedAtRef.current = ctx.currentTime;
    playingRef.current = true;
    setPlaying(true);
    setPosition(startAt);
    rafRef.current = requestAnimationFrame(tick);
  };

  const pause = () => {
    const ctx = contextRef.current;
    const current = ctx ? offsetRef.current + (ctx.currentTime - startedAtRef.current) : position;
    stopNodes();
    offsetRef.current = Math.max(0, current);
    setPosition(Math.max(0, current));
  };

  const seek = (seconds: number) => {
    const clamped = Math.max(0, Math.min(duration, seconds));
    if (playingRef.current) {
      void start(clamped);
    } else {
      offsetRef.current = clamped;
      setPosition(clamped);
    }
  };

  const play = () => {
    if (playingRef.current) return;
    void start(offsetRef.current >= duration - 0.05 ? 0 : offsetRef.current);
  };

  useEffect(() => {
    stopNodes();
    offsetRef.current = 0;
    startedAtRef.current = 0;
    setPosition(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buffer]);

  useEffect(() => {
    if (gainRef.current) gainRef.current.gain.value = volume;
  }, [volume]);

  useEffect(() => () => stopNodes(), []);

  return {
    playing,
    position,
    volume,
    toggle: () => (playingRef.current ? pause() : play()),
    play,
    pause,
    seek,
    setVolume: setVolumeState,
  };
}
