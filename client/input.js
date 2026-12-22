// Keyboard, mouse and gamepad input → a car control input each tick.

export const ACTIONS = {
  forward: 'Throttle / nose down',
  reverse: 'Reverse / nose up',
  left: 'Steer left / yaw left',
  right: 'Steer right / yaw right',
  jump: 'Jump / flip',
  boost: 'Boost',
  slide: 'Powerslide / free air roll',
  rollLeft: 'Air roll left',
  rollRight: 'Air roll right',
  ballCam: 'Toggle ball cam',
  scoreboard: 'Scoreboard (hold)',
  chat: 'Chat',
  reset: 'Reset ball (free play)',
};

// Layouts at once: WASD + mouse, arrow keys + Z X C V, and J K L.
export const DEFAULT_BINDS = {
  forward: ['KeyW', 'ArrowUp'],
  reverse: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  jump: ['Mouse2', 'KeyZ', 'KeyJ'],
  boost: ['Mouse0', 'KeyX', 'KeyK'],
  slide: ['ShiftLeft', 'KeyC', 'KeyL'],
  rollLeft: ['KeyQ'],
  rollRight: ['KeyE'],
  ballCam: ['Space', 'KeyV'],
  scoreboard: ['Tab'],
  chat: ['KeyT', 'Enter'],
  reset: ['KeyR'],
};

export function keyLabel(code) {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return ({
    Mouse0: 'Left Mouse', Mouse1: 'Middle Mouse', Mouse2: 'Right Mouse', Space: 'Space', ShiftLeft: 'L-Shift',
    ShiftRight: 'R-Shift', ControlLeft: 'L-Ctrl', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Tab: 'Tab', Enter: 'Enter',
  })[code] || code;
}

export class InputManager {
  constructor(settings) {
    this.settings = settings;
    this.down = new Set();
    this.pressed = new Set();   // edge-triggered actions consumed by the UI
    this.enabled = true;
    this.capture = null;        // rebinding callback
    this.padPrev = [];
    this.padActive = false;
    this.lastPadButtons = {};

    window.addEventListener('keydown', (e) => {
      if (this.capture) { e.preventDefault(); this.capture(e.code); this.capture = null; return; }
      if (isTyping(e)) return;
      if (['Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
      if (!this.down.has(e.code)) this.onEdge(e.code);
      this.down.add(e.code);
      this.padActive = false;
    });
    window.addEventListener('keyup', (e) => { this.down.delete(e.code); });
    window.addEventListener('blur', () => this.down.clear());
    window.addEventListener('mousedown', (e) => {
      const code = 'Mouse' + e.button;
      if (this.capture) { e.preventDefault(); this.capture(code); this.capture = null; return; }
      if (e.target.closest && e.target.closest('.ui, button, input, select, a')) return;
      if (!this.down.has(code)) this.onEdge(code);
      this.down.add(code);
    });
    window.addEventListener('mouseup', (e) => this.down.delete('Mouse' + e.button));
    window.addEventListener('contextmenu', (e) => { if (!e.target.closest('.ui')) e.preventDefault(); });
  }

  binds() { return this.settings.binds; }

  isAction(code, action) { return (this.binds()[action] || []).includes(code); }

  onEdge(code) {
    for (const action of Object.keys(this.binds())) if (this.isAction(code, action)) this.pressed.add(action);
    if (code === 'Escape') this.pressed.add('pause');
    if (/^Digit[1-8]$/.test(code)) this.pressed.add('quick' + code.slice(5));
  }

  // Consume an edge-triggered action (for UI).
  take(action) {
    const had = this.pressed.has(action);
    this.pressed.delete(action);
    return had;
  }

  held(action) {
    return (this.binds()[action] || []).some((c) => this.down.has(c));
  }

  pollGamepad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of pads) {
      if (gp && gp.connected && gp.mapping === 'standard') return gp;
    }
    for (const gp of pads) if (gp && gp.connected) return gp;
    return null;
  }

  sample() {
    const inp = { throttle: 0, steer: 0, pitch: 0, roll: 0, jump: false, boost: false, handbrake: false };
    if (!this.enabled) return inp;
    const kb = (a) => (this.held(a) ? 1 : 0);
    inp.throttle = kb('forward') - kb('reverse');
    inp.steer = kb('right') - kb('left');
    inp.pitch = kb('reverse') - kb('forward');
    inp.roll = kb('rollRight') - kb('rollLeft');
    inp.jump = !!kb('jump');
    inp.boost = !!kb('boost');
    inp.handbrake = !!kb('slide');

    const gp = this.pollGamepad();
    if (gp) {
      const dz = this.settings.deadzone;
      const axis = (v) => (Math.abs(v) < dz ? 0 : Math.sign(v) * (Math.abs(v) - dz) / (1 - dz));
      const btn = (i) => (gp.buttons[i] ? gp.buttons[i].value || (gp.buttons[i].pressed ? 1 : 0) : 0);
      const lx = axis(gp.axes[0] || 0), ly = axis(gp.axes[1] || 0);
      const rt = btn(7), lt = btn(6);
      const any = Math.abs(lx) + Math.abs(ly) + rt + lt + gp.buttons.reduce((s, b) => s + (b.pressed ? 1 : 0), 0) > 0;
      if (any) this.padActive = true;
      if (this.padActive) {
        if (Math.abs(lx) > Math.abs(inp.steer)) inp.steer = lx;
        if (ly !== 0) inp.pitch = this.settings.invertPitch ? -ly : ly;
        if (rt || lt) inp.throttle = rt - lt;
        inp.jump = inp.jump || btn(0) > 0.5;
        inp.boost = inp.boost || btn(1) > 0.5;
        inp.handbrake = inp.handbrake || btn(2) > 0.5;
        const r = btn(5) - btn(4);
        if (r) inp.roll = r;
      }
      // Edge-triggered pad buttons.
      const edges = { 3: 'ballCam', 9: 'pause', 8: 'scoreboardToggle', 12: 'quick1', 13: 'quick2', 14: 'quick3', 15: 'quick4' };
      for (const [i, action] of Object.entries(edges)) {
        const p = !!(gp.buttons[i] && gp.buttons[i].pressed);
        if (p && !this.lastPadButtons[i]) this.pressed.add(action);
        this.lastPadButtons[i] = p;
      }
      this.padScoreboard = !!(gp.buttons[8] && gp.buttons[8].pressed);
    }
    if (this.settings.invertPitch && !this.padActive) inp.pitch = -inp.pitch;
    return inp;
  }
}

function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
}
