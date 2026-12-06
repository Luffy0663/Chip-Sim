import { SoundEngine } from './audio.js';
import { SyncAdapter } from './sync.js';

// ==================== INTEGER SUB-UNIT ARITHMETIC ====================
export const SUB_UNIT_SCALE = 100;

export function toSubUnits(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * SUB_UNIT_SCALE);
}

export function fromSubUnits(sub) {
  return (Number(sub) || 0) / SUB_UNIT_SCALE;
}

export function formatUnits(sub) {
  const n = Math.round(Number(sub) || 0);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const whole = Math.floor(abs / SUB_UNIT_SCALE);
  const frac = abs % SUB_UNIT_SCALE;
  if (frac === 0) return `${sign}${whole.toLocaleString('en-US')}`;
  const fracStr = String(frac).padStart(2, '0').replace(/0+$/, '');
  return `${sign}${whole.toLocaleString('en-US')}.${fracStr}`;
}

// ==================== PURE ENGINE ALGORITHMS ====================
export function computeSidePots(players) {
  const contributors = players.filter((p) => (p.totalHandBet || 0) > 0);
  if (contributors.length === 0) return [];

  const levels = [...new Set(contributors.map((p) => p.totalHandBet))].sort((a, b) => a - b);
  const pots = [];
  let prevLevel = 0;

  for (const level of levels) {
    const slice = level - prevLevel;
    if (slice <= 0) continue;
    let amount = 0;
    const eligibleIds = [];

    for (const p of contributors) {
      if (p.totalHandBet >= level) {
        amount += slice;
        if (p.status !== 'folded' && p.status !== 'out') {
          eligibleIds.push(p.id);
        }
      } else if (p.totalHandBet > prevLevel) {
        amount += p.totalHandBet - prevLevel;
      }
    }

    if (amount > 0) {
      const prevPot = pots[pots.length - 1];
      if (
        prevPot &&
        prevPot.eligibleIds.length === eligibleIds.length &&
        prevPot.eligibleIds.every((id, idx) => id === eligibleIds[idx])
      ) {
        prevPot.amount += amount;
      } else {
        pots.push({ amount, eligibleIds });
      }
    }
    prevLevel = level;
  }

  return pots;
}

export function applyRummyRound(state, rummyRound) {
  const winnerId = rummyRound?.winnerId;
  if (!winnerId) throw new Error('Select a round winner first');
  const pointValue = state.config.rummyPointValue || state.config.baseUnit || SUB_UNIT_SCALE;
  const players = state.players.map((p) => ({ ...p }));
  const winner = players.find((p) => p.id === winnerId);
  if (!winner) throw new Error('Winner not found');

  let totalWon = 0;
  for (const p of players) {
    if (p.id === winnerId || p.status === 'out') continue;
    const entry = rummyRound.entries?.[p.id] || { type: 'drop', points: 0 };
    const pts = Math.max(0, Math.round(Number(entry.points) || 0));
    const owed = pts * pointValue;
    p.stack -= owed;
    totalWon += owed;
  }

  winner.stack += totalWon;
  return {
    ...state,
    players,
    table: {
      ...state.table,
      roundNumber: (state.table.roundNumber || 1) + 1,
      rummyRound: { winnerId: null, entries: {} },
    },
  };
}

export function solveSettlements(players) {
  const balances = players.map((p) => ({
    id: p.id,
    name: p.name,
    buyIn: p.totalBuyIn || 0,
    stack: p.stack || 0,
    net: (p.stack || 0) - (p.totalBuyIn || 0),
  }));

  const debtors = balances
    .filter((b) => b.net < 0)
    .map((b) => ({ name: b.name, id: b.id, amount: -b.net }))
    .sort((a, b) => b.amount - a.amount);

  const creditors = balances
    .filter((b) => b.net > 0)
    .map((b) => ({ name: b.name, id: b.id, amount: b.net }))
    .sort((a, b) => b.amount - a.amount);

  const transfers = [];
  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i];
    const c = creditors[j];
    const amt = Math.min(d.amount, c.amount);
    if (amt > 0) {
      transfers.push({ from: d.name, fromId: d.id, to: c.name, toId: c.id, amount: amt });
    }
    d.amount -= amt;
    c.amount -= amt;
    if (d.amount === 0) i++;
    if (c.amount === 0) j++;
  }

  return { balances, transfers };
}

// ==================== INLINE BYTE-MODE QR CODE ENCODER ====================
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const factor = [1, QR_GF_EXP[i]];
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      for (let k = 0; k < factor.length; k++) {
        next[j + k] ^= qrGfMul(poly[j], factor[k]);
      }
    }
    poly = next;
  }
  return poly;
}

function qrRsEncode(data, ecLen) {
  const gen = qrRsGenPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= qrGfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// Version 1..8, EC Level M specs
const QR_SPECS_M = [
  null,
  { ver: 1, size: 21, totalData: 16, ecPerBlock: 10, blocks: [16], align: [] },
  { ver: 2, size: 25, totalData: 28, ecPerBlock: 16, blocks: [28], align: [6, 18] },
  { ver: 3, size: 29, totalData: 44, ecPerBlock: 26, blocks: [44], align: [6, 22] },
  { ver: 4, size: 33, totalData: 64, ecPerBlock: 18, blocks: [32, 32], align: [6, 26] },
  { ver: 5, size: 37, totalData: 86, ecPerBlock: 24, blocks: [43, 43], align: [6, 30] },
  { ver: 6, size: 41, totalData: 108, ecPerBlock: 16, blocks: [27, 27, 27, 27], align: [6, 34] },
  { ver: 7, size: 45, totalData: 124, ecPerBlock: 18, blocks: [31, 31, 31, 31], align: [6, 22, 38] },
  { ver: 8, size: 49, totalData: 154, ecPerBlock: 22, blocks: [38, 38, 39, 39], align: [6, 24, 42] },
];

function qrFormatBits(maskIdx) {
  // EC Level M = 00
  const data = (0b00 << 3) | maskIdx;
  let d = data << 10;
  const gen = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((d >> i) & 1) d ^= gen << (i - 10);
  }
  return ((data << 10) | d) ^ 0b101010000010010;
}

function qrVersionBits(ver) {
  let d = ver << 12;
  const gen = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((d >> i) & 1) d ^= gen << (i - 12);
  }
  return (ver << 12) | d;
}

export function generateQRMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let spec = null;
  for (let v = 1; v < QR_SPECS_M.length; v++) {
    const cap = QR_SPECS_M[v].totalData - 2; // 4-bit mode + 8-bit count + 4-bit term = 2 bytes overhead
    if (bytes.length <= cap) {
      spec = QR_SPECS_M[v];
      break;
    }
  }
  if (!spec) spec = QR_SPECS_M[QR_SPECS_M.length - 1];

  const maxBytes = spec.totalData - 2;
  const payload = bytes.slice(0, maxBytes);

  // Build bitstream: Mode(0100), Length(8 bits), Data, Terminator, Pad
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  const totalBits = spec.totalData * 8;
  pushBits(0, Math.min(4, totalBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < totalBits) {
    pushBits(pads[padIdx % 2], 8);
    padIdx++;
  }

  const dataBytes = new Uint8Array(spec.totalData);
  for (let i = 0; i < spec.totalData; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b];
    dataBytes[i] = val;
  }

  // Split into blocks & compute ECC
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const bLen of spec.blocks) {
    const block = dataBytes.slice(offset, offset + bLen);
    dataBlocks.push(block);
    ecBlocks.push(qrRsEncode(block, spec.ecPerBlock));
    offset += bLen;
  }

  const finalBytes = [];
  const maxD = Math.max(...spec.blocks);
  for (let i = 0; i < maxD; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) finalBytes.push(ec[i]);
  }

  const size = spec.size;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFixed = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = val ? 1 : 0;
      reserved[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const isCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFixed(rr, cc, inOuter && (isBorder || isCore));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  // Dark module
  setFixed(size - 8, 8, 1);

  // Alignment patterns
  const align = spec.align;
  for (const ar of align) {
    for (const ac of align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const isEdge = Math.abs(dr) === 2 || Math.abs(dc) === 2;
          const isCenter = dr === 0 && dc === 0;
          setFixed(ar + dr, ac + dc, isEdge || isCenter);
        }
      }
    }
  }

  // Reserve format info
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Version info for V7+
  if (spec.ver >= 7) {
    const vBits = qrVersionBits(spec.ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFixed(r, c, bit);
      setFixed(c, r, bit);
    }
  }

  // Zigzag placement
  const allBits = [];
  for (const byte of finalBytes) {
    for (let b = 7; b >= 0; b--) allBits.push((byte >> b) & 1);
  }

  let bitIdx = 0;
  let dir = -1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = dir === -1 ? size - 1 - step : step;
      for (const c of [col, col - 1]) {
        if (!reserved[r][c]) {
          grid[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        }
      }
    }
    dir = -dir;
  }

  // Apply Mask 0 ((r + c) % 2 === 0) and write format bits
  const maskIdx = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!reserved[r][c] && (r + c) % 2 === 0) {
        grid[r][c] ^= 1;
      }
    }
  }

  const fmt = qrFormatBits(maskIdx);
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> i) & 1;
    if (i < 6) grid[8][i] = bit;
    else if (i < 8) grid[8][i + 1] = bit;
    else grid[8][size - 15 + i] = bit;

    if (i < 8) grid[size - 1 - i][8] = bit;
    else if (i === 8) grid[7][8] = bit;
    else grid[14 - i][8] = bit;
  }

  return grid;
}

function renderQRToCanvas(canvas, text) {
  const matrix = generateQRMatrix(text);
  const size = matrix.length;
  const quiet = 2;
  const total = size + quiet * 2;
  const px = Math.floor(canvas.width / total) || 4;
  const dim = total * px;
  canvas.width = dim;
  canvas.height = dim;

  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dim, dim);
  ctx.fillStyle = '#0b110e';

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c] === 1) {
        ctx.fillRect((c + quiet) * px, (r + quiet) * px, px, px);
      }
    }
  }
}

// ==================== UI & GAME CONTROLLER ====================
const STREETS = ['preflop', 'flop', 'turn', 'river', 'showdown'];
const MAX_HISTORY = 25;
const IDENTITY_KEY = 'chip_table_player_id';

const appState = {
  room: null,
  playerId: null,
  stagedSub: 0,
  stagedChips: [],
  keypadStr: '',
  wakeLock: null,
};

function getOrCreatePlayerId() {
  try {
    let id = localStorage.getItem(IDENTITY_KEY);
    if (!id) {
      id = 'p_' + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(IDENTITY_KEY, id);
    }
    return id;
  } catch {
    return 'p_' + Math.random().toString(36).slice(2, 10);
  }
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < 4; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function cloneForHistory(room) {
  return {
    version: room.version,
    config: JSON.parse(JSON.stringify(room.config)),
    players: JSON.parse(JSON.stringify(room.players)),
    table: JSON.parse(JSON.stringify(room.table)),
  };
}

function pushHistoryAndBump(nextRoom) {
  const prevSnap = cloneForHistory(appState.room);
  const hist = Array.isArray(appState.room.history) ? [...appState.room.history, prevSnap] : [prevSnap];
  if (hist.length > MAX_HISTORY) hist.shift();
  nextRoom.history = hist;
  nextRoom.version = (appState.room.version || 0) + 1;
  nextRoom.updatedAt = Date.now();
  return nextRoom;
}

async function commitState(nextRoom) {
  appState.room = nextRoom;
  renderAll();
  await SyncAdapter.pushState(nextRoom.roomCode, nextRoom);
}

// ==================== WAKE LOCK ====================
async function requestWakeLock() {
  try {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && !appState.wakeLock) {
      appState.wakeLock = await navigator.wakeLock.request('screen');
      appState.wakeLock.addEventListener('release', () => {
        appState.wakeLock = null;
      });
    }
  } catch {
    // Ignore unsupported or battery-saver denials
  }
}

// ==================== TOAST & FLYING CHIPS FX ====================
function showToast(msg) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function animateChipFlight(fromEl, toEl, count = 3) {
  const fx = document.getElementById('fx-layer');
  if (!fx || !fromEl || !toEl) return;
  const fromRect = fromEl.getBoundingClientRect();
  const toRect = toEl.getBoundingClientRect();
  const startX = fromRect.left + fromRect.width / 2;
  const startY = fromRect.top + fromRect.height / 2;
  const dx = toRect.left + toRect.width / 2 - startX;
  const dy = toRect.top + toRect.height / 2 - startY;

  for (let i = 0; i < Math.min(5, count); i++) {
    const chip = document.createElement('div');
    chip.className = 'fx-chip';
    chip.style.left = `${startX - 11}px`;
    chip.style.top = `${startY - 11}px`;
    fx.appendChild(chip);
    requestAnimationFrame(() => {
      setTimeout(() => {
        chip.style.transform = `translate3d(${dx + (i - 1) * 6}px, ${dy + (i - 1) * 4}px, 0) scale(0.75)`;
        chip.style.opacity = '0.15';
      }, i * 35);
    });
    setTimeout(() => chip.remove(), 550);
  }
}

// ==================== POKER TURN & BETTING HELPERS ====================
function nextEligibleSeatIndex(players, fromIdx) {
  const n = players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (players[idx].status === 'active') return idx;
  }
  return fromIdx;
}

function nextActiveOrAllinIndex(players, fromIdx) {
  const n = players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (players[idx].status === 'active' || players[idx].status === 'allin') return idx;
  }
  return 0;
}

function handlePokerBet(amountSub, isAllIn = false) {
  const room = appState.room;
  const meIdx = room.players.findIndex((p) => p.id === appState.playerId);
  if (meIdx < 0) return;

  const me = room.players[meIdx];
  if (me.status !== 'active') return;

  const actualSub = Math.min(me.stack, amountSub);
  if (actualSub <= 0 && !isAllIn) return;

  const next = JSON.parse(JSON.stringify(room));
  const np = next.players[meIdx];
  np.stack -= actualSub;
  np.currentBet += actualSub;
  np.totalHandBet += actualSub;
  if (np.stack === 0) np.status = 'allin';

  next.table.pot += actualSub;
  if (np.currentBet > next.table.currentHighBet) {
    const raiseDelta = np.currentBet - next.table.currentHighBet;
    if (raiseDelta >= next.table.minRaise) {
      next.table.minRaise = raiseDelta;
    }
    next.table.currentHighBet = np.currentBet;
  }

  next.table.sidePots = computeSidePots(next.players);
  next.table.turnIndex = nextEligibleSeatIndex(next.players, meIdx);

  pushHistoryAndBump(next);
  SoundEngine.playChipToss(Math.max(2, appState.stagedChips.length));
  SoundEngine.haptic(18);
  animateChipFlight(document.getElementById('staging-rail'), document.getElementById('pot-pile'), 4);
  appState.stagedSub = 0;
  appState.stagedChips = [];
  commitState(next);
}

function handlePokerCheckOrCall() {
  const room = appState.room;
  const meIdx = room.players.findIndex((p) => p.id === appState.playerId);
  if (meIdx < 0) return;
  const me = room.players[meIdx];
  if (me.status !== 'active') return;

  const toCall = Math.max(0, (room.table.currentHighBet || 0) - (me.currentBet || 0));
  if (toCall === 0) {
    const next = JSON.parse(JSON.stringify(room));
    next.table.turnIndex = nextEligibleSeatIndex(next.players, meIdx);
    pushHistoryAndBump(next);
    SoundEngine.playCheck();
    SoundEngine.haptic(10);
    commitState(next);
  } else {
    handlePokerBet(toCall, toCall >= me.stack);
  }
}

function handlePokerFold() {
  const room = appState.room;
  const meIdx = room.players.findIndex((p) => p.id === appState.playerId);
  if (meIdx < 0) return;
  if (room.players[meIdx].status !== 'active') return;

  const next = JSON.parse(JSON.stringify(room));
  next.players[meIdx].status = 'folded';
  next.table.sidePots = computeSidePots(next.players);
  next.table.turnIndex = nextEligibleSeatIndex(next.players, meIdx);

  pushHistoryAndBump(next);
  SoundEngine.playFold();
  SoundEngine.haptic([15, 30, 15]);
  commitState(next);
}

function handleNextStreet() {
  const room = appState.room;
  const next = JSON.parse(JSON.stringify(room));
  const idx = STREETS.indexOf(next.table.street);
  next.table.street = STREETS[Math.min(STREETS.length - 1, idx + 1)];
  next.table.currentHighBet = 0;
  next.table.minRaise = next.config.bigBlind || next.config.baseUnit;
  next.players.forEach((p) => {
    p.currentBet = 0;
  });
  next.table.turnIndex = nextEligibleSeatIndex(next.players, next.table.dealerIndex);

  pushHistoryAndBump(next);
  SoundEngine.playCheck();
  commitState(next);
}

function handleNextHand() {
  const room = appState.room;
  const next = JSON.parse(JSON.stringify(room));
  next.players.forEach((p) => {
    p.currentBet = 0;
    p.totalHandBet = 0;
    p.status = p.stack > 0 ? 'active' : 'out';
  });

  const dealerIdx = nextActiveOrAllinIndex(next.players, next.table.dealerIndex);
  next.table.dealerIndex = dealerIdx;
  next.table.street = 'preflop';
  next.table.pot = 0;
  next.table.sidePots = [];
  next.table.currentHighBet = 0;
  next.table.minRaise = next.config.bigBlind || next.config.baseUnit;
  next.table.roundNumber = (next.table.roundNumber || 1) + 1;

  // Post blinds if at least 2 active players
  const activeCount = next.players.filter((p) => p.status === 'active').length;
  if (activeCount >= 2) {
    const sbIdx = activeCount === 2 ? dealerIdx : nextEligibleSeatIndex(next.players, dealerIdx);
    const bbIdx = nextEligibleSeatIndex(next.players, sbIdx);

    const postBlind = (idx, amt) => {
      const p = next.players[idx];
      const paid = Math.min(p.stack, amt);
      p.stack -= paid;
      p.currentBet += paid;
      p.totalHandBet += paid;
      if (p.stack === 0) p.status = 'allin';
      next.table.pot += paid;
      if (p.currentBet > next.table.currentHighBet) {
        next.table.currentHighBet = p.currentBet;
      }
    };

    postBlind(sbIdx, next.config.smallBlind || 0);
    postBlind(bbIdx, next.config.bigBlind || 0);
    next.table.sidePots = computeSidePots(next.players);
    next.table.turnIndex = nextEligibleSeatIndex(next.players, bbIdx);
  } else {
    next.table.turnIndex = dealerIdx;
  }

  pushHistoryAndBump(next);
  SoundEngine.playChipToss(3);
  commitState(next);
}

// ==================== FREE-FORM HELPERS ====================
function handleFreeformToss(amountSub) {
  const room = appState.room;
  const meIdx = room.players.findIndex((p) => p.id === appState.playerId);
  if (meIdx < 0) return;
  const actual = Math.min(room.players[meIdx].stack, amountSub);
  if (actual <= 0) return;

  const next = JSON.parse(JSON.stringify(room));
  next.players[meIdx].stack -= actual;
  next.players[meIdx].currentBet += actual;
  next.table.pot += actual;

  pushHistoryAndBump(next);
  SoundEngine.playChipToss(Math.max(2, appState.stagedChips.length));
  SoundEngine.haptic(15);
  animateChipFlight(document.getElementById('staging-rail'), document.getElementById('pot-pile'), 4);
  appState.stagedSub = 0;
  appState.stagedChips = [];
  commitState(next);
}

// ==================== RENDERING ====================
function renderSyncBadges() {
  const mode = SyncAdapter.getMode();
  const isLive = mode === 'live';

  const lobbyDot = document.getElementById('lobby-sync-dot');
  if (lobbyDot) {
    lobbyDot.className = `sync-dot ${isLive ? 'live' : 'local'}`;
  }

  const tableDot = document.getElementById('table-sync-dot');
  const tableText = document.getElementById('table-sync-text');
  const tablePill = document.getElementById('table-sync-pill');
  if (tableDot && tableText && tablePill) {
    tableDot.className = `sync-dot ${isLive ? 'live' : 'local'}`;
    tableText.textContent = isLive ? 'Live' : 'Local';
    tablePill.className = `pill pill-sync ${isLive ? 'live' : 'local'}`;
  }
}

function renderSeats(room) {
  const ring = document.getElementById('seats-ring');
  ring.innerHTML = '';
  const players = room.players || [];
  if (players.length === 0) return;

  players.forEach((p, idx) => {
    const node = document.createElement('div');
    node.className = 'seat-node';
    if (p.id === appState.playerId) node.classList.add('is-me');
    if (room.mode === 'poker' && room.table.turnIndex === idx && p.status === 'active') {
      node.classList.add('is-turn');
    }
    if (p.status === 'folded' || p.status === 'out') node.classList.add('is-folded');
    node.dataset.playerId = p.id;

    const badges = [];
    if (room.mode === 'poker') {
      if (room.table.dealerIndex === idx) badges.push('<span class="seat-badge dealer">D</span>');
      if (p.status === 'allin') badges.push('<span class="seat-badge allin">ALL-IN</span>');
      if (p.status === 'folded') badges.push('<span class="seat-badge">FOLD</span>');
    }
    if ((p.currentBet || 0) > 0) {
      badges.push(`<span class="seat-badge bet">${formatUnits(p.currentBet)}</span>`);
    }

    node.innerHTML = `
      <div class="seat-name">${escapeHtml(p.name)}</div>
      <div class="seat-stack">${formatUnits(p.stack)}</div>
      <div class="seat-badges">${badges.join('')}</div>
    `;
    ring.appendChild(node);
  });
}

function renderChipTray(room) {
  const tray = document.getElementById('chip-tray');
  const unit = room.config.baseUnit || SUB_UNIT_SCALE;
  const mults = [1, 5, 10, 25, 100];
  tray.innerHTML = '';

  mults.forEach((m, i) => {
    const amt = unit * m;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip-btn chip-c${i}`;
    btn.textContent = formatUnits(amt);
    btn.addEventListener('click', () => {
      const me = room.players.find((p) => p.id === appState.playerId);
      const maxStack = me ? me.stack : 0;
      if (appState.stagedSub + amt > maxStack) {
        showToast('Exceeds your available stack');
        return;
      }
      appState.stagedSub += amt;
      appState.stagedChips.push(i);
      SoundEngine.playChipTap();
      SoundEngine.haptic(8);
      renderStaging();
    });
    tray.appendChild(btn);
  });

  const customBtn = document.createElement('button');
  customBtn.type = 'button';
  customBtn.className = 'chip-btn chip-custom';
  customBtn.textContent = '123';
  customBtn.title = 'Custom Amount';
  customBtn.addEventListener('click', () => {
    appState.keypadStr = '';
    document.getElementById('keypad-display').textContent = '0';
    document.getElementById('modal-custom-amount').hidden = false;
  });
  tray.appendChild(customBtn);
}

function renderStaging() {
  document.getElementById('staged-amount').textContent = formatUnits(appState.stagedSub);
  const vis = document.getElementById('staged-chips-visual');
  vis.innerHTML = '';
  const colors = ['#2d6a4f', '#b83227', '#235789', '#5a3d7a', '#d4af37'];
  appState.stagedChips.slice(-8).forEach((cIdx) => {
    const dot = document.createElement('span');
    dot.className = 'staged-dot';
    dot.style.background = colors[cIdx] || '#d4af37';
    vis.appendChild(dot);
  });
}

function renderRummyPanel(room) {
  const scorecard = document.getElementById('rummy-scorecard');
  document.getElementById('rummy-round-label').textContent = `ROUND ${room.table.roundNumber || 1}`;
  const rRound = room.table.rummyRound || { winnerId: null, entries: {} };
  scorecard.innerHTML = '';

  room.players.forEach((p) => {
    const row = document.createElement('div');
    row.className = 'rummy-row';
    const isWin = rRound.winnerId === p.id;
    const entry = rRound.entries?.[p.id] || { type: 'drop', points: 0 };

    const winBtn = document.createElement('button');
    winBtn.type = 'button';
    winBtn.className = `rummy-win-btn ${isWin ? 'active' : ''}`;
    winBtn.textContent = isWin ? `★ ${p.name}` : p.name;
    winBtn.addEventListener('click', () => {
      const next = JSON.parse(JSON.stringify(appState.room));
      next.table.rummyRound = next.table.rummyRound || { winnerId: null, entries: {} };
      next.table.rummyRound.winnerId = p.id;
      next.version = (next.version || 0) + 1;
      SoundEngine.playChipTap();
      commitState(next);
    });

    const drops = document.createElement('div');
    drops.className = 'rummy-drop-btns';

    if (!isWin) {
      [
        { label: '20', pts: 20, type: 'drop' },
        { label: '40', pts: 40, type: 'mid' },
        { label: '80', pts: 80, type: 'full' },
      ].forEach((opt) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `rummy-drop-btn ${entry.points === opt.pts ? 'active' : ''}`;
        b.textContent = opt.label;
        b.addEventListener('click', () => {
          const next = JSON.parse(JSON.stringify(appState.room));
          next.table.rummyRound = next.table.rummyRound || { winnerId: null, entries: {} };
          next.table.rummyRound.entries = next.table.rummyRound.entries || {};
          next.table.rummyRound.entries[p.id] = { type: opt.type, points: opt.pts };
          next.version = (next.version || 0) + 1;
          SoundEngine.playChipTap();
          commitState(next);
        });
        drops.appendChild(b);
      });

      const cust = document.createElement('input');
      cust.type = 'number';
      cust.min = '0';
      cust.value = entry.points || 0;
      cust.style.width = '48px';
      cust.style.padding = '2px 4px';
      cust.style.fontSize = '0.7rem';
      cust.addEventListener('change', () => {
        const next = JSON.parse(JSON.stringify(appState.room));
        next.table.rummyRound = next.table.rummyRound || { winnerId: null, entries: {} };
        next.table.rummyRound.entries = next.table.rummyRound.entries || {};
        next.table.rummyRound.entries[p.id] = { type: 'custom', points: Math.max(0, Number(cust.value) || 0) };
        next.version = (next.version || 0) + 1;
        commitState(next);
      });
      drops.appendChild(cust);
    } else {
      const tag = document.createElement('span');
      tag.style.color = 'var(--emerald)';
      tag.style.fontWeight = '700';
      tag.textContent = 'WINNER';
      drops.appendChild(tag);
    }

    row.appendChild(winBtn);
    row.appendChild(drops);
    scorecard.appendChild(row);
  });
}

function renderAll() {
  renderSyncBadges();
  const room = appState.room;
  if (!room) {
    document.getElementById('view-lobby').hidden = false;
    document.getElementById('view-table').hidden = true;
    return;
  }

  document.getElementById('view-lobby').hidden = true;
  document.getElementById('view-table').hidden = false;

  document.getElementById('table-room-code').textContent = room.roomCode;
  document.getElementById('table-mode-badge').textContent = room.mode.toUpperCase();

  const isHost = room.hostId === appState.playerId;
  const undoBtn = document.getElementById('btn-undo');
  undoBtn.hidden = !isHost;
  undoBtn.disabled = !room.history || room.history.length === 0;

  document.getElementById('btn-mute').textContent = SoundEngine.isMuted() ? '🔇' : '🔊';

  renderSeats(room);

  const isRummy = room.mode === 'rummy';
  const isPoker = room.mode === 'poker';
  document.getElementById('center-pot-panel').hidden = isRummy;
  document.getElementById('center-rummy-panel').hidden = !isRummy;
  document.getElementById('staging-rail').hidden = isRummy;
  document.getElementById('chip-tray').hidden = isRummy;
  document.getElementById('poker-actions').hidden = !isPoker;
  document.getElementById('freeform-actions').hidden = room.mode !== 'freeform';
  document.getElementById('rummy-actions').hidden = !isRummy;

  if (isRummy) {
    renderRummyPanel(room);
    return;
  }

  document.getElementById('street-badge').textContent = isPoker
    ? (room.table.street || 'preflop').toUpperCase()
    : `ROUND ${room.table.roundNumber || 1}`;
  document.getElementById('pot-amount').textContent = formatUnits(room.table.pot || 0);

  const sidePotsEl = document.getElementById('side-pots-list');
  sidePotsEl.innerHTML = '';
  if (isPoker && Array.isArray(room.table.sidePots) && room.table.sidePots.length > 1) {
    room.table.sidePots.forEach((sp, idx) => {
      const pill = document.createElement('span');
      pill.className = 'side-pot-pill';
      pill.textContent = `${idx === 0 ? 'Main' : `Side ${idx}`}: ${formatUnits(sp.amount)}`;
      sidePotsEl.appendChild(pill);
    });
  }

  const hostPokerControls = document.getElementById('host-poker-controls');
  hostPokerControls.hidden = !(isPoker && isHost);

  const quickWinBtn = document.getElementById('btn-quick-win');
  if (isPoker && isHost && (room.table.pot || 0) > 0) {
    const contenders = room.players.filter((p) => p.status !== 'folded' && p.status !== 'out');
    if (contenders.length === 1) {
      quickWinBtn.hidden = false;
      quickWinBtn.textContent = `Award ${contenders[0].name} & Next`;
      quickWinBtn.dataset.winnerId = contenders[0].id;
    } else {
      quickWinBtn.hidden = true;
    }
  } else {
    quickWinBtn.hidden = true;
  }

  if (isPoker) {
    const me = room.players.find((p) => p.id === appState.playerId);
    const toCall = me ? Math.max(0, (room.table.currentHighBet || 0) - (me.currentBet || 0)) : 0;
    const callBtn = document.getElementById('btn-check-call');
    callBtn.textContent = toCall > 0 ? `Call ${formatUnits(Math.min(toCall, me?.stack || 0))}` : 'Check';
  }

  renderChipTray(room);
  renderStaging();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== AWARD / SHOWDOWN MODAL ====================
function awardSingleWinnerAndAdvance(winnerId) {
  const room = appState.room;
  const next = JSON.parse(JSON.stringify(room));
  const winner = next.players.find((p) => p.id === winnerId);
  if (!winner) return;

  winner.stack += next.table.pot || 0;
  next.table.pot = 0;
  next.table.sidePots = [];

  if (next.mode === 'poker') {
    next.players.forEach((p) => {
      p.currentBet = 0;
      p.totalHandBet = 0;
      p.status = p.stack > 0 ? 'active' : 'out';
    });

    const dealerIdx = nextActiveOrAllinIndex(next.players, next.table.dealerIndex);
    next.table.dealerIndex = dealerIdx;
    next.table.street = 'preflop';
    next.table.currentHighBet = 0;
    next.table.minRaise = next.config.bigBlind || next.config.baseUnit;
    next.table.roundNumber = (next.table.roundNumber || 1) + 1;

    const activeCount = next.players.filter((p) => p.status === 'active').length;
    if (activeCount >= 2) {
      const sbIdx = activeCount === 2 ? dealerIdx : nextEligibleSeatIndex(next.players, dealerIdx);
      const bbIdx = nextEligibleSeatIndex(next.players, sbIdx);
      const postBlind = (idx, amt) => {
        const p = next.players[idx];
        const paid = Math.min(p.stack, amt);
        p.stack -= paid;
        p.currentBet += paid;
        p.totalHandBet += paid;
        if (p.stack === 0) p.status = 'allin';
        next.table.pot += paid;
        if (p.currentBet > next.table.currentHighBet) next.table.currentHighBet = p.currentBet;
      };
      postBlind(sbIdx, next.config.smallBlind || 0);
      postBlind(bbIdx, next.config.bigBlind || 0);
      next.table.sidePots = computeSidePots(next.players);
      next.table.turnIndex = nextEligibleSeatIndex(next.players, bbIdx);
    } else {
      next.table.turnIndex = dealerIdx;
    }
  } else {
    next.players.forEach((p) => {
      p.currentBet = 0;
      p.totalHandBet = 0;
    });
    next.table.roundNumber = (next.table.roundNumber || 1) + 1;
  }

  pushHistoryAndBump(next);
  document.getElementById('modal-award').hidden = true;
  SoundEngine.playWin();
  SoundEngine.haptic([25, 40, 25]);
  commitState(next);
}

function openAwardModal() {
  const room = appState.room;
  const body = document.getElementById('award-body');
  body.innerHTML = '';

  const pots =
    room.mode === 'poker' && Array.isArray(room.table.sidePots) && room.table.sidePots.length > 0
      ? room.table.sidePots
      : [{ amount: room.table.pot, eligibleIds: room.players.map((p) => p.id) }];

  if (pots.length === 1) {
    const label = document.createElement('p');
    label.className = 'modal-desc';
    label.textContent =
      room.mode === 'poker'
        ? '1-Tap Winner (awards pot & deals next hand):'
        : '1-Tap Winner (awards pot & starts next round):';
    body.appendChild(label);

    const quickGrid = document.createElement('div');
    quickGrid.className = 'award-quick-grid';
    room.players
      .filter((p) => pots[0].eligibleIds.includes(p.id))
      .forEach((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn-quick-winner';
        b.textContent = p.name;
        b.addEventListener('click', () => awardSingleWinnerAndAdvance(p.id));
        quickGrid.appendChild(b);
      });
    body.appendChild(quickGrid);
  }

  const splitWrap = pots.length === 1 ? document.createElement('details') : document.createElement('div');
  if (pots.length === 1) {
    const sum = document.createElement('summary');
    sum.style.cursor = 'pointer';
    sum.style.fontSize = '0.82rem';
    sum.style.color = 'var(--muted)';
    sum.style.marginBottom = '8px';
    sum.textContent = 'Split pot between multiple winners...';
    splitWrap.appendChild(sum);
  }

  pots.forEach((pot, idx) => {
    const box = document.createElement('div');
    box.className = 'award-pot-box';
    const title = pots.length > 1 ? (idx === 0 ? 'Main Pot' : `Side Pot ${idx}`) : 'Split Pot';
    box.innerHTML = `<div class="award-pot-title">${title}: ${formatUnits(pot.amount)}</div>`;

    const list = document.createElement('div');
    list.className = 'award-players';
    room.players
      .filter((p) => pot.eligibleIds.includes(p.id))
      .forEach((p) => {
        const lbl = document.createElement('label');
        lbl.className = 'award-check';
        lbl.innerHTML = `<input type="checkbox" data-pot-idx="${idx}" value="${p.id}" /> <span>${escapeHtml(p.name)}</span>`;
        list.appendChild(lbl);
      });

    box.appendChild(list);
    splitWrap.appendChild(box);
  });
  body.appendChild(splitWrap);

  document.getElementById('modal-award').hidden = false;
}

function confirmAwardModal() {
  const room = appState.room;
  const pots =
    room.mode === 'poker' && Array.isArray(room.table.sidePots) && room.table.sidePots.length > 0
      ? room.table.sidePots
      : [{ amount: room.table.pot, eligibleIds: room.players.map((p) => p.id) }];

  const next = JSON.parse(JSON.stringify(room));
  let distributed = 0;

  for (let i = 0; i < pots.length; i++) {
    const checked = [...document.querySelectorAll(`#award-body input[data-pot-idx="${i}"]:checked`)].map(
      (el) => el.value
    );
    if (checked.length === 0) {
      showToast(`Select at least one winner for Pot ${i + 1}`);
      return;
    }

    const potAmt = pots[i].amount;
    const share = Math.floor(potAmt / checked.length);
    let rem = potAmt % checked.length;

    // Order winners clockwise left of dealer for deterministic odd-chip rule
    const n = next.players.length;
    const orderedWinners = [];
    for (let s = 1; s <= n; s++) {
      const idx = (next.table.dealerIndex + s) % n;
      if (checked.includes(next.players[idx].id)) {
        orderedWinners.push(next.players[idx]);
      }
    }

    orderedWinners.forEach((w) => {
      const extra = rem > 0 ? 1 : 0;
      if (rem > 0) rem--;
      w.stack += share + extra;
    });
    distributed += potAmt;
  }

  next.table.pot = Math.max(0, next.table.pot - distributed);
  next.table.sidePots = [];
  next.players.forEach((p) => {
    p.currentBet = 0;
    p.totalHandBet = 0;
  });

  pushHistoryAndBump(next);
  document.getElementById('modal-award').hidden = true;
  SoundEngine.playWin();
  SoundEngine.haptic([25, 40, 25]);
  commitState(next);
}

// ==================== SETTLEMENT MODAL ====================
function openSettlementModal() {
  const room = appState.room;
  const { balances, transfers } = solveSettlements(room.players);

  const unallocEl = document.getElementById('settle-unallocated');
  if ((room.table.pot || 0) > 0) {
    unallocEl.hidden = false;
    unallocEl.textContent = `Note: ${formatUnits(room.table.pot)} is still in the center pot and not yet awarded.`;
  } else {
    unallocEl.hidden = true;
  }

  const tbody = document.getElementById('settle-ledger-body');
  tbody.innerHTML = '';
  balances.forEach((b) => {
    const tr = document.createElement('tr');
    const netClass = b.net > 0 ? 'net-pos' : b.net < 0 ? 'net-neg' : '';
    const prefix = b.net > 0 ? '+' : '';
    tr.innerHTML = `
      <td>${escapeHtml(b.name)}</td>
      <td>${formatUnits(b.buyIn)}</td>
      <td>${formatUnits(b.stack)}</td>
      <td class="${netClass}">${prefix}${formatUnits(b.net)}</td>
    `;
    tbody.appendChild(tr);
  });

  const tList = document.getElementById('settle-transfers-list');
  tList.innerHTML = '';
  if (transfers.length === 0) {
    tList.innerHTML = '<li><span>All players are even!</span><strong>0</strong></li>';
  } else {
    transfers.forEach((t) => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${escapeHtml(t.from)} → ${escapeHtml(t.to)}</span><strong>${formatUnits(t.amount)}</strong>`;
      tList.appendChild(li);
    });
  }

  document.getElementById('modal-settlement').hidden = false;
}

// ==================== EVENT WIRING (BROWSER ONLY) ====================
function bindEvents() {
  appState.playerId = getOrCreatePlayerId();

  // Mode Segmented Control
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const mode = btn.dataset.mode;
      document.getElementById('create-mode').value = mode;
      document.getElementById('poker-blinds-row').hidden = mode !== 'poker';
    });
  });

  // Modal close buttons
  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.close;
      if (id) document.getElementById(id).hidden = true;
    });
  });

  // Auto-populate ?room=XXXX
  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get('room');
  if (urlRoom) {
    document.getElementById('join-code').value = urlRoom.toUpperCase().slice(0, 4);
  }

  // Firebase Settings
  document.getElementById('btn-open-settings').addEventListener('click', () => {
    const cfg = SyncAdapter.getSavedConfig();
    document.getElementById('fb-api-key').value = cfg.apiKey || '';
    document.getElementById('fb-auth-domain').value = cfg.authDomain || '';
    document.getElementById('fb-db-url').value = cfg.databaseURL || '';
    document.getElementById('fb-project-id').value = cfg.projectId || '';
    document.getElementById('fb-json').value = '';
    document.getElementById('modal-settings').hidden = false;
  });

  document.getElementById('fb-json').addEventListener('input', (e) => {
    try {
      const parsed = JSON.parse(e.target.value);
      if (parsed.apiKey) document.getElementById('fb-api-key').value = parsed.apiKey;
      if (parsed.authDomain) document.getElementById('fb-auth-domain').value = parsed.authDomain;
      if (parsed.databaseURL) document.getElementById('fb-db-url').value = parsed.databaseURL;
      if (parsed.projectId) document.getElementById('fb-project-id').value = parsed.projectId;
    } catch {
      // Wait for valid JSON
    }
  });

  document.getElementById('form-firebase').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cfg = {
      apiKey: document.getElementById('fb-api-key').value.trim(),
      authDomain: document.getElementById('fb-auth-domain').value.trim(),
      databaseURL: document.getElementById('fb-db-url').value.trim(),
      projectId: document.getElementById('fb-project-id').value.trim(),
    };
    const mode = await SyncAdapter.saveFirebaseConfig(cfg);
    document.getElementById('modal-settings').hidden = true;
    renderSyncBadges();
    showToast(mode === 'live' ? 'Connected to Firebase Live Sync' : 'Invalid config — using Local Mode');
  });

  document.getElementById('btn-fb-clear').addEventListener('click', async () => {
    await SyncAdapter.clearFirebaseConfig();
    document.getElementById('modal-settings').hidden = true;
    renderSyncBadges();
    showToast('Switched to Local Multi-Tab Mode');
  });

  // Create Table
  document.getElementById('form-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = document.getElementById('create-mode').value || 'poker';
    const startingStack = toSubUnits(document.getElementById('create-stack').value);
    const baseUnit = Math.max(1, toSubUnits(document.getElementById('create-unit').value));
    const smallBlind = toSubUnits(document.getElementById('create-sb').value);
    const bigBlind = toSubUnits(document.getElementById('create-bb').value);
    const hostName = document.getElementById('create-name').value.trim() || 'Host';

    if (startingStack <= 0) {
      showToast('Starting stack must be greater than 0');
      return;
    }

    const roomCode = generateRoomCode();
    const initialState = {
      roomCode,
      mode,
      hostId: appState.playerId,
      version: 1,
      updatedAt: Date.now(),
      config: {
        startingStack,
        baseUnit,
        smallBlind,
        bigBlind,
        rummyPointValue: baseUnit,
      },
      players: [
        {
          id: appState.playerId,
          name: hostName,
          seatIndex: 0,
          stack: startingStack,
          totalBuyIn: startingStack,
          currentBet: 0,
          totalHandBet: 0,
          status: 'active',
          connected: true,
          lastSeen: Date.now(),
        },
      ],
      table: {
        pot: 0,
        sidePots: [],
        dealerIndex: 0,
        turnIndex: 0,
        street: 'preflop',
        minRaise: bigBlind || baseUnit,
        currentHighBet: 0,
        roundNumber: 1,
        rummyRound: { winnerId: null, entries: {} },
      },
      history: [],
    };

    await SyncAdapter.createRoom(roomCode, initialState);
    SyncAdapter.subscribe(roomCode, (incoming) => {
      appState.room = incoming;
      renderAll();
    });
    appState.room = initialState;
    requestWakeLock();
    renderAll();
  });

  // Join Table
  document.getElementById('form-join').addEventListener('submit', async (e) => {
    e.preventDefault();
    const roomCode = document.getElementById('join-code').value.trim().toUpperCase();
    const playerName = document.getElementById('join-name').value.trim() || 'Player';
    if (roomCode.length !== 4) {
      showToast('Enter a 4-letter Room Code');
      return;
    }

    try {
      const state = await SyncAdapter.joinRoom(
        roomCode,
        (incoming) => {
          appState.room = incoming;
          renderAll();
        },
        appState.playerId
      );

      const exists = state.players.some((p) => p.id === appState.playerId);
      if (!exists) {
        const next = JSON.parse(JSON.stringify(state));
        next.players.push({
          id: appState.playerId,
          name: playerName,
          seatIndex: next.players.length,
          stack: next.config.startingStack,
          totalBuyIn: next.config.startingStack,
          currentBet: 0,
          totalHandBet: 0,
          status: 'active',
          connected: true,
          lastSeen: Date.now(),
        });
        next.version = (next.version || 0) + 1;
        next.updatedAt = Date.now();
        appState.room = next;
        await SyncAdapter.pushState(roomCode, next);
      } else {
        appState.room = state;
      }

      requestWakeLock();
      renderAll();
    } catch (err) {
      showToast(err.message || 'Unable to join room');
    }
  });

  // Topbar Controls
  document.getElementById('btn-mute').addEventListener('click', () => {
    SoundEngine.toggleMute();
    renderAll();
  });

  document.getElementById('btn-undo').addEventListener('click', () => {
    const room = appState.room;
    if (!room || !room.history || room.history.length === 0) return;
    const next = JSON.parse(JSON.stringify(room));
    const snap = next.history.pop();
    next.config = snap.config;
    next.players = snap.players;
    next.table = snap.table;
    next.version = (room.version || 0) + 1;
    next.updatedAt = Date.now();
    SoundEngine.playUndo();
    commitState(next);
  });

  document.getElementById('btn-leave').addEventListener('click', () => {
    SyncAdapter.disconnect();
    appState.room = null;
    appState.stagedSub = 0;
    appState.stagedChips = [];
    renderAll();
  });

  // QR Invite Modal
  document.getElementById('btn-room-pill').addEventListener('click', () => {
    const code = appState.room?.roomCode;
    if (!code) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${code}`;
    document.getElementById('invite-room-code').textContent = code;
    document.getElementById('invite-url-text').textContent = url;
    renderQRToCanvas(document.getElementById('qr-canvas'), url);
    document.getElementById('modal-invite').hidden = false;
  });

  document.getElementById('btn-copy-invite').addEventListener('click', async () => {
    const url = document.getElementById('invite-url-text').textContent;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Invite link copied!');
    } catch {
      showToast('Copy failed — share code manually');
    }
  });

  // Rebuy Modal
  document.getElementById('btn-rebuy').addEventListener('click', () => {
    const sel = document.getElementById('rebuy-player');
    sel.innerHTML = '';
    appState.room.players.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === appState.playerId) opt.selected = true;
      sel.appendChild(opt);
    });
    document.getElementById('rebuy-amount').value = fromSubUnits(appState.room.config.startingStack);
    document.getElementById('modal-rebuy').hidden = false;
  });

  document.getElementById('form-rebuy').addEventListener('submit', (e) => {
    e.preventDefault();
    const pid = document.getElementById('rebuy-player').value;
    const amt = toSubUnits(document.getElementById('rebuy-amount').value);
    if (amt <= 0) return;

    const next = JSON.parse(JSON.stringify(appState.room));
    const target = next.players.find((p) => p.id === pid);
    if (!target) return;
    target.stack += amt;
    target.totalBuyIn += amt;
    if (target.status === 'out') target.status = 'active';
    pushHistoryAndBump(next);
    document.getElementById('modal-rebuy').hidden = true;
    SoundEngine.playChipToss(3);
    commitState(next);
  });

  // Settlement
  document.getElementById('btn-settle').addEventListener('click', openSettlementModal);
  document.getElementById('btn-copy-settlement').addEventListener('click', async () => {
    const { transfers } = solveSettlements(appState.room.players);
    const lines = transfers.map((t) => `${t.from} -> ${t.to}: ${formatUnits(t.amount)}`);
    const text = lines.length ? `Chip Table (${appState.room.roomCode}) Settlement:\n${lines.join('\n')}` : 'All even!';
    try {
      await navigator.clipboard.writeText(text);
      showToast('Settlement copied!');
    } catch {
      showToast('Unable to copy');
    }
  });

  // Staging Rail: Clear, Toss Button, and Swipe-Up Gesture
  document.getElementById('btn-clear-stage').addEventListener('click', () => {
    appState.stagedSub = 0;
    appState.stagedChips = [];
    renderStaging();
  });

  const executeToss = () => {
    if (appState.stagedSub <= 0) return;
    if (appState.room.mode === 'poker') handlePokerBet(appState.stagedSub);
    else if (appState.room.mode === 'freeform') handleFreeformToss(appState.stagedSub);
  };

  document.getElementById('btn-toss-stage').addEventListener('click', executeToss);

  const dragPill = document.getElementById('staging-drag-pill');
  let dragStartY = 0;
  let dragStartTime = 0;
  let dragging = false;

  dragPill.addEventListener('pointerdown', (e) => {
    if (appState.stagedSub <= 0) return;
    dragging = true;
    dragStartY = e.clientY;
    dragStartTime = performance.now();
    dragPill.setPointerCapture(e.pointerId);
    dragPill.style.transition = 'none';
  });

  dragPill.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = Math.min(0, Math.max(-72, e.clientY - dragStartY));
    dragPill.style.transform = `translate3d(0, ${dy}px, 0)`;
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    dragPill.style.transition = 'transform 0.16s ease-out';
    dragPill.style.transform = 'translate3d(0, 0, 0)';
    const dy = e.clientY - dragStartY;
    const dt = Math.max(1, performance.now() - dragStartTime);
    const velocity = -dy / dt;
    if (dy <= -38 || velocity >= 0.45) {
      executeToss();
    }
  };
  dragPill.addEventListener('pointerup', endDrag);
  dragPill.addEventListener('pointercancel', endDrag);

  // Custom Amount Keypad
  document.getElementById('keypad-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('.kp-btn');
    if (!btn) return;
    const k = btn.dataset.kp;
    if (k === 'DEL') appState.keypadStr = appState.keypadStr.slice(0, -1);
    else if (k === '.' && !appState.keypadStr.includes('.')) appState.keypadStr += appState.keypadStr ? '.' : '0.';
    else if (k !== '.') appState.keypadStr += k;
    document.getElementById('keypad-display').textContent = appState.keypadStr || '0';
  });

  document.getElementById('btn-kp-clear').addEventListener('click', () => {
    appState.keypadStr = '';
    document.getElementById('keypad-display').textContent = '0';
  });

  document.getElementById('btn-kp-stage').addEventListener('click', () => {
    const amt = toSubUnits(appState.keypadStr);
    const me = appState.room.players.find((p) => p.id === appState.playerId);
    if (amt <= 0) return;
    if (me && amt > me.stack) {
      showToast('Exceeds your stack');
      return;
    }
    appState.stagedSub = amt;
    appState.stagedChips = [4];
    document.getElementById('modal-custom-amount').hidden = true;
    SoundEngine.playChipTap();
    renderStaging();
  });

  // Poker Actions
  document.getElementById('btn-check-call').addEventListener('click', handlePokerCheckOrCall);
  document.getElementById('btn-all-in').addEventListener('click', () => {
    const me = appState.room.players.find((p) => p.id === appState.playerId);
    if (!me || me.stack <= 0) return;
    handlePokerBet(me.stack, true);
  });

  // Hold-to-Fold (600ms press-and-hold)
  const foldBtn = document.getElementById('btn-hold-fold');
  const foldFill = document.getElementById('fold-fill');
  let foldTimer = null;
  let foldRaf = null;
  let foldStart = 0;

  const cancelFold = () => {
    if (foldTimer) clearTimeout(foldTimer);
    if (foldRaf) cancelAnimationFrame(foldRaf);
    foldTimer = null;
    foldRaf = null;
    foldFill.style.transform = 'scaleX(0)';
  };

  foldBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    foldStart = performance.now();
    const tick = () => {
      const p = Math.min(1, (performance.now() - foldStart) / 600);
      foldFill.style.transform = `scaleX(${p})`;
      if (p < 1) foldRaf = requestAnimationFrame(tick);
    };
    foldRaf = requestAnimationFrame(tick);
    foldTimer = setTimeout(() => {
      cancelFold();
      handlePokerFold();
    }, 600);
  });
  foldBtn.addEventListener('pointerup', cancelFold);
  foldBtn.addEventListener('pointerleave', cancelFold);
  foldBtn.addEventListener('pointercancel', cancelFold);

  // Host Poker Controls
  document.getElementById('btn-quick-win').addEventListener('click', (e) => {
    const wid = e.currentTarget.dataset.winnerId;
    if (wid) awardSingleWinnerAndAdvance(wid);
  });
  document.getElementById('btn-next-street').addEventListener('click', handleNextStreet);
  document.getElementById('btn-award-pot').addEventListener('click', openAwardModal);
  document.getElementById('btn-next-hand').addEventListener('click', handleNextHand);
  document.getElementById('btn-confirm-award').addEventListener('click', confirmAwardModal);

  // Free-Form Controls
  document.getElementById('btn-ff-award').addEventListener('click', openAwardModal);
  document.getElementById('btn-ff-take').addEventListener('click', () => {
    document.getElementById('take-pot-max').textContent = formatUnits(appState.room.table.pot || 0);
    document.getElementById('take-amount').value = '';
    document.getElementById('modal-take').hidden = false;
  });

  document.getElementById('form-take').addEventListener('submit', (e) => {
    e.preventDefault();
    const amt = toSubUnits(document.getElementById('take-amount').value);
    const pot = appState.room.table.pot || 0;
    if (amt <= 0 || amt > pot) {
      showToast('Amount must be between 0 and Pot total');
      return;
    }
    const next = JSON.parse(JSON.stringify(appState.room));
    const me = next.players.find((p) => p.id === appState.playerId);
    if (!me) return;
    next.table.pot -= amt;
    me.stack += amt;
    pushHistoryAndBump(next);
    document.getElementById('modal-take').hidden = true;
    SoundEngine.playChipTap();
    commitState(next);
  });

  // Rummy Commit Round
  document.getElementById('btn-rummy-commit').addEventListener('click', () => {
    try {
      const next = applyRummyRound(appState.room, appState.room.table.rummyRound);
      pushHistoryAndBump(next);
      SoundEngine.playWin();
      SoundEngine.haptic([20, 30, 20]);
      commitState(next);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Re-acquire Wake Lock on visibility change
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && appState.room) {
      requestWakeLock();
    }
  });
}

if (typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', async () => {
    await SyncAdapter.init();
    bindEvents();
    renderAll();
  });
}
