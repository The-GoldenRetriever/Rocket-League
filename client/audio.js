// Procedural audio: every sound is synthesized with WebAudio (no asset files).

export class Audio {
  constructor(settings) {
    this.settings = settings;
    this.ctx = null;
    this.listener = { x: 0, y: 0, z: 0 };
  }

  // Must be called from a user gesture.
  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    const c = this.ctx;
    this.master = c.createGain();
    this.master.connect(c.destination);
    this.sfx = c.createGain(); this.sfx.connect(this.master);
    this.engineBus = c.createGain(); this.engineBus.connect(this.master);
    this.crowdBus = c.createGain(); this.crowdBus.connect(this.master);
    this.applyVolume();

    // Shared noise buffer.
    const len = c.sampleRate * 2;
    this.noise = c.createBuffer(1, len, c.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // Engine: two detuned saws through a lowpass.
    this.engOsc1 = c.createOscillator(); this.engOsc1.type = 'sawtooth';
    this.engOsc2 = c.createOscillator(); this.engOsc2.type = 'square';
    this.engFilter = c.createBiquadFilter(); this.engFilter.type = 'lowpass'; this.engFilter.Q.value = 4;
    this.engGain = c.createGain(); this.engGain.gain.value = 0;
    this.engOsc1.connect(this.engFilter); this.engOsc2.connect(this.engFilter);
    this.engFilter.connect(this.engGain); this.engGain.connect(this.engineBus);
    this.engOsc1.start(); this.engOsc2.start();

    // Boost: looping band-passed noise.
    this.boostSrc = this.loopNoise();
    this.boostFilter = c.createBiquadFilter(); this.boostFilter.type = 'bandpass'; this.boostFilter.frequency.value = 900; this.boostFilter.Q.value = 0.7;
    this.boostGain = c.createGain(); this.boostGain.gain.value = 0;
    this.boostSrc.connect(this.boostFilter); this.boostFilter.connect(this.boostGain); this.boostGain.connect(this.engineBus);

    // Supersonic wind.
    this.windSrc = this.loopNoise();
    this.windFilter = c.createBiquadFilter(); this.windFilter.type = 'highpass'; this.windFilter.frequency.value = 2500;
    this.windGain = c.createGain(); this.windGain.gain.value = 0;
    this.windSrc.connect(this.windFilter); this.windFilter.connect(this.windGain); this.windGain.connect(this.engineBus);

    // Crowd ambience.
    this.crowdSrc = this.loopNoise();
    this.crowdFilter = c.createBiquadFilter(); this.crowdFilter.type = 'bandpass'; this.crowdFilter.frequency.value = 700; this.crowdFilter.Q.value = 0.4;
    this.crowdGain = c.createGain(); this.crowdGain.gain.value = 0.05;
    this.crowdSrc.connect(this.crowdFilter); this.crowdFilter.connect(this.crowdGain); this.crowdGain.connect(this.crowdBus);
  }

  applyVolume() {
    if (!this.ctx) return;
    const s = this.settings;
    this.master.gain.value = s.volume;
    this.sfx.gain.value = s.sfxVolume;
    this.engineBus.gain.value = s.engineVolume * 0.6;
    this.crowdBus.gain.value = s.sfxVolume;
  }

  loopNoise() {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise; src.loop = true;
    src.loopStart = Math.random(); src.start(0, Math.random());
    return src;
  }

  // Distance attenuation relative to the camera.
  att(x, y, z) {
    if (x === undefined) return 1;
    const l = this.listener;
    const d = Math.hypot(x - l.x, y - l.y, z - l.z);
    return Math.min(1, 1200 / (d + 300));
  }

  // Continuous engine state for the local car.
  updateEngine(car, active) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (!car || !active || car.demolished) {
      this.engGain.gain.setTargetAtTime(0, t, 0.05);
      this.boostGain.gain.setTargetAtTime(0, t, 0.05);
      this.windGain.gain.setTargetAtTime(0, t, 0.1);
      return;
    }
    const speed = car.vel.len();
    const f = 45 + speed * 0.055 + (car.onGround ? 0 : 15);
    this.engOsc1.frequency.setTargetAtTime(f, t, 0.05);
    this.engOsc2.frequency.setTargetAtTime(f * 0.501, t, 0.05);
    this.engFilter.frequency.setTargetAtTime(300 + speed * 0.9, t, 0.05);
    this.engGain.gain.setTargetAtTime(0.09 + Math.min(speed / 2300, 1) * 0.06, t, 0.08);
    this.boostGain.gain.setTargetAtTime(car.boosting ? 0.35 : 0, t, 0.03);
    this.boostFilter.frequency.setTargetAtTime(700 + speed * 0.4, t, 0.05);
    this.windGain.gain.setTargetAtTime(car.supersonic ? 0.12 : 0, t, 0.15);
  }

  env(gainNode, t, peak, attack, decay) {
    gainNode.gain.setValueAtTime(0.0001, t);
    gainNode.gain.exponentialRampToValueAtTime(peak, t + attack);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  tone(type, f0, f1, dur, vol, delay = 0) {
    if (!this.ctx) return;
    const c = this.ctx, t = c.currentTime + delay;
    const o = c.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(f1, 1), t + dur);
    const g = c.createGain();
    this.env(g, t, vol, 0.005, dur);
    o.connect(g); g.connect(this.sfx);
    o.start(t); o.stop(t + dur + 0.05);
  }

  noiseBurst(filterType, freq, dur, vol, q = 1, delay = 0, freqEnd) {
    if (!this.ctx) return;
    const c = this.ctx, t = c.currentTime + delay;
    const src = c.createBufferSource(); src.buffer = this.noise;
    const f = c.createBiquadFilter(); f.type = filterType; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
    if (freqEnd) f.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
    const g = c.createGain();
    this.env(g, t, vol, 0.004, dur);
    src.connect(f); f.connect(g); g.connect(this.sfx);
    src.start(t, Math.random()); src.stop(t + dur + 0.05);
  }

  hit(strength, pos) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    const k = Math.min(strength / 2500, 1);
    this.tone('sine', 140 + k * 60, 45, 0.18 + k * 0.1, (0.25 + k * 0.5) * a);
    this.noiseBurst('lowpass', 1800 + k * 3000, 0.06 + k * 0.05, (0.15 + k * 0.4) * a);
    if (k > 0.6) this.tone('triangle', 320, 90, 0.25, 0.2 * a);
  }

  bounce(strength, pos) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    const k = Math.min(strength / 2000, 1);
    this.tone('sine', 95, 40, 0.15, 0.18 * k * a + 0.02);
    this.noiseBurst('lowpass', 600, 0.05, 0.08 * k * a);
  }

  jump(pos) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    this.noiseBurst('bandpass', 500, 0.18, 0.12 * a, 1.5, 0, 1800);
  }

  dodge(pos) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    this.noiseBurst('bandpass', 1200, 0.22, 0.12 * a, 2, 0, 400);
  }

  land(speed, pos) {
    if (speed < 250) return;
    const a = this.att(pos?.x, pos?.y, pos?.z);
    this.noiseBurst('lowpass', 400, 0.08, Math.min(speed / 1500, 1) * 0.15 * a);
  }

  pad(big, mine) {
    const v = mine ? 0.12 : 0.03;
    if (big) { this.tone('sine', 660, 990, 0.18, v); this.tone('sine', 990, 1320, 0.2, v * 0.7, 0.06); }
    else this.tone('sine', 880, 1100, 0.08, v * 0.7);
  }

  bump(strength, pos) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    this.tone('square', 90, 50, 0.12, 0.12 * a);
    this.noiseBurst('lowpass', 1200, 0.1, 0.25 * a * Math.min(strength / 1500, 1));
  }

  demo(pos) {
    this.explosion(pos, false);
    const a = Math.max(this.att(pos?.x, pos?.y, pos?.z), 0.35);
    this.noiseBurst('bandpass', 2400, 0.35, 0.5 * a, 1.2, 0, 300);     // metal crunch
    this.tone('square', 140, 40, 0.4, 0.18 * a);
  }

  explosion(pos, big = false) {
    const a = this.att(pos?.x, pos?.y, pos?.z);
    this.noiseBurst('lowpass', big ? 2200 : 1600, big ? 1.6 : 0.9, (big ? 0.8 : 0.55) * Math.max(a, 0.4), 0.7, 0, 80);
    this.tone('sine', 90, 30, big ? 1.2 : 0.6, 0.5 * Math.max(a, 0.4));
  }

  goal(ownTeamScored) {
    this.explosion(null, true);
    // Stadium horn: stacked saws.
    for (const [f, d] of [[233, 0.1], [311, 0.1], [349, 0.1]]) this.tone('sawtooth', f, f, 1.3, 0.07, d);
    // Crowd swell.
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.crowdGain.gain.cancelScheduledValues(t);
    this.crowdGain.gain.setValueAtTime(0.05, t);
    this.crowdGain.gain.linearRampToValueAtTime(ownTeamScored ? 0.5 : 0.3, t + 0.4);
    this.crowdGain.gain.linearRampToValueAtTime(0.05, t + 4);
  }

  crowdReact(level) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.crowdGain.gain.cancelScheduledValues(t);
    this.crowdGain.gain.setValueAtTime(this.crowdGain.gain.value, t);
    this.crowdGain.gain.linearRampToValueAtTime(0.05 + level * 0.25, t + 0.2);
    this.crowdGain.gain.linearRampToValueAtTime(0.05, t + 1.6);
  }

  countdown(n) {
    if (n > 0) this.tone('square', 520, 520, 0.15, 0.08);
    else { this.tone('square', 1040, 1040, 0.35, 0.1); this.tone('square', 780, 780, 0.35, 0.06); }
  }

  ui() { this.tone('sine', 700, 900, 0.05, 0.05); }
  chat() { this.tone('sine', 1200, 1500, 0.06, 0.05); this.tone('sine', 1500, 1800, 0.06, 0.04, 0.06); }
}
