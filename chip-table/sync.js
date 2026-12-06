const FIREBASE_CONFIG_KEY = 'chip_table_firebase_config';
const LOCAL_ROOM_PREFIX = 'chip_table_room_';
const CHANNEL_PREFIX = 'chip_table_sync_';
const FIREBASE_TIMEOUT_MS = 5000;

const FIREBASE_APP_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
const FIREBASE_DB_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

// Optional default config for zero-setup GitHub Pages deployments
export const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDh2_iJjGYKFgXjwjwJ5eZF5Gt5NE_-IDA',
  authDomain: 'chip-sim-f1ee3.firebaseapp.com',
  databaseURL: 'https://chip-sim-f1ee3-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'chip-sim-f1ee3',
  storageBucket: 'chip-sim-f1ee3.firebasestorage.app',
  messagingSenderId: '674363170487',
  appId: '1:674363170487:web:d2854f1dd3f029d1f9b732',
  measurementId: 'G-ZGZY6HX47V',
};

class SyncAdapterImpl {
  constructor() {
    this.mode = 'local'; // 'local' | 'live'
    this.fbApp = null;
    this.fbDb = null;
    this.fbMod = null;
    this.activeRoom = null;
    this.listener = null;
    this.channel = null;
    this.storageHandler = null;
    this.fbUnsub = null;
    this.lastVersion = -1;
  }

  getSavedConfig() {
    try {
      if (typeof localStorage === 'undefined') return { ...DEFAULT_FIREBASE_CONFIG };
      const raw = localStorage.getItem(FIREBASE_CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // Ignore malformed stored config
    }
    return { ...DEFAULT_FIREBASE_CONFIG };
  }

  _hasValidConfig(cfg) {
    return Boolean(cfg && typeof cfg.databaseURL === 'string' && cfg.databaseURL.trim().startsWith('http'));
  }

  getMode() {
    return this.mode;
  }

  async init() {
    const cfg = this.getSavedConfig();
    if (!this._hasValidConfig(cfg)) {
      this.mode = 'local';
      this.fbApp = null;
      this.fbDb = null;
      return 'local';
    }

    try {
      const initPromise = (async () => {
        const appMod = await import(FIREBASE_APP_URL);
        const dbMod = await import(FIREBASE_DB_URL);
        const appName = `chip_table_${Date.now()}`;
        const app = appMod.initializeApp(cfg, appName);
        const db = dbMod.getDatabase(app);
        this.fbApp = app;
        this.fbDb = db;
        this.fbMod = dbMod;
        this.mode = 'live';
        return 'live';
      })();

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Firebase init timeout')), FIREBASE_TIMEOUT_MS)
      );

      return await Promise.race([initPromise, timeoutPromise]);
    } catch (err) {
      console.warn('[SyncAdapter] Falling back to Local mode:', err?.message || err);
      this.mode = 'local';
      this.fbApp = null;
      this.fbDb = null;
      return 'local';
    }
  }

  async saveFirebaseConfig(cfg) {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FIREBASE_CONFIG_KEY, JSON.stringify(cfg));
    }
    return this.init();
  }

  async clearFirebaseConfig() {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FIREBASE_CONFIG_KEY);
    }
    this.fbApp = null;
    this.fbDb = null;
    this.mode = 'local';
    return 'local';
  }

  _readLocalRoom(roomCode) {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(LOCAL_ROOM_PREFIX + roomCode);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  _writeLocalRoom(roomCode, state) {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_ROOM_PREFIX + roomCode, JSON.stringify(state));
    }
    if (this.channel) {
      this.channel.postMessage({ type: 'state', roomCode, state });
    }
  }

  _emitIfNewer(state) {
    if (!state || typeof state !== 'object') return;
    const ver = typeof state.version === 'number' ? state.version : 0;
    if (ver >= this.lastVersion) {
      this.lastVersion = ver;
      if (this.listener) this.listener(state);
    }
  }

  async createRoom(roomCode, initialState) {
    this.disconnect();
    this.activeRoom = roomCode;
    this.lastVersion = initialState.version ?? 1;

    if (this.mode === 'live' && this.fbDb && this.fbMod) {
      try {
        const roomRef = this.fbMod.ref(this.fbDb, `rooms/${roomCode}`);
        await Promise.race([
          this.fbMod.set(roomRef, initialState),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Firebase write timeout')), FIREBASE_TIMEOUT_MS)),
        ]);
        return initialState;
      } catch (err) {
        console.warn('[SyncAdapter] Firebase createRoom failed, falling back to Local:', err?.message || err);
        this.mode = 'local';
      }
    }

    this._openLocalChannel(roomCode);
    this._writeLocalRoom(roomCode, initialState);
    return initialState;
  }

  _openLocalChannel(roomCode) {
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_PREFIX + roomCode);
      this.channel.onmessage = (ev) => {
        if (ev?.data?.type === 'state' && ev.data.roomCode === roomCode) {
          this._emitIfNewer(ev.data.state);
        }
      };
    }

    if (typeof window !== 'undefined') {
      this.storageHandler = (ev) => {
        if (ev.key === LOCAL_ROOM_PREFIX + roomCode && ev.newValue) {
          try {
            this._emitIfNewer(JSON.parse(ev.newValue));
          } catch {
            // Ignore malformed storage payload
          }
        }
      };
      window.addEventListener('storage', this.storageHandler);
    }
  }

  async joinRoom(roomCode, onStateUpdate, playerId = null) {
    this.disconnect();
    this.activeRoom = roomCode;
    this.listener = onStateUpdate;
    this.lastVersion = -1;

    if (this.mode === 'live' && this.fbDb && this.fbMod) {
      try {
        const roomRef = this.fbMod.ref(this.fbDb, `rooms/${roomCode}`);
        const snap = await Promise.race([
          this.fbMod.get(roomRef),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Firebase read timeout')), FIREBASE_TIMEOUT_MS)),
        ]);
        if (!snap.exists()) {
          throw new Error(`Room ${roomCode} not found`);
        }

        const initial = snap.val();
        this._emitIfNewer(initial);

        if (playerId && Array.isArray(initial?.players)) {
          const idx = initial.players.findIndex((p) => p.id === playerId);
          if (idx >= 0) {
            const connRef = this.fbMod.ref(this.fbDb, `rooms/${roomCode}/players/${idx}/connected`);
            this.fbMod.set(connRef, true).catch(() => {});
            this.fbMod.onDisconnect(connRef).set(false).catch(() => {});
          }
        }

        this.fbUnsub = this.fbMod.onValue(roomRef, (snapshot) => {
          if (snapshot.exists()) {
            this._emitIfNewer(snapshot.val());
          }
        });
        return initial;
      } catch (err) {
        if (err?.message?.includes('not found')) throw err;
        console.warn('[SyncAdapter] Firebase joinRoom failed, falling back to Local:', err?.message || err);
        this.mode = 'local';
      }
    }

    this._openLocalChannel(roomCode);
    const localState = this._readLocalRoom(roomCode);
    if (!localState) {
      this.disconnect();
      throw new Error(`Room ${roomCode} not found in local storage`);
    }
    this._emitIfNewer(localState);
    return localState;
  }

  subscribe(roomCode, onStateUpdate) {
    this.activeRoom = roomCode;
    this.listener = onStateUpdate;

    if (this.mode === 'live' && this.fbDb && this.fbMod) {
      if (this.fbUnsub) this.fbUnsub();
      const roomRef = this.fbMod.ref(this.fbDb, `rooms/${roomCode}`);
      this.fbUnsub = this.fbMod.onValue(roomRef, (snapshot) => {
        if (snapshot.exists()) {
          this._emitIfNewer(snapshot.val());
        }
      });
      return;
    }

    if (!this.channel) {
      this._openLocalChannel(roomCode);
    }
  }

  async pushState(roomCode, nextState) {
    const version = typeof nextState.version === 'number' ? nextState.version : 1;
    this.lastVersion = Math.max(this.lastVersion, version);

    if (this.mode === 'live' && this.fbDb && this.fbMod) {
      try {
        const roomRef = this.fbMod.ref(this.fbDb, `rooms/${roomCode}`);
        await this.fbMod.runTransaction(roomRef, (current) => {
          if (current && typeof current.version === 'number' && current.version >= version) {
            return; // Abort stale write
          }
          return nextState;
        });
        return;
      } catch (err) {
        console.warn('[SyncAdapter] Firebase pushState error, writing locally:', err?.message || err);
      }
    }

    this._writeLocalRoom(roomCode, nextState);
  }

  disconnect() {
    if (this.fbUnsub) {
      try {
        this.fbUnsub();
      } catch {
        // Ignore
      }
      this.fbUnsub = null;
    }
    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        // Ignore
      }
      this.channel = null;
    }
    if (this.storageHandler && typeof window !== 'undefined') {
      window.removeEventListener('storage', this.storageHandler);
      this.storageHandler = null;
    }
    this.listener = null;
    this.activeRoom = null;
    this.lastVersion = -1;
  }
}

export const SyncAdapter = new SyncAdapterImpl();
