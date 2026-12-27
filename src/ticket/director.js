// Playback contract between Standby's state and the Departure timeline in Standby.riv.
//   offer on paper      -> print 0 -> 112 at 1x and hold at 112
//   different offer     -> retract the old paper to 0 at 1.8x, then bind and print the new one
//   none (decline, withdrawal, seat loss, expiry, invalidation) -> retract to 0 at 1.8x
//   confirmed booking   -> bind the confirmed snapshot, then 112 -> 310 at 1x without pauses
// Only a snapshot built from a committed booking can reach frames past 112. Replay, reprint,
// pause and scrubbing only move the picture: no booking, approval or AI call happens here.
import { BLANK_FIELDS } from '../view/itinerary.js';

export const HOLD = 112, SETTLE = 154, END = 310;
export const targetFrame = (snap) => (!snap ? 0 : snap.confirmed ? END : HOLD);
const sigOf = (snap) => (snap ? `${snap.key}|${snap.confirmed ? 1 : 0}|${JSON.stringify(snap.fields)}` : 'none');

export class TicketDirector {
  constructor(player, { reducedMotion = false, onChange, onIssued } = {}) {
    this.player = player;
    this.reduced = reducedMotion;
    this.onChange = onChange;
    this.onIssued = onIssued;
    this.want = null; this.wantSig = 'none';
    this.bound = null; this.boundFields = '';
    this.paused = false;
    this.player.setText(BLANK_FIELDS);
    this.boundFields = JSON.stringify(BLANK_FIELDS);
  }

  /** The most a person can scrub to: never past 112 unless the paper shows a confirmed booking. */
  get maxFrame() {
    if (!this.bound) return 0;
    if (this.bound.key !== this.want?.key) return this.player.frame; // retracting: down only
    return targetFrame(this.bound);
  }

  status() {
    const p = this.player, target = targetFrame(this.want);
    return {
      frame: p.frame, playing: p.playing, paused: this.paused, target,
      confirmed: Boolean(this.bound?.confirmed && this.bound.key === this.want?.key),
      atTarget: p.frame === target && this.bound?.key === this.want?.key,
      hasPaper: Boolean(this.bound) || p.frame > 0,
    };
  }

  emit() { this.onChange?.(this.status()); }

  bind(snap) {
    // The departure artwork belongs to the paper: it changes only when new paper is bound,
    // never while the previous pass is still on screen.
    if (snap?.origin) this.player.setScene?.(snap.origin);
    const fields = snap?.fields ?? BLANK_FIELDS;
    const json = JSON.stringify(fields);
    if (json !== this.boundFields) { this.player.setText(fields); this.boundFields = json; }
    this.bound = snap;
  }

  /**
   * Show a snapshot. `animate` is true for changes the person just caused at the latest step;
   * history navigation and branch switches pass false and jump silently.
   */
  show(snap, { animate = true } = {}) {
    const sig = sigOf(snap);
    if (sig === this.wantSig && animate) {
      // Incidental rerender: same snapshot. Keep playing, paused or holding as it is.
      if (this.player.playing || this.paused || this.player.frame === targetFrame(snap)) return;
    }
    const wasIssue = !this.want?.confirmed && snap?.confirmed && snap.key === this.want?.key;
    this.want = snap; this.wantSig = sig; this.paused = false;
    if (!animate || this.reduced) {
      this.player.stop();
      this.bind(snap);
      this.player.paint(targetFrame(snap));
      this.emit();
      if (animate && wasIssue) this.onIssued?.({ instant: true });
      return;
    }
    this.run();
  }

  run() {
    const p = this.player, snap = this.want, target = targetFrame(snap);
    // Retract a different offer before binding the next one. The old text stays on the paper.
    if (p.frame > 0 && this.bound && this.bound.key !== snap?.key) {
      p.playTo(0, 1.8, () => this.run());
      this.emit();
      return;
    }
    if (p.frame === 0 || this.bound?.key === snap?.key) { this.bind(snap); p.paint(p.frame); }
    if (p.frame === target) { this.emit(); return; }
    const done = () => this.emit();
    const issued = () => { this.emit(); this.onIssued?.({ instant: false }); };
    if (target < p.frame) p.playTo(target, 1.8, done);
    else if (target === END && p.frame < HOLD) p.playTo(HOLD, 1, () => p.playTo(END, 1, issued));
    else p.playTo(target, 1, target === END ? issued : done);
    this.emit();
  }

  pause() { if (!this.player.playing) return; this.player.stop(); this.paused = true; this.emit(); }
  resume() { this.paused = false; this.run(); }

  /** Replay the takeoff from 154 (stamp included). Picture only. */
  replay() {
    if (!this.status().confirmed) return;
    this.paused = false;
    this.player.stop(); this.player.paint(SETTLE);
    this.player.playTo(END, 1, () => { this.emit(); this.onIssued?.({ instant: false, replay: true }); });
    this.emit();
  }

  /** Print the confirmed pass again from blank paper. Picture only. */
  reprint() {
    if (!this.status().confirmed) return;
    this.paused = false;
    const p = this.player;
    p.stop(); p.paint(0);
    p.playTo(HOLD, 1, () => p.playTo(END, 1, () => { this.emit(); this.onIssued?.({ instant: false, replay: true }); }));
    this.emit();
  }

  /** Silent scrub, clamped so a pending offer can never show issued frames. */
  scrub(n) {
    this.player.stop();
    this.paused = true;
    this.player.paint(Math.max(0, Math.min(this.maxFrame, n)));
    this.emit();
  }

  setReducedMotion(v) {
    this.reduced = v;
    this.player.setReducedMotion(v);
    if (v && this.player.playing) { this.player.stop(); this.bind(this.want); this.player.paint(targetFrame(this.want)); this.paused = false; this.emit(); }
  }
}
