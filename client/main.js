// App controller: menus, sessions (offline / online), main loop, HUD.
import { Game, TEAM_NAMES } from '../shared/game.js';
import { Bot, DIFFICULTIES } from '../shared/ai.js';
import { DT, EMPTY_INPUT, PHYS } from '../shared/physics.js';
import { Renderer, TEAM_HEX } from './render.js';
import { InputManager, ACTIONS, DEFAULT_BINDS, keyLabel } from './input.js';
import { Audio } from './audio.js';
import { NetClient, NetSession } from './net.js';
import { lobby as p2pLobby, P2PHost, P2PGuest } from './p2p.js';

const $ = (id) => document.getElementById(id);
const QUICK_CHAT = ['I got it!', 'Need boost!', 'Take the shot!', 'Defending.', 'Nice one!', 'Great pass!', 'Thanks!', 'Close one!'];
const BOT_NAMES = ['Blaze', 'Nova', 'Comet', 'Turbo', 'Pulse', 'Vector', 'Flux', 'Echo', 'Spark', 'Drift', 'Orbit', 'Zephyr', 'Jolt', 'Rally'];

// ───────────────────────────── Settings ─────────────────────────────

const SETTINGS_VERSION = 4;   // bump to reset binds/camera when their defaults change
const DEFAULTS = {
  name: '', camera: { fov: 110, distance: 270, height: 100, angle: -3, stiffness: 0.5 }, ballCamDefault: true, flipCam: false,
  volume: 0.7, sfxVolume: 0.9, engineVolume: 0.6, quality: 'high', deadzone: 0.12, invertPitch: false,
  nameplates: true, ballArrow: true, binds: DEFAULT_BINDS, serverUrl: '',
};
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('thrustball.settings') || '{}'); } catch { /* storage unavailable */ }
  const ver = saved.version || 0;
  if (ver < 2) delete saved.camera;
  if (ver < 4) delete saved.binds;
  if (ver < 4) saved.flipCam = false;   // camera no longer follows flips by default
  saved.version = SETTINGS_VERSION;
  return { ...DEFAULTS, ...saved, camera: { ...DEFAULTS.camera, ...(saved.camera || {}) }, binds: { ...DEFAULT_BINDS, ...(saved.binds || {}) } };
}
const settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem('thrustball.settings', JSON.stringify(settings)); } catch { /* ignore */ }
}

// ───────────────────────────── Core objects ─────────────────────────────

const renderer = new Renderer($('view'), settings);
const input = new InputManager(settings);
const audio = new Audio(settings);
let net = null;
let session = null;          // active match (LocalSession | NetSession)
let attract = null;          // background bot match behind menus
let paused = false;
let chatting = false;
let ballCam = settings.ballCamDefault;
let lastCpuOpts = null;
let lobby = null;
let screenStack = [];
let endShown = false;
let lastCountdown = -1;

// ───────────────────────────── Offline session ─────────────────────────────

class LocalSession {
  constructor(opts) {
    this.online = false;
    this.opts = opts;
    this.game = new Game({
      teamSize: opts.teamSize, matchLength: opts.matchLength, freePlay: !!opts.freePlay,
      unlimitedBoost: !!opts.freePlay, fastFlips: opts.fastFlips !== false, seed: Math.floor(Math.random() * 1e9),
    });
    this.events = [];
    this.bots = [];
    this.meId = opts.spectate ? null : 'me';
    const names = BOT_NAMES.slice().sort(() => Math.random() - 0.5);
    if (this.meId) this.game.addPlayer({ id: 'me', name: settings.name || 'You', team: opts.team });
    if (!opts.freePlay) {
      for (const team of [0, 1]) {
        while (this.game.teamPlayers(team).length < opts.teamSize) {
          const id = `cpu${this.bots.length}`;
          this.game.addPlayer({ id, name: names.pop() || id, team, bot: true, difficulty: opts.difficulty });
          this.bots.push(new Bot(id, opts.difficulty));
        }
      }
      this.game.resetKickoff();
    } else {
      this.game.state = 'playing';
      this.game.kickoffPending = false;
      this.game.ball.pos.set(0, 600, 93);
      this.game.getPlayer('me').car.place(0, -1500, Math.PI / 2);
    }
    this.game.events.length = 0;
  }

  get me() { return this.meId ? this.game.getPlayer(this.meId) : null; }

  tick(inp, rend) {
    rend.capturePrev(this.game);
    const inputs = new Map();
    if (this.meId) inputs.set(this.meId, inp);
    for (const b of this.bots) inputs.set(b.id, b.think(this.game, DT));
    this.game.step(inputs);
    for (const e of this.game.events) this.events.push(e);
    this.game.events.length = 0;
  }

  flush() {}

  resetBall() {
    const g = this.game, me = this.me;
    if (!g.freePlay || !me) return;
    const c = me.car;
    const ang = Math.atan2(c.fwd.y, c.fwd.x) + (Math.random() - 0.5) * 1.2;
    const d = 1400 + Math.random() * 900;
    g.ball.pos.set(Math.max(-3500, Math.min(3500, c.pos.x + Math.cos(ang) * d)), Math.max(-4500, Math.min(4500, c.pos.y + Math.sin(ang) * d)), 200 + Math.random() * 500);
    g.ball.vel.set((Math.random() - 0.5) * 600, (Math.random() - 0.5) * 600, 400 + Math.random() * 600);
    g.ball.ang.set(0, 0, 0);
    g.state = 'playing';
  }
}

// ───────────────────────────── UI: screens ─────────────────────────────

function showScreen(id, push = true) {
  for (const s of document.querySelectorAll('.screen')) s.classList.add('hidden');
  if (id) {
    $(id).classList.remove('hidden');
    if (push && screenStack[screenStack.length - 1] !== id) screenStack.push(id);
  }
  input.enabled = !id || id === null;
}
function back() {
  screenStack.pop();
  const prev = screenStack[screenStack.length - 1];
  if (prev) showScreen(prev, false);
  else if (session) { showScreen(null); paused = false; }
  else showScreen('s-main');
}
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 3500);
}

document.addEventListener('click', (e) => {
  audio.init();
  const go = e.target.closest('[data-go]');
  if (go) { audio.ui(); showScreen(go.dataset.go); if (go.dataset.go === 's-online') enterOnline(); }
  if (e.target.closest('[data-back]')) { audio.ui(); back(); }
});

function segValue(id) { return $(id).querySelector('button.on').dataset.v; }
for (const seg of document.querySelectorAll('.seg')) {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    for (const x of seg.querySelectorAll('button')) x.classList.toggle('on', x === b);
  });
}

$('name').value = settings.name;
$('name').addEventListener('input', () => {
  settings.name = $('name').value.trim().slice(0, 16);
  saveSettings();
  if (net && net.connected) net.send({ t: 'hello', name: settings.name });
});

// ─── Starting matches ───

function startSession(s) {
  if (attract) attract = null;
  session = s;
  paused = false;
  endShown = false;
  acc = 0;
  lastCountdown = -1;
  ballCam = settings.ballCamDefault;
  renderer.camState.offset = null; renderer.camState.camDir = null; renderer.camState.heading = null; renderer.camState.flipRot = null; renderer.camState.flipQ0 = null; renderer.camState.flipTrack = 0;
  $('feed').innerHTML = '';
  $('chatlog').innerHTML = '';
  $('bigmsg').textContent = '';
  $('submsg').textContent = '';
  screenStack = [];
  showScreen(null);
  $('hud').classList.remove('hidden');
  $('help').classList.toggle('hidden', !(s.game.freePlay));
  $('help').textContent = 'FREE PLAY — R: launch the ball · unlimited boost · Esc: menu';
}

$('btn-cpu-start').addEventListener('click', () => {
  audio.init();
  lastCpuOpts = {
    teamSize: Number(segValue('cpu-mode')), difficulty: segValue('cpu-diff'),
    matchLength: Number(segValue('cpu-len')), team: Number(segValue('cpu-team')),
    fastFlips: segValue('cpu-flips') === 'fast',
  };
  startSession(new LocalSession(lastCpuOpts));
});

$('btn-freeplay').addEventListener('click', () => {
  audio.init();
  lastCpuOpts = { teamSize: 1, matchLength: 0, team: 0, freePlay: true, fastFlips: segValue('cpu-flips') === 'fast' };
  startSession(new LocalSession(lastCpuOpts));
});

function leaveMatch() {
  const wasOnline = session && session.online;
  if (wasOnline && net) net.send({ t: 'leave' });
  if (wasOnline && net && net.p2p) closeNet();
  session = null;
  lobby = null;
  $('hud').classList.add('hidden');
  startAttract();
  if (wasOnline) { screenStack = ['s-main', 's-online']; showScreen('s-online', false); enterOnline(); }
  else { screenStack = ['s-main']; showScreen('s-main', false); }
}

$('btn-resume').addEventListener('click', () => { paused = false; screenStack = []; showScreen(null); });
$('btn-quit').addEventListener('click', leaveMatch);
$('btn-restart').addEventListener('click', () => {
  if (session && !session.online) startSession(new LocalSession(lastCpuOpts));
});
$('p-t0').addEventListener('click', () => { net.send({ t: 'team', team: 0 }); $('btn-resume').click(); });
$('p-t1').addEventListener('click', () => { net.send({ t: 'team', team: 1 }); $('btn-resume').click(); });
$('p-spec').addEventListener('click', () => { net.send({ t: 'team', team: -1 }); $('btn-resume').click(); });

$('btn-again').addEventListener('click', () => {
  if (!session) return;
  if (session.online) net.send({ t: 'start' });
  else startSession(new LocalSession(lastCpuOpts));
});
$('btn-end-menu').addEventListener('click', leaveMatch);

function openPause() {
  if (!session) return;
  paused = !session.online;
  $('pause-online').classList.toggle('hidden', !session.online);
  $('btn-restart').classList.toggle('hidden', session.online);
  screenStack = ['s-pause'];
  showScreen('s-pause', false);
}

// ─── Settings UI ───

function slider(container, label, get, set, min, max, step, fmt = (v) => v) {
  const l = document.createElement('label');
  l.className = 'field';
  l.innerHTML = `${label} <input type="range" min="${min}" max="${max}" step="${step}"><span class="v"></span>`;
  const r = l.querySelector('input'), v = l.querySelector('.v');
  r.value = get(); v.textContent = fmt(get());
  r.addEventListener('input', () => { set(Number(r.value)); v.textContent = fmt(Number(r.value)); saveSettings(); });
  container.appendChild(l);
}
const cam = settings.camera;
slider($('cam-fields'), 'Field of view', () => cam.fov, (v) => (cam.fov = v), 60, 110, 1, (v) => v + '°');
slider($('cam-fields'), 'Distance', () => cam.distance, (v) => (cam.distance = v), 180, 420, 5);
slider($('cam-fields'), 'Height', () => cam.height, (v) => (cam.height = v), 50, 200, 5);
slider($('cam-fields'), 'Angle', () => cam.angle, (v) => (cam.angle = v), -15, 5, 1, (v) => v + '°');
slider($('cam-fields'), 'Stiffness', () => cam.stiffness, (v) => (cam.stiffness = v), 0, 1, 0.05, (v) => v.toFixed(2));
const vol = (k) => [() => settings[k], (v) => { settings[k] = v; audio.applyVolume(); }];
slider($('audio-fields'), 'Master volume', ...vol('volume'), 0, 1, 0.05, (v) => Math.round(v * 100) + '%');
slider($('audio-fields'), 'Effects', ...vol('sfxVolume'), 0, 1, 0.05, (v) => Math.round(v * 100) + '%');
slider($('audio-fields'), 'Engine & boost', ...vol('engineVolume'), 0, 1, 0.05, (v) => Math.round(v * 100) + '%');

const bindCheck = (id, key) => {
  $(id).checked = !!settings[key];
  $(id).addEventListener('change', () => { settings[key] = $(id).checked; saveSettings(); });
};
bindCheck('set-ballcam', 'ballCamDefault');
bindCheck('set-flipcam', 'flipCam');
bindCheck('set-plates', 'nameplates');
bindCheck('set-arrow', 'ballArrow');
bindCheck('set-invert', 'invertPitch');
$('set-quality').value = settings.quality;
$('set-quality').addEventListener('change', () => { settings.quality = $('set-quality').value; saveSettings(); renderer.applyQuality(); });
$('set-deadzone').value = settings.deadzone;
$('v-deadzone').textContent = settings.deadzone.toFixed(2);
$('set-deadzone').addEventListener('input', () => {
  settings.deadzone = Number($('set-deadzone').value);
  $('v-deadzone').textContent = settings.deadzone.toFixed(2);
  saveSettings();
});

// ─── Controls UI ───

function renderKeys() {
  const box = $('keys');
  box.innerHTML = '';
  for (const [action, label] of Object.entries(ACTIONS)) {
    const name = document.createElement('div');
    name.textContent = label;
    const binds = document.createElement('div');
    binds.className = 'bind';
    for (let slot = 0; slot < 3; slot++) {
      const b = document.createElement('button');
      b.className = 'key';
      b.textContent = keyLabel(settings.binds[action][slot]);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        b.classList.add('listening');
        b.textContent = '…';
        input.capture = (code) => {
          const list = settings.binds[action].slice();
          if (code !== 'Escape') {
            // Remove this key from any other action so it isn't double-bound.
            for (const a of Object.keys(settings.binds)) settings.binds[a] = settings.binds[a].filter((c) => c !== code);
            list[slot] = code;
            settings.binds[action] = list.filter((c, i, arr) => c && arr.indexOf(c) === i);
          }
          saveSettings();
          renderKeys();
        };
      });
      binds.appendChild(b);
    }
    box.append(name, binds);
  }
}
renderKeys();
$('btn-reset-keys').addEventListener('click', () => { settings.binds = JSON.parse(JSON.stringify(DEFAULT_BINDS)); saveSettings(); renderKeys(); });

// ───────────────────────────── Online ─────────────────────────────
// Peer-to-peer by default: no server needed. Entering a server address uses that server instead.

$('server-url').value = settings.serverUrl || '';
$('server-url').addEventListener('change', () => {
  settings.serverUrl = $('server-url').value.trim();
  saveSettings();
  closeNet();
  enterOnline();
});
const useServer = () => !!$('server-url').value.trim();
let stopRoomList = null;
let serverRooms = [];
let autoStartRoom = false;
const P2P_STATUS = 'Peer-to-peer · no server needed';

function closeNet() {
  if (!net) return;
  const n = net;
  net = null;
  n.on('close', null);
  n.close();
}

// Wire a room connection (server, P2P host or P2P guest) into the UI.
function attachNet(client) {
  net = client;
  client.on('rooms', (m) => { serverRooms = m.rooms; if (useServer()) renderRooms(m.rooms); });
  client.on('joined', () => {
    showScreen('s-lobby');
    $('lobby-chat').innerHTML = '';
    if (autoStartRoom) { autoStartRoom = false; client.send({ t: 'start' }); }
  });
  client.on('lobby', (m) => { lobby = m.room; renderLobby(); });
  client.on('error', (m) => { $('online-err').textContent = m.msg; toast(m.msg); });
  client.on('start', (m) => {
    const s = new NetSession(client, m);
    startSession(s);
    client.on('snap', (sm) => { if (session === s) s.onSnap(sm); });
    client.on('roster', (rm) => { if (session === s) s.setRoster(rm.roster); });
  });
  client.on('chat', (m) => onChat(m));
  client.on('close', () => {
    toast(client.p2p ? 'The host left the room' : 'Disconnected from server');
    if (net === client) net = null;
    if (session && session.online) leaveMatch();
    else { screenStack = ['s-main', 's-online']; showScreen('s-online', false); enterOnline(); }
  });
  client.send({ t: 'hello', name: settings.name || '' });
}

// Called whenever the Online screen opens.
async function enterOnline() {
  $('online-err').textContent = '';
  if (useServer()) {
    if (stopRoomList) { stopRoomList(); stopRoomList = null; }
    return ensureServer();
  }
  p2pLobby.start();
  if (!stopRoomList) stopRoomList = p2pLobby.onRooms((list) => { if (!useServer()) renderRooms(list); });
  if (!net) $('net-status').textContent = P2P_STATUS;
  return true;
}

async function ensureServer() {
  if (net && !net.p2p && net.connected) { net.send({ t: 'list' }); return true; }
  closeNet();
  $('net-status').textContent = 'Connecting…';
  const client = new NetClient();
  try {
    await client.connect($('server-url').value.trim());
  } catch (e) {
    $('net-status').textContent = 'Not connected';
    $('online-err').textContent = `${e.message}. Check the address, or clear it to play peer-to-peer.`;
    return false;
  }
  attachNet(client);
  $('net-status').textContent = `Connected to server as ${settings.name || 'Player'}`;
  client.send({ t: 'list' });
  return true;
}

function roomOptions() {
  return {
    teamSize: Number($('on-mode').value), difficulty: $('on-diff').value, matchLength: Number($('on-len').value),
    isPublic: $('on-public').checked, fastFlips: $('on-flips').value === 'fast',
  };
}

async function createRoom(opts) {
  $('online-err').textContent = '';
  if (useServer()) {
    if (await ensureServer()) net.send({ t: 'create', ...opts });
    return;
  }
  closeNet();
  $('net-status').textContent = 'Opening a room…';
  const host = await new P2PHost().start();
  attachNet(host);
  host.send({ t: 'create', ...opts });
  $('net-status').textContent = 'Hosting · keep this tab open while others play';
}

async function joinRoomCode(code) {
  $('online-err').textContent = '';
  if (useServer()) {
    if (await ensureServer()) net.send({ t: 'join', code });
    return;
  }
  closeNet();
  $('net-status').textContent = `Finding room ${code}…`;
  try {
    const guest = await new P2PGuest().connect(code);
    attachNet(guest);
    guest.send({ t: 'join', code });
    $('net-status').textContent = `Connected to room ${code}`;
  } catch (e) {
    $('net-status').textContent = P2P_STATUS;
    $('online-err').textContent = `${e.message}. Check the code; the host may have left.`;
  }
}

// Join the busiest open room with space, or open a public room and start right away.
async function quickMatch() {
  const rooms = useServer() ? serverRooms : p2pLobby.list();
  const open = rooms.filter((r) => r.players < r.teamSize * 2);
  if (open.length) return joinRoomCode(open[0].code);
  autoStartRoom = true;
  await createRoom({ ...roomOptions(), isPublic: true });
}

function renderRooms(list) {
  const box = $('room-list');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="muted" style="padding:10px">No open rooms — create one!</div>'; return; }
  for (const r of list) {
    const d = document.createElement('div');
    d.className = 'room';
    d.innerHTML = `<b>${r.code}</b><span>${r.teamSize}v${r.teamSize} · ${DIFFICULTIES[r.difficulty]?.label || ''} CPUs</span><span class="muted">${r.players} player${r.players === 1 ? '' : 's'}${r.started ? ' · in match' : ''}</span>`;
    d.addEventListener('click', () => joinRoomCode(r.code));
    box.appendChild(d);
  }
}

$('btn-refresh').addEventListener('click', () => enterOnline());
$('btn-quick').addEventListener('click', () => quickMatch());
$('btn-create').addEventListener('click', () => createRoom(roomOptions()));
$('btn-join').addEventListener('click', () => {
  const code = $('join-code').value.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) { $('online-err').textContent = 'Room codes are 4 letters.'; return; }
  joinRoomCode(code);
});
$('join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-join').click(); });
$('btn-t0').addEventListener('click', () => net.send({ t: 'team', team: 0 }));
$('btn-t1').addEventListener('click', () => net.send({ t: 'team', team: 1 }));
$('btn-spec').addEventListener('click', () => net.send({ t: 'team', team: -1 }));
$('btn-start').addEventListener('click', () => net.send({ t: 'start' }));
$('btn-leave').addEventListener('click', () => {
  if (net) net.send({ t: 'leave' });
  if (net && net.p2p) closeNet();
  lobby = null;
  screenStack = ['s-main', 's-online'];
  showScreen('s-online', false);
  enterOnline();
});
$('lobby-chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.value.trim()) { net.send({ t: 'chat', text: e.target.value.trim() }); e.target.value = ''; }
});

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

function renderLobby() {
  if (!lobby || !net) return;
  const isHost = lobby.host === net.id;
  $('lobby-code').textContent = lobby.code;
  for (const team of [0, 1]) {
    const humans = lobby.players.filter((p) => p.team === team);
    let html = humans.map((p) => `<div class="slot">${esc(p.name)}${p.id === lobby.host ? ' ★' : ''}${p.id === net.id ? ' (you)' : ''}</div>`).join('');
    for (let i = humans.length; i < lobby.teamSize; i++) html += '<div class="slot cpu">CPU</div>';
    $('team' + team).innerHTML = html;
  }
  const specs = lobby.players.filter((p) => p.team === -1);
  $('spectators').textContent = specs.length ? `Spectating: ${specs.map((p) => p.name).join(', ')}` : '';
  const s = $('lobby-settings');
  if (isHost && !lobby.started) {
    s.innerHTML = `<div class="row">
      <select id="ls-mode">${[1, 2, 3, 4].map((n) => `<option value="${n}" ${n === lobby.teamSize ? 'selected' : ''}>${n}v${n}</option>`).join('')}</select>
      <select id="ls-diff">${Object.entries(DIFFICULTIES).map(([k, d]) => `<option value="${k}" ${k === lobby.difficulty ? 'selected' : ''}>${d.label} CPUs</option>`).join('')}</select>
      <select id="ls-len">${[120, 180, 300, 420, 600].map((n) => `<option value="${n}" ${n === lobby.matchLength ? 'selected' : ''}>${n / 60} min</option>`).join('')}</select>
      <select id="ls-flips"><option value="classic" ${!lobby.fastFlips ? 'selected' : ''}>Classic flips</option><option value="fast" ${lobby.fastFlips ? 'selected' : ''}>Fast flips</option></select></div>`;
    for (const id of ['ls-mode', 'ls-diff', 'ls-len', 'ls-flips']) {
      $(id).addEventListener('change', () => net.send({
        t: 'settings', teamSize: Number($('ls-mode').value), difficulty: $('ls-diff').value, matchLength: Number($('ls-len').value),
        isPublic: lobby.isPublic, fastFlips: $('ls-flips').value === 'fast',
      }));
    }
  } else {
    s.innerHTML = `<div class="muted" style="text-align:right;line-height:1.8">${lobby.teamSize}v${lobby.teamSize} · ${DIFFICULTIES[lobby.difficulty].label} CPUs · ${lobby.matchLength / 60} min · ${lobby.fastFlips ? 'Fast' : 'Classic'} flips</div>`;
  }
  $('btn-start').classList.toggle('hidden', !isHost);
  $('btn-start').textContent = lobby.started && !lobby.ended ? 'Match in progress' : 'Start match';
  $('btn-start').disabled = lobby.started && !lobby.ended;
  $('lobby-wait').textContent = isHost ? 'Empty slots are filled with CPUs.' : 'Waiting for the host to start…';
  // End screen buttons for online.
  if (session && session.online) {
    $('btn-again').classList.toggle('hidden', !isHost);
    $('end-wait').textContent = isHost ? '' : 'Waiting for the host to start a rematch…';
  }
}

function onChat(m) {
  audio.chat();
  const color = m.team === 0 ? TEAM_HEX[0] : m.team === 1 ? TEAM_HEX[1] : '#9aa6c4';
  const html = m.from ? `<b style="color:${color}">${esc(m.from)}:</b> ${esc(m.text)}` : `<i class="muted">${esc(m.text)}</i>`;
  const lc = $('lobby-chat');
  const line = document.createElement('div');
  line.innerHTML = html;
  lc.appendChild(line);
  lc.scrollTop = lc.scrollHeight;
  if (session) addChatLine(html);
}

function addChatLine(html) {
  const log = $('chatlog');
  const d = document.createElement('div');
  d.className = 'chat-line';
  d.innerHTML = html;
  log.appendChild(d);
  while (log.children.length > 7) log.firstChild.remove();
  setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 700); }, 9000);
}

function sendChat(text, quick = false) {
  if (!text) return;
  if (session && session.online) net.send({ t: 'chat', text, quick });
  else if (session) {
    const me = session.me;
    addChatLine(`<b style="color:${TEAM_HEX[me ? me.team : 0]}">${esc(settings.name || 'You')}:</b> ${esc(text)}`);
    audio.chat();
  }
}

$('chatinput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { sendChat(e.target.value.trim()); closeChat(); }
  else if (e.key === 'Escape') closeChat();
  e.stopPropagation();
});
function openChat() {
  chatting = true;
  input.enabled = false;
  input.down.clear();
  $('chatbox').classList.remove('hidden');
  setTimeout(() => $('chatinput').focus(), 0);
}
function closeChat() {
  chatting = false;
  $('chatinput').value = '';
  $('chatbox').classList.add('hidden');
  $('chatinput').blur();
  input.enabled = true;
}

// ───────────────────────────── HUD ─────────────────────────────

function feed(html, color = '#fff') {
  const f = $('feed');
  const d = document.createElement('div');
  d.className = 'feed-item';
  d.style.borderLeftColor = color;
  d.innerHTML = html;
  f.appendChild(d);
  while (f.children.length > 6) f.firstChild.remove();
  setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 500); }, 5000);
}

function popup(text) {
  const p = document.createElement('div');
  p.className = 'popup';
  p.textContent = text;
  $('popups').appendChild(p);
  setTimeout(() => p.remove(), 2300);
}

let bigTimer = null;
function bigMessage(text, sub = '', color = '#fff', ms = 1600) {
  const b = $('bigmsg');
  b.textContent = text;
  b.style.color = color;
  b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop');
  $('submsg').innerHTML = sub;
  clearTimeout(bigTimer);
  if (ms) bigTimer = setTimeout(() => { b.textContent = ''; $('submsg').textContent = ''; }, ms);
}

const nameOf = (g, id) => { const p = g.getPlayer(id); return p ? esc(p.name) : '?'; };
const teamColorOf = (g, id) => { const p = g.getPlayer(id); return p ? TEAM_HEX[p.team] : '#fff'; };

function fmtClock(sec, ot) {
  const s = ot ? Math.floor(sec) : Math.ceil(sec);
  return `${ot ? '+' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function statsTable(g, meId) {
  const rows = g.players.slice().sort((a, b) => a.team - b.team || b.stats.score - a.stats.score);
  return `<table class="stats"><tr><th>PLAYER</th><th>SCORE</th><th>GOALS</th><th>ASSISTS</th><th>SAVES</th><th>SHOTS</th><th>DEMOS</th></tr>${rows.map((p) =>
    `<tr class="t${p.team} ${p.id === meId ? 'me' : ''}"><td>${esc(p.name)}</td><td>${p.stats.score}</td><td>${p.stats.goals}</td><td>${p.stats.assists}</td><td>${p.stats.saves}</td><td>${p.stats.shots}</td><td>${p.stats.demos}</td></tr>`).join('')}</table>`;
}

const plates = new Map();
let fpsAcc = 0, fpsFrames = 0, fps = 0;

function updateHud(dt) {
  const g = session.game;
  const me = session.me;
  $('sc0').textContent = g.score[0];
  $('sc1').textContent = g.score[1];
  const clock = $('clock');
  clock.textContent = g.freePlay ? 'FREE PLAY' : fmtClock(g.clock, g.overtime);
  clock.classList.toggle('ot', g.overtime);

  if (me) {
    const c = me.car;
    const b = g.unlimitedBoost ? 100 : c.boost;
    $('boostnum').textContent = g.unlimitedBoost ? '∞' : Math.round(b);
    $('boostarc').setAttribute('stroke-dasharray', `${(b / 100) * 197.9} 263.9`);
    const kmh = Math.round(c.vel.len() * 0.036);
    $('speed').innerHTML = `<b class="${c.supersonic ? 'ss' : ''}">${kmh}</b>KM/H${c.supersonic ? ' · SUPERSONIC' : ''}`;
  }
  $('boost').classList.toggle('hidden', !me);
  $('speed').classList.toggle('hidden', !me);
  $('ballcam').classList.toggle('on', ballCam);
  $('ballcam').classList.toggle('hidden', !me);

  // Respawn countdown while demolished.
  if (me && me.car.demolished) {
    $('bigmsg').textContent = 'DEMOLISHED';
    $('bigmsg').style.color = '#ff6a1a';
    $('submsg').textContent = `Respawning in ${Math.max(0, me.car.respawnTimer).toFixed(1)}`;
    session.wasDemolished = true;
  } else if (session.wasDemolished) {
    session.wasDemolished = false;
    $('bigmsg').textContent = '';
    $('submsg').textContent = '';
  }

  // Countdown.
  if (g.state === 'countdown') {
    const n = Math.ceil(g.stateTimer);
    if (n !== lastCountdown && n > 0 && n <= 3) {
      lastCountdown = n;
      bigMessage(String(n), '', '#fff', 0);
      audio.countdown(n);
    }
  } else lastCountdown = -1;

  // Scoreboard.
  const showBoard = input.held('scoreboard') || input.padScoreboard;
  $('scoreboard').classList.toggle('hidden', !showBoard);
  if (showBoard) $('scoreboard').innerHTML = statsTable(g, session.meId);

  // Name plates.
  const seen = new Set();
  if (settings.nameplates) {
    for (const p of g.players) {
      if (p.id === session.meId) continue;
      const sp = renderer.carScreenPos(p.id);
      let el = plates.get(p.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'plate';
        el.innerHTML = '<span></span><div class="bb"><i></i></div>';
        $('plates').appendChild(el);
        plates.set(p.id, el);
      }
      seen.add(p.id);
      if (!sp || sp.x < -50 || sp.x > innerWidth + 50 || sp.y < -50 || sp.y > innerHeight + 50) { el.style.display = 'none'; continue; }
      el.style.display = '';
      el.style.left = sp.x + 'px';
      el.style.top = sp.y + 'px';
      el.firstChild.textContent = p.name;
      el.firstChild.style.color = TEAM_HEX[p.team];
      const mate = me && p.team === me.team;
      el.lastChild.style.display = mate ? '' : 'none';
      if (mate) el.lastChild.firstChild.style.width = Math.round(p.car.boost) + '%';
    }
  }
  for (const [id, el] of plates) if (!seen.has(id)) { el.remove(); plates.delete(id); }

  // Off-screen ball arrow.
  const arrow = $('ballarrow');
  const bp = renderer.ball.position;
  let showArrow = false;
  if (settings.ballArrow && renderer.ball.visible && me && !ballCam) {
    const v = bp.clone().project(renderer.camera);
    const behind = v.z > 1;
    let x = v.x, y = v.y;
    if (behind) { x = -x; y = -y; }
    if (behind || Math.abs(x) > 1 || Math.abs(y) > 1) {
      showArrow = true;
      const ang = Math.atan2(y, x);
      const m = Math.max(Math.abs(Math.cos(ang)), Math.abs(Math.sin(ang)));
      const ex = Math.cos(ang) / m * 0.9, ey = Math.sin(ang) / m * 0.85;
      arrow.style.left = ((ex * 0.5 + 0.5) * innerWidth - 14) + 'px';
      arrow.style.top = ((-ey * 0.5 + 0.5) * innerHeight - 13) + 'px';
      arrow.style.transform = `rotate(${-ang + Math.PI / 2}rad)`;
    }
  }
  arrow.classList.toggle('hidden', !showArrow);

  fpsAcc += dt; fpsFrames++;
  if (fpsAcc > 0.5) { fps = Math.round(fpsFrames / fpsAcc); fpsAcc = 0; fpsFrames = 0; }
  $('netinfo').textContent = `${fps} FPS${session.online && net ? ` · ${Math.round(net.rtt)} ms` : ''}${session.online && !me ? ' · SPECTATING (Esc to join a team)' : ''}`;
}

// ───────────────────────────── Events → audio / fx / HUD ─────────────────────────────

function handleEvents() {
  const g = session.game;
  const meId = session.meId;
  const me = session.me;
  for (const e of session.events) {
    const p = e.id ? g.getPlayer(e.id) : null;
    const pos = p ? p.car.pos : (e.x !== undefined ? e : null);
    switch (e.type) {
      case 'hit':
        audio.hit(e.strength, e);
        renderer.fx(e, g);
        if (e.strength > 2200) audio.crowdReact(0.6);
        break;
      case 'bounce': audio.bounce(e.strength, e); break;
      case 'jump': audio.jump(pos); renderer.fx(e, g); break;
      case 'dodge': audio.dodge(pos); renderer.fx(e, g); break;
      case 'land': audio.land(e.speed, pos); renderer.fx(e, g); break;
      case 'pad': audio.pad(e.big, e.id === meId); renderer.fx(e, g); break;
      case 'flipreset':
        if (e.id === meId) popup('FLIP RESET');
        break;
      case 'bump':
        audio.bump(e.strength, e); renderer.fx(e, g);
        if (e.attacker === meId) popup('BUMP');
        break;
      case 'demo':
        audio.demo(e);
        renderer.fx(e, g);
        feed(`<b style="color:${teamColorOf(g, e.attacker)}">${nameOf(g, e.attacker)}</b> 💥 <b style="color:${teamColorOf(g, e.victim)}">${nameOf(g, e.victim)}</b>`, '#ff6a1a');
        if (e.victim === meId) bigMessage('DEMOLISHED', '', '#ff6a1a', 0);
        if (e.attacker === meId) { popup('DEMOLITION +25'); bigMessage('DEMOLITION!', '', '#ffb347', 1300); }
        break;
      case 'goal': {
        renderer.fx(e, g);
        audio.goal(me && me.team === e.team);
        const color = TEAM_HEX[e.team];
        const kmh = Math.round(e.speed * 0.036);
        let sub = '';
        if (e.scorer) {
          sub = e.own ? `Own goal by ${nameOf(g, e.scorer)}` : `${nameOf(g, e.scorer)}${e.assist ? ` <span class="muted">· assist ${nameOf(g, e.assist)}</span>` : ''}`;
        }
        sub += ` <span class="muted">· ${kmh} km/h</span>`;
        bigMessage('GOAL!', sub, color, 3000);
        feed(`<b style="color:${color}">${e.scorer ? nameOf(g, e.scorer) : TEAM_NAMES[e.team]}</b> scored${e.own ? ' (own goal)' : ''}`, color);
        if (e.scorer === meId && !e.own) popup('GOAL +100');
        if (e.assist === meId) popup('ASSIST +50');
        break;
      }
      case 'save':
        feed(`<b style="color:${teamColorOf(g, e.id)}">${nameOf(g, e.id)}</b> made a save`, teamColorOf(g, e.id));
        if (e.id === meId) popup('SAVE +50');
        audio.crowdReact(0.8);
        break;
      case 'shot':
        if (e.id === meId) popup('SHOT ON GOAL +20');
        break;
      case 'go':
        audio.countdown(0);
        bigMessage('GO!', '', '#b6ff3b', 900);
        break;
      case 'overtime':
        bigMessage('OVERTIME', 'Next goal wins', '#ff6b81', 2500);
        break;
      case 'kickoff':
        renderer.camState.offset = null; renderer.camState.camDir = null; renderer.camState.heading = null; renderer.camState.flipRot = null; renderer.camState.flipQ0 = null; renderer.camState.flipTrack = 0;
        break;
      case 'end':
        setTimeout(showEnd, 1800);
        break;
    }
  }
  session.events.length = 0;
}

function showEnd() {
  if (!session || endShown) return;
  endShown = true;
  const g = session.game;
  const w = g.winner;
  $('end-winner').textContent = `${TEAM_NAMES[w]} wins!`;
  $('end-winner').style.color = TEAM_HEX[w];
  const mvp = g.mvp();
  $('end-mvp').textContent = mvp ? `MVP · ${mvp.name}` : '';
  $('end-stats').innerHTML = `<div class="muted" style="text-align:center;margin-bottom:8px">${g.score[0]} – ${g.score[1]}</div>` + statsTable(g, session.meId);
  const isHost = !session.online || (lobby && net && lobby.host === net.id);
  $('btn-again').classList.toggle('hidden', !isHost);
  $('end-wait').textContent = isHost ? '' : 'Waiting for the host to start a rematch…';
  screenStack = ['s-end'];
  showScreen('s-end', false);
  const me = session.me;
  if (me) bigMessage(me.team === w ? 'VICTORY' : 'DEFEAT', '', me.team === w ? TEAM_HEX[w] : '#ff6b81', 0);
}

// ───────────────────────────── Attract mode ─────────────────────────────

function startAttract() {
  attract = new LocalSession({ teamSize: 2, difficulty: 'allstar', matchLength: 99999, team: 0, spectate: true });
}

// ───────────────────────────── Main loop ─────────────────────────────

let last = performance.now();
let acc = 0;

function frame(now) {
  requestAnimationFrame(frame);
  // rAF timestamps can be earlier than our last reading (e.g. right after heavy start-up), so clamp.
  const dt = Math.min(Math.max((now - last) / 1000, 0), 0.1);
  last = Math.max(now, last);

  // UI actions.
  if (input.take('pause')) {
    if (input.capture) { /* handled by capture */ }
    else if (chatting) closeChat();
    else if (session && !$('s-end').classList.contains('hidden')) { /* end screen stays */ }
    else if (session && screenStack.length) back();
    else if (session) openPause();
    else if (screenStack.length > 1) back();
  }

  const s = session || attract;
  if (session && !chatting && screenStack.length === 0) {
    if (input.take('ballCam')) ballCam = !ballCam;
    if (input.take('chat')) openChat();
    if (input.take('reset') && !session.online) session.resetBall();
    for (let i = 1; i <= 8; i++) if (input.take('quick' + i)) sendChat(QUICK_CHAT[i - 1], true);
    if (input.take('scoreboardToggle')) { /* pad back button is held-only */ }
  } else {
    for (const a of ['ballCam', 'chat', 'reset', 'jump', 'boost']) input.take(a);
  }

  if (s) {
    const scale = s.online ? s.timeScale : 1;
    const step = DT / scale;
    const runSim = !(paused && !s.online);
    if (runSim) {
      acc += dt;
      let n = 0;
      while (acc >= step && n < 10) {
        const inp = session && !chatting && screenStack.length === 0 ? input.sample() : EMPTY_INPUT;
        s.tick(s === session ? inp : EMPTY_INPUT, renderer);
        acc -= step;
        n++;
      }
      if (n >= 10) acc = 0;
      s.flush();
    }
    if (s === session) handleEvents();
    else s.events.length = 0;
    renderer.render(s.game, runSim ? Math.min(acc / step, 1) : 1, dt, { meId: s === session ? s.meId : null, ballCam, spectate: s !== session });
    if (s === session) {
      updateHud(dt);
      const cp = renderer.camera.position;
      audio.listener = { x: cp.x, y: cp.y, z: cp.z };
      const me = session.me;
      audio.updateEngine(me && me.car, !paused);
      if (session.game.state === 'ended' && !endShown && !session.online) { /* end handled by event */ }
    } else {
      audio.updateEngine(null, false);
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && session && session.online) session.park();
  if (document.hidden && session && !session.online && !paused) openPause();
});

startAttract();
showScreen('s-main');
requestAnimationFrame(frame);
window.__thrustball = { get session() { return session; }, get debug() { return { paused, chatting, stack: screenStack.slice(), acc, ballCam }; }, renderer, settings, input };
