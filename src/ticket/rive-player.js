// Plays the approved Standby.riv exactly as player.html does: @rive-app/canvas-advanced 2.45.0,
// the Standby artboard (1000 x 914), one LinearAnimationInstance for "Departure" at 60 fps,
// the same draw order, and ticketAudio.mjs for sound. The Proof state machine is never played.
// Nothing here decides anything: the host chooses the target frame from Standby's own state.
import Rive from '@rive-app/canvas-advanced';
import wasmUrl from '@rive-app/canvas-advanced/rive.wasm?url';
import rivUrl from './standby/Standby.riv?url';
import wavUrl from './standby/Standby.wav?url';
import { createTicketAudio } from './standby/ticketAudio.mjs';
import { bindTicketText } from './standby/ticketText.mjs';
import hndUrl from './scenes/HND.png?url';
import icnUrl from './scenes/ICN.png?url';
import cdgUrl from './scenes/CDG.png?url';
import lhrUrl from './scenes/LHR.png?url';
import neutralUrl from './scenes/neutral.png?url';

// Departure panoramas, all 1584 x 528. Only these airports have a landmark scene; any other
// departure gets a neutral scene with no landmark, so the ticket never shows a wrong city.
const SCENES = { HND: hndUrl, ICN: icnUrl, CDG: cdgUrl, LHR: lhrUrl };
const NEUTRAL = 'neutral';

export const ARTBOARD = { width: 1000, height: 914 };
export const LAST_FRAME = 310;

// A host that can't serve .riv files may supply the same bytes as globalThis.__standbyRiv.
async function bytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load ${url} (${r.status})`);
  return r.arrayBuffer();
}

export async function createTicketPlayer(canvas, { reducedMotion = false, onPaint } = {}) {
  const [wasm, riv, wav] = await Promise.all([bytes(wasmUrl), globalThis.__standbyRiv ?? bytes(rivUrl), bytes(wavUrl)]);
  const sound = createTicketAudio(wav);
  const rive = await Rive({ wasmBinary: new Uint8Array(wasm), locateFile: () => wasmUrl });
  // Capture the departure image asset, as the approved loader does. Returning false keeps the
  // image embedded in Standby.riv until a different departure airport needs another scene.
  let backdrop = null;
  const loader = new rive.CustomFileAssetLoader({ loadContents(asset) { if (asset.isImage && asset.name === 'tokyo') backdrop = asset; return false; } });
  const file = await rive.load(new Uint8Array(riv), loader);
  const images = {};
  let scene = 'HND';
  async function sceneImage(key) {
    if (!images[key]) {
      const data = new Uint8Array(await bytes(key === NEUTRAL ? neutralUrl : SCENES[key]));
      images[key] = new Promise((resolve) => rive.decodeImage(data, resolve));
    }
    return images[key];
  }
  const art = file.defaultArtboard();
  const anim = new rive.LinearAnimationInstance(art.animationByName('Departure'), art);
  const ren = rive.makeRenderer(canvas);
  const setText = bindTicketText(art);
  let frame = 0, playing = 0, token = 0, reduce = reducedMotion, disposed = false;

  // Same order as player.html. No sound is started from here.
  function paint(t) {
    if (disposed) return;
    frame = Math.min(LAST_FRAME, Math.max(0, t));
    anim.time = frame / 60; anim.apply(1); art.advance(0);
    ren.clear(); ren.save(); ren.scale(canvas.width / 1000, canvas.width / 1000); art.draw(ren); ren.restore(); rive.resolveAnimationFrame();
    onPaint?.(frame);
  }

  function stop() { cancelAnimationFrame(playing); playing = 0; token++; sound.stop(); }

  // One clock: requestAnimationFrame at 1x = 60 Rive frames a second, offset by the audio lead-in.
  function playTo(target, speed = 1, next) {
    stop();
    const lead = reduce ? 0 : sound.play(frame, target);
    const ticket = token, start = frame, began = performance.now() + lead;
    // Read performance.now() rather than the requestAnimationFrame timestamp: inside a lazily loaded
    // iframe Chromium can hand rAF a time seconds behind performance.now(), which held the paper
    // while the sound (started on performance.now()) was already playing.
    function tick() {
      if (ticket !== token) return;
      const now = performance.now();
      const duration = Math.abs(target - start) / (0.06 * speed);
      const k = duration && !reduce ? Math.min(1, Math.max(0, now - began) / duration) : 1;
      if (k === 1) { if (reduce) sound.stop(); playing = 0; paint(target); if (next) next(); return; }
      playing = requestAnimationFrame(tick); paint(start + (target - start) * k);
    }
    tick();
  }

  return {
    get frame() { return frame; },
    get playing() { return Boolean(playing); },
    get scene() { return scene; },
    paint,
    playTo,
    stop,
    setText(fields) { setText(fields); },
    /** Show the departure scene for an airport code; repaints the current frame. */
    async setScene(code) {
      const key = SCENES[code] ? code : NEUTRAL;
      if (key === scene || !backdrop) return;
      scene = key;
      const img = await sceneImage(key);
      if (disposed || scene !== key) return;
      backdrop.setRenderImage(img);
      if (!playing) paint(frame);
    },
    unlock() { sound.unlock(); },
    setMuted(m) { sound.setMuted(m); },
    setReducedMotion(v) { reduce = v; },
    dispose() {
      if (disposed) return;
      stop(); disposed = true;
      sound.dispose();
      anim.delete(); art.delete(); ren.delete(); file.unref();
      for (const p of Object.values(images)) p.then((img) => img?.unref?.());
    },
  };
}
