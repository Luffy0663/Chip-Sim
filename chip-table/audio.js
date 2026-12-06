const MUTE_KEY = 'chip_table_muted';

class ProceduralSoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = this._loadMuted();
    this._noiseBuffer = null;
    this._setupUnlock();
  }

  _loadMuted() {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      return false;
    }
  }

  _setupUnlock() {
    if (typeof window === 'undefined') return;
    const unlock = () => {
      this._ensureContext();
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', unlock, { once: true, passive: true });
    window.addEventListener('touchstart', unlock, { once: true, passive: true });
  }

  _ensureContext() {
    if (this.ctx || typeof window === 'undefined') return this.ctx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      this.ctx = new AudioCtx();
    }
    return this.ctx;
  }

  isMuted() {
    return this.muted;
  }

  setMuted(nextMuted) {
    this.muted = Boolean(nextMuted);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0');
      }
    } catch {
      // Ignore storage quota errors
    }
    return this.muted;
  }

  toggleMute() {
    return this.setMuted(!this.muted);
  }

  haptic(pattern = 12) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // Ignore unsupported environments
    }
  }

  _getNoiseBuffer(ctx) {
    if (this._noiseBuffer) return this._noiseBuffer;
    const length = Math.floor(ctx.sampleRate * 0.25);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this._noiseBuffer = buffer;
    return buffer;
  }

  playChipTap(atTime = null) {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const t = atTime ?? ctx.currentTime;

    // Ceramic/clay click impulse
    const noise = ctx.createBufferSource();
    noise.buffer = this._getNoiseBuffer(ctx);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3400 + Math.random() * 600, t);
    bp.Q.setValueAtTime(6, t);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.28, t);
    nGain.gain.exponentialRampToValueAtTime(0.001, t + 0.032);

    noise.connect(bp).connect(nGain).connect(ctx.destination);
    noise.start(t);
    noise.stop(t + 0.035);

    // Short metallic ring
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(2200 + Math.random() * 350, t);
    const oGain = ctx.createGain();
    oGain.gain.setValueAtTime(0.11, t);
    oGain.gain.exponentialRampToValueAtTime(0.001, t + 0.055);

    osc.connect(oGain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.06);
  }

  playChipToss(count = 4) {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const n = Math.max(2, Math.min(8, count));
    const base = ctx.currentTime;
    for (let i = 0; i < n; i++) {
      this.playChipTap(base + i * 0.032 + Math.random() * 0.012);
    }
  }

  playCheck() {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const base = ctx.currentTime;
    [0, 0.09].forEach((offset) => {
      const t = base + offset;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, t);
      osc.frequency.exponentialRampToValueAtTime(70, t + 0.07);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.28, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.08);

      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.085);
    });
  }

  playFold() {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const t = ctx.currentTime;

    const noise = ctx.createBufferSource();
    noise.buffer = this._getNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1400, t);
    filter.frequency.exponentialRampToValueAtTime(420, t + 0.18);
    filter.Q.setValueAtTime(1.8, t);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.01, t);
    gain.gain.linearRampToValueAtTime(0.22, t + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.2);

    noise.connect(filter).connect(gain).connect(ctx.destination);
    noise.start(t);
    noise.stop(t + 0.21);
  }

  playWin() {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const base = ctx.currentTime;
    const freqs = [523.25, 659.25, 783.99, 1046.5];
    freqs.forEach((f, idx) => {
      const t = base + idx * 0.075;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, t);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.16, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.36);

      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.38);
    });
  }

  playUndo() {
    if (this.muted) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(420, t);
    osc.frequency.exponentialRampToValueAtTime(240, t + 0.09);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.12, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.1);

    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.11);
  }
}

export const SoundEngine = new ProceduralSoundEngine();
