import { clearRenderCache } from '../audio/render';
import type { Pcm } from '../audio/pcm';

/** Decoded audio is kept out of React state (it is large and immutable). */
const audio = new Map<string, Pcm>();

export const audioStore = {
  set(id: string, pcm: Pcm) {
    audio.set(id, pcm);
  },
  get(id: string) {
    return audio.get(id);
  },
  has(id: string) {
    return audio.has(id);
  },
  remove(id: string) {
    audio.delete(id);
  },
  clear() {
    audio.clear();
    clearRenderCache();
  },
  snapshot(): Map<string, Pcm> {
    return new Map(audio);
  },
};
