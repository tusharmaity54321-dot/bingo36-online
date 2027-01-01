/**
 * ============================================================================
 * BINGO 36 — Offline Local Network Multiplayer Game (Server + Web Client)
 * ============================================================================
 * - 100% Zero external dependencies (uses only Node.js built-in modules:
 *   http, crypto, os). No npm install or internet connection required.
 * - Native RFC 6455 WebSocket server for real-time 2–10 player synchronization.
 * - Serves a mobile-first, classic blue & white 6×6 Bingo web app with
 *   offline Web Audio API sound effects and PWA installability.
 *
 * Run with:
 *   node bingo36-server.js
 * Optional custom port:
 *   PORT=8080 node bingo36-server.js
 * ============================================================================
 */

const http = require('http');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 10;
const BOARD_SIZE = 6;
const TOTAL_CELLS = 36;

// ============================================================================
// 1. GAME LOGIC & ROOM STATE MANAGEMENT
// ============================================================================

/**
 * Active rooms keyed by 4-character uppercase room code.
 * Room structure:
 * {
 *   code: string,
 *   hostId: string,
 *   status: 'LOBBY' | 'PLAYING' | 'FINISHED',
 *   round: number,
 *   winner: null | {
 *     id: string,
 *     name: string,
 *     pattern: string,
 *     winningCells: number[],
 *     board: number[],
 *     marked: boolean[]
 *   },
 *   players: Map<string, {
 *     id: string,
 *     name: string,
 *     connected: boolean,
 *     ws: WebSocketClient | null,
 *     board: number[],
 *     marked: boolean[]
 *   }>
 * }
 */
const rooms = new Map();

/**
 * Generate a unique 4-character room code (omits ambiguous characters O/0/I/1).
 */
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[crypto.randomInt(0, chars.length)];
    }
  } while (rooms.has(code));
  return code;
}

/**
 * Create a randomly shuffled 6x6 board containing numbers 1..36 exactly once.
 * Uses cryptographically fair Fisher-Yates shuffle.
 */
function generateShuffledBoard() {
  const nums = Array.from({ length: TOTAL_CELLS }, (_, i) => i + 1);
  for (let i = nums.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = nums[i];
    nums[i] = nums[j];
    nums[j] = tmp;
  }
  return nums;
}

/**
 * Evaluate all five winning patterns on a 6x6 boolean marked array.
 * Checks compound patterns (Perpendicular, Parallel) before single-line
 * patterns so simultaneous completions are accurately credited.
 *
 * Returns null if no winning pattern is complete, otherwise:
 * { pattern: string, winningCells: number[] }
 */
function getLines() {
  const lines = [];
  for (let a = 0; a < 6; a++) {
    lines.push([0, 1, 2, 3, 4, 5].map((b) => a * 6 + b)); // row
    lines.push([0, 1, 2, 3, 4, 5].map((b) => b * 6 + a)); // column
  }
  lines.push([0, 7, 14, 21, 28, 35], [5, 10, 15, 20, 25, 30]); // diagonals
  return lines;
}

function completedLines(marked) {
  return getLines().filter((line) => line.every((i) => marked[i]));
}

// Win rule: any 5 complete lines (rows, columns, diagonals)
function detectWinningPattern(marked) {
  if (!Array.isArray(marked) || marked.length !== TOTAL_CELLS) return null;
  const done = completedLines(marked);
  if (done.length < 5) return null;
  return { pattern: '5 Lines', winningCells: Array.from(new Set(done.flat())) };
}

// Next connected player after the given one, in joining order
function nextTurn(room, fromId) {
  const ids = Array.from(room.players.keys());
  const start = ids.indexOf(fromId);
  for (let step = 1; step <= ids.length; step++) {
    const id = ids[(start + step) % ids.length];
    if (id !== fromId && room.players.get(id).connected) return id;
  }
  return fromId;
}

function setTurn(room, id) {
  room.turnId = id;
  room.turnAt = Date.now();
}

// Apply the chosen number to every board, then check for a winner
function playNumber(room, picker, number) {
  const all = Array.from(room.players.values());
  for (const p of all) p.marked[p.board.indexOf(number)] = true;

  const payload = { type: 'number_picked', name: picker.name, number };
  for (const p of all) {
    if (p.id !== picker.id && p.connected && p.ws) p.ws.sendJSON(payload);
  }

  const winners = all.filter((p) => detectWinningPattern(p.marked));
  if (winners.length) {
    // The player who chose the number wins a tie
    const list = winners.includes(picker) ? [picker] : winners;
    const first = list[0];
    const win = detectWinningPattern(first.marked);
    room.status = 'FINISHED';
    room.winner = {
      id: first.id, name: list.map((p) => p.name).join(' & '),
      pattern: win.pattern, winningCells: win.winningCells,
      board: [...first.board], marked: [...first.marked]
    };
    broadcastRoomState(room);
    broadcastToRoom(room, { type: 'bingo_winner', winner: room.winner });
    return;
  }

  setTurn(room, nextTurn(room, picker.id));
  broadcastRoomState(room);
}

/**
 * Build a sanitized public summary of all players in a room.
 */
function getPublicPlayers(room) {
  const list = [];
  for (const player of room.players.values()) {
    const markedCount = player.marked.reduce((acc, v) => acc + (v ? 1 : 0), 0);
    list.push({
      id: player.id,
      name: player.name,
      connected: player.connected,
      isHost: player.id === room.hostId,
      isBot: Boolean(player.isBot),
      markedCount
    });
  }
  return list;
}

/**
 * Send a personalized room state snapshot to a single player.
 */
function sendRoomStateToPlayer(room, player) {
  if (!player.ws || !player.connected) return;
  player.ws.sendJSON({
    type: 'room_state',
    room: {
      code: room.code,
      hostId: room.hostId,
      status: room.status,
      turnId: room.turnId,
      turnName: room.players.has(room.turnId) ? room.players.get(room.turnId).name : '',
      round: room.round,
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      players: getPublicPlayers(room),
      winner: room.winner
    },
    me: {
      id: player.id,
      name: player.name,
      board: player.board,
      marked: player.marked,
      ready: Boolean(player.ready),
      lines: completedLines(player.marked).length
    }
  });
}

/**
 * Broadcast updated room state to all connected players in the room.
 */
function broadcastRoomState(room) {
  // Begin play once every online player has set a board
  if (room.status === 'SETUP') {
    const online = Array.from(room.players.values()).filter((p) => p.connected);
    if (room.players.size < MIN_PLAYERS) {
      room.status = 'LOBBY';
    } else if (online.some((p) => !p.isBot) && online.every((p) => p.ready)) {
      room.status = 'PLAYING';
      setTurn(room, online[(room.round - 1) % online.length].id);
    }
  }
  // Never leave the turn with a missing or offline player
  const holder = room.players.get(room.turnId);
  if (room.status === 'PLAYING' && (!holder || !holder.connected)) {
    setTurn(room, nextTurn(room, room.turnId));
  }
  for (const player of room.players.values()) {
    if (player.connected && player.ws) {
      sendRoomStateToPlayer(room, player);
    }
  }
}

/**
 * Broadcast an arbitrary JSON message to every connected player in a room.
 */
function broadcastToRoom(room, payload) {
  for (const player of room.players.values()) {
    if (player.connected && player.ws) {
      player.ws.sendJSON(payload);
    }
  }
}

/**
 * Promote another connected player to host if the current host left/disconnected.
 * Deletes the room if no connected players remain.
 */
function reconcileHostAndCleanup(room) {
  const connectedPlayers = Array.from(room.players.values()).filter((p) => p.connected && !p.isBot);

  if (connectedPlayers.length === 0) {
    // Keep room briefly or clean up if completely empty
    if (Array.from(room.players.values()).every((p) => p.isBot)) {
      rooms.delete(room.code);
    }
    return;
  }

  const currentHost = room.players.get(room.hostId);
  if (!currentHost || !currentHost.connected) {
    room.hostId = connectedPlayers[0].id;
  }
}

/**
 * Sanitize and validate a player display name.
 */
function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, 18);
}

/**
 * Start a brand new match inside a room (shuffles fresh 1..36 boards for all).
 */
function startNewMatch(room) {
  const connectedCount = Array.from(room.players.values()).filter((p) => p.connected).length;
  if (connectedCount < MIN_PLAYERS) {
    return { ok: false, error: `At least ${MIN_PLAYERS} connected players are required to start.` };
  }

  room.status = 'SETUP';
  room.round += 1;
  room.winner = null;

  for (const player of room.players.values()) {
    player.board = generateShuffledBoard(); // used if the player goes offline
    player.marked = new Array(TOTAL_CELLS).fill(false);
    player.ready = Boolean(player.isBot);
  }

  broadcastRoomState(room);
  broadcastToRoom(room, { type: 'match_started', round: room.round });
  return { ok: true };
}

// ============================================================================
// 2. NATIVE RFC 6455 WEBSOCKET IMPLEMENTATION (ZERO EXTERNAL LIBRARIES)
// ============================================================================

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WebSocketClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.isAlive = true;
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.playerId = null;
    this.roomCode = null;

    this.onMessage = null;
    this.onClose = null;

    socket.on('data', (chunk) => this._handleData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  /**
   * Send a UTF-8 text frame or control frame (pong/ping/close).
   */
  sendFrame(payloadBuf, opcode = 0x1) {
    if (this.closed || this.socket.destroyed) return;
    const len = payloadBuf.length;
    let header;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }

    try {
      this.socket.write(Buffer.concat([header, payloadBuf]));
    } catch (_) {
      this._handleClose();
    }
  }

  sendJSON(obj) {
    const str = JSON.stringify(obj);
    this.sendFrame(Buffer.from(str, 'utf8'), 0x1);
  }

  ping() {
    this.sendFrame(Buffer.alloc(0), 0x9);
  }

  close() {
    if (this.closed) return;
    this.sendFrame(Buffer.alloc(0), 0x8);
    this.socket.end();
    this._handleClose();
  }

  _handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const byte1 = this.buffer[0];
      const byte2 = this.buffer[1];

      const fin = (byte1 & 0x80) !== 0;
      const opcode = byte1 & 0x0f;
      const masked = (byte2 & 0x80) !== 0;
      let payloadLen = byte2 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      // Guard against oversized payloads (max 64KB per message)
      if (payloadLen > 65536) {
        this.close();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) {
        return; // Wait for more TCP bytes
      }

      let maskingKey = null;
      if (masked) {
        maskingKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskingKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskingKey[i % 4];
        }
      }

      // Handle control opcodes
      if (opcode === 0x8) {
        // Close
        this.close();
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        this.isAlive = true;
        this.sendFrame(payload, 0xA);
        continue;
      } else if (opcode === 0xA) {
        // Pong
        this.isAlive = true;
        continue;
      }

      // Handle text & fragmented frames
      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) {
          this.fragmentOpcode = 0x1;
          this.fragmentChunks = [payload];
        } else if (this.fragmentOpcode === 0x1) {
          this.fragmentChunks.push(payload);
        }

        if (fin && this.fragmentOpcode === 0x1) {
          const fullText = Buffer.concat(this.fragmentChunks).toString('utf8');
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          this.isAlive = true;
          if (typeof this.onMessage === 'function') {
            this.onMessage(fullText);
          }
        }
      }
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    if (typeof this.onClose === 'function') {
      this.onClose();
    }
  }
}

const activeClients = new Set();

// Periodic heartbeat to drop stale mobile connections cleanly
setInterval(() => {
  for (const client of activeClients) {
    if (!client.isAlive) {
      client.socket.destroy();
      client._handleClose();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 20000);

// ============================================================================
// 3. WEBSOCKET MESSAGE HANDLER
// ============================================================================

// Robot waits this long (ms) before choosing on its turn
const BOT_DELAY_MS = 1500;

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.status !== 'PLAYING') continue;
    const bot = room.players.get(room.turnId);
    if (!bot || !bot.isBot || Date.now() - room.turnAt < BOT_DELAY_MS) continue;
    if (!Array.from(room.players.values()).some((p) => !p.isBot && p.connected)) continue;

    // Prefer numbers that sit on the robot's most filled lines
    const score = new Array(TOTAL_CELLS).fill(0);
    for (const line of getLines()) {
      const filled = line.filter((i) => bot.marked[i]).length;
      for (const i of line) score[i] += filled * filled + 1;
    }
    let best = -1;
    for (let i = 0; i < TOTAL_CELLS; i++) {
      if (!bot.marked[i] && (best < 0 || score[i] > score[best])) best = i;
    }
    if (best >= 0) playNumber(room, bot, bot.board[best]);
  }
}, 500);

function handleClientMessage(client, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch (_) {
    client.sendJSON({ type: 'error', message: 'Invalid message format.' });
    return;
  }

  const { type } = msg;

  // --- CREATE ROOM ---
  if (type === 'create_room') {
    const name = sanitizeName(msg.name);
    if (!name) {
      client.sendJSON({ type: 'error', message: 'Please enter a valid player name.' });
      return;
    }

    leaveCurrentRoom(client, true);

    const code = generateRoomCode();
    const playerId = crypto.randomUUID();
    const player = {
      id: playerId,
      name,
      connected: true,
      ws: client,
      board: generateShuffledBoard(),
      marked: new Array(TOTAL_CELLS).fill(false)
    };

    const room = {
      code,
      hostId: playerId,
      status: 'LOBBY',
      round: 0,
      winner: null,
      players: new Map([[playerId, player]])
    };

    rooms.set(code, room);
    client.playerId = playerId;
    client.roomCode = code;

    sendRoomStateToPlayer(room, player);
    return;
  }

  // --- JOIN ROOM ---
  if (type === 'join_room') {
    const name = sanitizeName(msg.name);
    const code = typeof msg.roomCode === 'string' ? msg.roomCode.trim().toUpperCase() : '';
    const requestedPlayerId = typeof msg.playerId === 'string' ? msg.playerId.trim() : '';

    if (!name) {
      client.sendJSON({ type: 'error', message: 'Please enter a valid player name.' });
      return;
    }
    if (!code || code.length !== 4) {
      client.sendJSON({ type: 'error', message: 'Please enter a valid 4-character Room Code.' });
      return;
    }

    const room = rooms.get(code);
    if (!room) {
      client.sendJSON({ type: 'error', message: `Room "${code}" not found. Check the code and try again.` });
      return;
    }

    // Reconnection path if same playerId returns while disconnected
    if (requestedPlayerId && room.players.has(requestedPlayerId)) {
      const existing = room.players.get(requestedPlayerId);
      if (existing.connected && existing.ws && existing.ws !== client) {
        client.sendJSON({
          type: 'error',
          message: 'This player identity is already active on another device.'
        });
        return;
      }
      leaveCurrentRoom(client, true);
      existing.connected = true;
      existing.ws = client;
      client.playerId = existing.id;
      client.roomCode = code;
      reconcileHostAndCleanup(room);
      broadcastRoomState(room);
      return;
    }

    // Enforce unique player name (case-insensitive) to prevent duplicate identities
    const lowerName = name.toLowerCase();
    for (const p of room.players.values()) {
      if (p.name.toLowerCase() === lowerName) {
        client.sendJSON({
          type: 'error',
          message: `The name "${name}" is already taken in room ${code}. Please choose a different name.`
        });
        return;
      }
    }

    if (room.status === 'PLAYING' || room.status === 'SETUP') {
      client.sendJSON({ type: 'error', message: 'Match in progress. Join after it ends.' });
      return;
    }

    if (room.players.size >= MAX_PLAYERS) {
      client.sendJSON({
        type: 'error',
        message: `Room ${code} is full (maximum ${MAX_PLAYERS} players).`
      });
      return;
    }

    leaveCurrentRoom(client, true);

    const playerId = crypto.randomUUID();
    const player = {
      id: playerId,
      name,
      connected: true,
      ws: client,
      board: generateShuffledBoard(),
      marked: new Array(TOTAL_CELLS).fill(false)
    };

    room.players.set(playerId, player);
    client.playerId = playerId;
    client.roomCode = code;

    broadcastRoomState(room);
    return;
  }

  // Remaining actions require being in a valid room
  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  const player = room && client.playerId ? room.players.get(client.playerId) : null;
  if (!room || !player) {
    client.sendJSON({ type: 'error', message: 'You are not connected to a room.' });
    return;
  }

  // --- START MATCH / NEW GAME ---
  if (type === 'start_game' || type === 'new_game') {
    // Allow host to start in LOBBY; in FINISHED state allow host (or any player if host disconnected)
    if (room.hostId !== player.id) {
      client.sendJSON({ type: 'error', message: 'Only the room host can start the match.' });
      return;
    }
    const result = startNewMatch(room);
    if (!result.ok) {
      client.sendJSON({ type: 'error', message: result.error });
    }
    return;
  }

  // --- ADD / REMOVE ROBOT (host, lobby only) ---
  if (type === 'toggle_bot') {
    if (room.hostId !== player.id || room.status !== 'LOBBY') return;
    const bot = Array.from(room.players.values()).find((p) => p.isBot);
    if (bot) {
      room.players.delete(bot.id);
    } else if (room.players.size < MAX_PLAYERS) {
      const id = crypto.randomUUID();
      room.players.set(id, {
        id, name: 'Robot 🤖', isBot: true, connected: true, ws: null,
        board: generateShuffledBoard(),
        marked: new Array(TOTAL_CELLS).fill(false)
      });
    }
    broadcastRoomState(room);
    return;
  }

  // --- PLAYER SUBMITS OWN BOARD ---
  if (type === 'set_board') {
    if (room.status !== 'SETUP' || player.ready) return;
    const b = msg.board;
    const valid = Array.isArray(b) && b.length === TOTAL_CELLS && new Set(b).size === TOTAL_CELLS &&
      b.every((n) => Number.isInteger(n) && n >= 1 && n <= TOTAL_CELLS);
    if (!valid) return;
    player.board = [...b];
    player.ready = true;
    broadcastRoomState(room);
    return;
  }

  // --- RETURN TO LOBBY ---
  if (type === 'return_lobby') {
    if (room.hostId !== player.id) {
      client.sendJSON({ type: 'error', message: 'Only the room host can return to the lobby.' });
      return;
    }
    room.status = 'LOBBY';
    room.winner = null;
    for (const p of room.players.values()) {
      p.marked = new Array(TOTAL_CELLS).fill(false);
    }
    broadcastRoomState(room);
    return;
  }

  // --- TOGGLE CELL (MARK / UNMARK) ---
  if (type === 'toggle_cell') {
    if (room.status !== 'PLAYING') return;

    const index = Number(msg.index);
    if (!Number.isInteger(index) || index < 0 || index >= TOTAL_CELLS) return;

    if (room.turnId !== player.id) {
      client.sendJSON({ type: 'error', message: 'Please wait for your turn.' });
      return;
    }
    if (player.marked[index]) return; // already chosen, cannot unmark

    playNumber(room, player, player.board[index]);
    return;
  }

  // --- LEAVE ROOM ---
  if (type === 'leave_room') {
    leaveCurrentRoom(client, true);
    client.sendJSON({ type: 'left_room' });
  }
}

/**
 * Remove or mark disconnected when a player leaves or drops Wi-Fi.
 */
function leaveCurrentRoom(client, removePermanently) {
  if (!client.roomCode || !client.playerId) return;
  const room = rooms.get(client.roomCode);
  if (room) {
    const player = room.players.get(client.playerId);
    if (player) {
      if (room.status === 'PLAYING' && room.turnId === player.id) {
        setTurn(room, nextTurn(room, player.id));
      }
      if (removePermanently || room.status === 'LOBBY') {
        room.players.delete(client.playerId);
      } else {
        player.connected = false;
        player.ws = null;
      }
    }
    reconcileHostAndCleanup(room);
    if (rooms.has(room.code)) {
      broadcastRoomState(room);
    }
  }
  client.roomCode = null;
  client.playerId = null;
}


// ============================================================================
// TILES MATCHING RACE — isolated multiplayer rooms (Bingo logic untouched)
// ============================================================================
const tileRooms = new Map();
function tileCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({length:4}, () => chars[crypto.randomInt(0, chars.length)]).join(''); }
  while (tileRooms.has(code) || rooms.has(code));
  return code;
}
function tileLayout() {
  const kinds = Array.from({length:12}, (_, k) => [k,k,k]).flat();
  for (let i=kinds.length-1;i>0;i--) { const j=crypto.randomInt(0,i+1); [kinds[i],kinds[j]]=[kinds[j],kinds[i]]; }
  const cells=[];
  // 24 lower tiles and 12 upper tiles; upper tiles overlap and cover lower tiles.
  for (let i=0;i<24;i++) cells.push({id:i,x:i%6,y:Math.floor(i/6),z:0,kind:kinds[i]});
  for (let i=0;i<12;i++) cells.push({id:24+i,x:1+(i%4),y:1+Math.floor(i/4),z:1,kind:kinds[24+i]});
  return cells;
}
function tileSend(room, payload) {
  for (const p of room.players.values()) if (p.ws && !p.ws.closed) p.ws.sendJSON(payload);
}
function tileState(room, client) {
  const p=room.players.get(client.tilePlayerId);
  if (!p || !p.ws) return;
  p.ws.sendJSON({type:'tiles_state',room:{code:room.code,status:room.status,hostId:room.hostId,players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:q.progress,done:q.done}))},me:{id:p.id,name:p.name},layout:room.layout});
}
function tileLeave(client) {
  const code=client.tileRoomCode, id=client.tilePlayerId;
  if (!code || !id) return;
  const room=tileRooms.get(code);
  if (room) {
    room.players.delete(id);
    if (!room.players.size) tileRooms.delete(code);
    else {
      if (room.hostId===id) room.hostId=room.players.keys().next().value;
      tileSend(room,{type:'tiles_players',players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:q.progress,done:q.done})),status:room.status,hostId:room.hostId});
    }
  }
  client.tileRoomCode=null; client.tilePlayerId=null;
}
function handleTileMessage(client, raw) {
  let m; try { m=JSON.parse(raw); } catch (_) { client.sendJSON({type:'tiles_error',message:'Invalid message.'}); return; }
  if (m.type==='tiles_create') {
    tileLeave(client);
    const name=sanitizeName(m.name); if (!name) return client.sendJSON({type:'tiles_error',message:'Enter your name.'});
    const id=crypto.randomUUID(), code=tileCode();
    const room={code,hostId:id,status:'LOBBY',layout:tileLayout(),players:new Map([[id,{id,name,ws:client,progress:0,done:false}]])};
    tileRooms.set(code,room); client.tileRoomCode=code; client.tilePlayerId=id; tileState(room,client); return;
  }
  if (m.type==='tiles_join') {
    tileLeave(client);
    const code=String(m.code||'').trim().toUpperCase(), name=sanitizeName(m.name), room=tileRooms.get(code);
    if (!name) return client.sendJSON({type:'tiles_error',message:'Enter your name.'});
    if (!room) return client.sendJSON({type:'tiles_error',message:'Room not found.'});
    if (room.status!=='LOBBY' || room.players.size>=2) return client.sendJSON({type:'tiles_error',message:'Room is full or game already started.'});
    const id=crypto.randomUUID(); room.players.set(id,{id,name,ws:client,progress:0,done:false}); client.tileRoomCode=code; client.tilePlayerId=id;
    tileSend(room,{type:'tiles_players',players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:q.progress,done:q.done})),status:room.status,hostId:room.hostId}); tileState(room,client); return;
  }
  const room=tileRooms.get(client.tileRoomCode), player=room&&room.players.get(client.tilePlayerId);
  if (!room || !player) return client.sendJSON({type:'tiles_error',message:'Create or join a room first.'});
  if (m.type==='tiles_start') {
    if (player.id!==room.hostId) return client.sendJSON({type:'tiles_error',message:'Only host can start.'});
    if (room.players.size!==2) return client.sendJSON({type:'tiles_error',message:'Wait for your friend to join.'});
    room.status='PLAYING'; for (const q of room.players.values()) {q.progress=0;q.done=false;}
    tileSend(room,{type:'tiles_started',layout:room.layout,players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:0,done:false}))}); return;
  }
  if (m.type==='tiles_progress' && room.status==='PLAYING') {
    const n=Math.max(0,Math.min(36,Number(m.progress)||0)); player.progress=n;
    if (n>=36 && !player.done) { player.done=true; room.status='FINISHED'; tileSend(room,{type:'tiles_winner',winner:player.name,players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:q.progress,done:q.done}))}); }
    else tileSend(room,{type:'tiles_players',players:Array.from(room.players.values()).map(q=>({id:q.id,name:q.name,progress:q.progress,done:q.done})),status:room.status,hostId:room.hostId});
  }
}

// ============================================================================
// 4. EMBEDDED FRONTEND ASSETS (100% OFFLINE HTML + CSS + JS + PWA MANIFEST)
// ============================================================================

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
  <rect width="192" height="192" rx="40" fill="#0B4EA2"/>
  <circle cx="96" cy="96" r="74" fill="#FFFFFF"/>
  <circle cx="96" cy="96" r="64" fill="none" stroke="#1E88E5" stroke-width="6"/>
  <text x="96" y="84" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="34" fill="#0B4EA2">BINGO</text>
  <text x="96" y="132" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="52" fill="#1565C0">36</text>
</svg>`;

const MANIFEST_JSON = JSON.stringify({
  name: 'BINGO 36 — Multiplayer',
  short_name: 'BINGO 36',
  description: 'Classic 6×6 Local Multiplayer Bingo Game',
  start_url: '/',
  display: 'standalone',
  background_color: '#EEF5FC',
  theme_color: '#0B4EA2',
  icons: [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }
  ]
});

const CLIENT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <meta name="theme-color" content="#0B4EA2" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <title>BINGO 36 — Classic 6×6 Multiplayer</title>
  <link rel="manifest" href="/manifest.json" />
  <link rel="icon" href="/icon.svg" type="image/svg+xml" />
  <style>
    :root {
      --blue-900: #083878;
      --blue-800: #0B4EA2;
      --blue-700: #1565C0;
      --blue-600: #1E88E5;
      --blue-100: #DCEBFA;
      --blue-50: #EEF5FC;
      --white: #FFFFFF;
      --ink: #0F2340;
      --muted: #526A8A;
      --border: #C7DBF2;
      --green: #16A34A;
      --amber: #D97706;
      --red: #DC2626;
      --gold: #F59E0B;
      --shadow-sm: 0 2px 8px rgba(11, 78, 162, 0.10);
      --shadow-md: 0 8px 24px rgba(11, 78, 162, 0.16);
      --radius-lg: 18px;
      --radius-md: 12px;
      --radius-sm: 8px;
    }

    * {
      box-sizing: border-box;
      -webkit-tap-highlight-color: transparent;
      user-select: none;
    }

    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      min-height: 100%;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background: linear-gradient(180deg, #E3EFFC 0%, #F4F9FF 100%);
      color: var(--ink);
      overflow-x: hidden;
    }

    /* ---------- TOP APP BAR ---------- */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: linear-gradient(135deg, var(--blue-900), var(--blue-700));
      color: var(--white);
      padding: 10px 14px;
      box-shadow: 0 4px 14px rgba(8, 56, 120, 0.24);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .brand-badge {
      width: 38px;
      height: 38px;
      border-radius: 50%;
      background: var(--white);
      color: var(--blue-800);
      font-weight: 900;
      font-size: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 2px solid #93C5FD;
      box-shadow: inset 0 -2px 0 rgba(11, 78, 162, 0.15);
      flex-shrink: 0;
    }

    .brand-title {
      font-size: 19px;
      font-weight: 900;
      letter-spacing: 0.8px;
      line-height: 1.05;
    }

    .brand-sub {
      font-size: 11px;
      opacity: 0.88;
      font-weight: 600;
    }

    .topbar-controls {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.16);
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
    }

    .status-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--amber);
      box-shadow: 0 0 0 2px rgba(255,255,255,0.35);
    }
    .status-dot.connected { background: #4ADE80; }
    .status-dot.disconnected { background: #F87171; }

    .icon-btn {
      border: 1.5px solid rgba(255, 255, 255, 0.35);
      background: rgba(255, 255, 255, 0.15);
      color: var(--white);
      border-radius: 12px;
      padding: 7px 10px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: transform 0.12s ease, background 0.15s ease;
    }
    .icon-btn:active { transform: scale(0.95); }
    .icon-btn:hover { background: rgba(255, 255, 255, 0.25); }

    /* ---------- MAIN CONTAINER ---------- */
    .container {
      width: 100%;
      max-width: 520px;
      margin: 0 auto;
      padding: 14px 12px 28px;
    }

    .card {
      background: var(--white);
      border: 1.5px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-sm);
      padding: 16px;
      margin-bottom: 14px;
    }

    .card-title {
      margin: 0 0 10px;
      font-size: 17px;
      font-weight: 800;
      color: var(--blue-900);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .hidden { display: none !important; }

    /* ---------- FORMS & BUTTONS ---------- */
    .field-label {
      display: block;
      font-size: 13px;
      font-weight: 700;
      color: var(--blue-900);
      margin-bottom: 6px;
    }

    .text-input {
      width: 100%;
      padding: 13px 14px;
      font-size: 16px;
      font-weight: 600;
      color: var(--ink);
      background: var(--blue-50);
      border: 2px solid var(--border);
      border-radius: var(--radius-md);
      outline: none;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .text-input:focus {
      border-color: var(--blue-600);
      background: var(--white);
    }

    .code-input {
      text-transform: uppercase;
      letter-spacing: 5px;
      text-align: center;
      font-size: 20px;
      font-weight: 900;
    }

    .btn {
      width: 100%;
      padding: 14px 16px;
      border: none;
      border-radius: var(--radius-md);
      font-size: 16px;
      font-weight: 800;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: transform 0.12s ease, box-shadow 0.15s ease, opacity 0.15s ease;
    }
    .btn:active { transform: scale(0.97); }
    .btn:disabled {
      opacity: 0.52;
      cursor: not-allowed;
      transform: none;
    }

    .btn-primary {
      background: linear-gradient(180deg, var(--blue-600), var(--blue-800));
      color: var(--white);
      box-shadow: 0 4px 12px rgba(11, 78, 162, 0.30);
    }

    .btn-secondary {
      background: var(--blue-100);
      color: var(--blue-900);
      border: 1.5px solid #B2D2F7;
    }

    .btn-danger {
      background: #FEE2E2;
      color: #B91C1C;
      border: 1.5px solid #FCA5A5;
    }

    .btn-gold {
      background: linear-gradient(180deg, #FBBF24, #D97706);
      color: #FFFFFF;
      box-shadow: 0 4px 14px rgba(217, 119, 6, 0.35);
    }

    .btn-row {
      display: flex;
      gap: 10px;
      margin-top: 10px;
    }

    .divider {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 14px 0;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.8px;
    }
    .divider::before, .divider::after {
      content: '';
      flex: 1;
      height: 1.5px;
      background: var(--border);
    }

    /* ---------- ROOM CODE BANNER ---------- */
    .room-banner {
      background: linear-gradient(135deg, var(--blue-800), var(--blue-600));
      color: var(--white);
      border-radius: var(--radius-lg);
      padding: 16px;
      text-align: center;
      box-shadow: var(--shadow-md);
      margin-bottom: 14px;
    }

    .room-banner-label {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 1.2px;
      opacity: 0.88;
    }

    .room-code-big {
      font-size: 40px;
      font-weight: 900;
      letter-spacing: 8px;
      margin: 4px 0 8px;
      text-shadow: 0 2px 6px rgba(0, 0, 0, 0.22);
    }

    .copy-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(255, 255, 255, 0.2);
      border: 1px solid rgba(255, 255, 255, 0.4);
      color: var(--white);
      border-radius: 999px;
      padding: 6px 14px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }

    .lan-hint {
      margin-top: 10px;
      font-size: 12px;
      background: rgba(255, 255, 255, 0.14);
      border-radius: 10px;
      padding: 7px 10px;
      word-break: break-all;
    }

    /* ---------- PLAYER LIST ---------- */
    .player-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .player-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 12px;
      background: var(--blue-50);
      border: 1.5px solid var(--border);
      border-radius: var(--radius-md);
    }

    .player-left {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .p-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .p-dot.online { background: var(--green); }
    .p-dot.offline { background: #94A3B8; }

    .p-name {
      font-weight: 800;
      font-size: 15px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .badge {
      font-size: 11px;
      font-weight: 800;
      padding: 3px 8px;
      border-radius: 999px;
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }
    .badge-host { background: #DBEAFE; color: var(--blue-800); }
    .badge-you { background: #DCFCE7; color: #166534; }
    .badge-off { background: #E2E8F0; color: #475569; }

    /* ---------- GAME HEADER STRIP ---------- */
    .game-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }

    .meta-pill {
      background: var(--white);
      border: 1.5px solid var(--border);
      border-radius: 999px;
      padding: 6px 12px;
      font-size: 13px;
      font-weight: 800;
      color: var(--blue-900);
      box-shadow: var(--shadow-sm);
    }

    .players-strip {
      display: flex;
      gap: 8px;
      overflow-x: auto;
      padding-bottom: 6px;
      margin-bottom: 10px;
      scrollbar-width: none;
    }
    .players-strip::-webkit-scrollbar { display: none; }

    .player-chip {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--white);
      border: 1.5px solid var(--border);
      border-radius: 999px;
      padding: 6px 11px;
      font-size: 13px;
      font-weight: 700;
      box-shadow: var(--shadow-sm);
    }
    .player-chip.is-me {
      border-color: var(--blue-600);
      background: var(--blue-50);
    }
    .chip-count {
      background: var(--blue-100);
      color: var(--blue-900);
      border-radius: 999px;
      padding: 1px 7px;
      font-size: 11px;
      font-weight: 900;
    }

    /* ---------- 6x6 BINGO BOARD ---------- */
    .board-shell {
      background: linear-gradient(180deg, var(--blue-800), var(--blue-900));
      border-radius: 20px;
      padding: 10px;
      box-shadow: var(--shadow-md);
      margin-bottom: 12px;
    }

    .board-header-letters {
      display: grid;
      grid-template-columns: repeat(6, 1fr);
      gap: 6px;
      margin-bottom: 8px;
    }

    .board-letter {
      text-align: center;
      color: var(--white);
      font-weight: 900;
      font-size: 17px;
      letter-spacing: 1px;
      text-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
    }

    .bingo-grid {
      display: grid;
      grid-template-columns: repeat(6, 1fr);
      gap: 6px;
      background: #0B4EA2;
    }

    .cell {
      position: relative;
      aspect-ratio: 1 / 1;
      border: 2px solid #D3E4F8;
      border-radius: 11px;
      background: var(--white);
      color: var(--blue-900);
      font-size: clamp(19px, 5.4vw, 28px);
      font-weight: 900;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      transition: transform 0.1s ease, background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
      box-shadow: inset 0 -2px 0 rgba(11, 78, 162, 0.10);
    }

    .cell:active {
      transform: scale(0.92);
    }

    .cell.marked {
      background: radial-gradient(circle at 35% 30%, #2B92F0, #0B4EA2);
      color: var(--white);
      border-color: #93C5FD;
      box-shadow: inset 0 2px 6px rgba(255, 255, 255, 0.35), 0 2px 6px rgba(8, 56, 120, 0.35);
      animation: daubPop 0.18s ease-out;
    }

    .cell.marked::after {
      content: '';
      position: absolute;
      inset: 4px;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, 0.35);
      pointer-events: none;
    }

    .cell.winning {
      background: linear-gradient(145deg, #FCD34D, #D97706);
      color: #FFFFFF;
      border-color: #FEF3C7;
      box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.65);
      animation: winPulse 0.8s ease-in-out infinite alternate;
    }

    @keyframes daubPop {
      0% { transform: scale(0.84); }
      70% { transform: scale(1.06); }
      100% { transform: scale(1); }
    }

    @keyframes winPulse {
      from { transform: scale(1); }
      to { transform: scale(1.04); }
    }

    /* ---------- LINE STRIKES ---------- */
    .strikes { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
    .mini-board { position: relative; }
    .mini-board .strikes { inset: 8px; width: calc(100% - 16px); height: calc(100% - 16px); }
    .strikes line { stroke: #FBBF24; stroke-width: 11; stroke-linecap: round; opacity: 0.85;
      stroke-dasharray: 1; animation: drawStrike 0.45s ease-out; }
    @keyframes drawStrike { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }

    /* ---------- PATTERNS GUIDE ---------- */
    .patterns-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
      gap: 8px;
      margin-top: 8px;
    }

    .pattern-card {
      background: var(--blue-50);
      border: 1.5px solid var(--border);
      border-radius: var(--radius-md);
      padding: 9px 10px;
      font-size: 12px;
    }

    .pattern-card strong {
      display: block;
      color: var(--blue-800);
      font-size: 13px;
      margin-bottom: 2px;
    }

    /* ---------- WINNER OVERLAY MODAL ---------- */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 60;
      background: rgba(8, 34, 72, 0.72);
      backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      animation: fadeIn 0.2s ease;
    }

    .modal-card {
      width: 100%;
      max-width: 420px;
      background: var(--white);
      border-radius: 24px;
      border: 3px solid var(--gold);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
      padding: 22px 18px;
      text-align: center;
      max-height: 92vh;
      overflow-y: auto;
    }

    .bingo-burst {
      display: inline-block;
      background: linear-gradient(135deg, #0B4EA2, #1E88E5);
      color: #FFFFFF;
      font-size: 32px;
      font-weight: 900;
      letter-spacing: 4px;
      padding: 8px 24px;
      border-radius: 999px;
      border: 3px solid #FBBF24;
      box-shadow: 0 6px 18px rgba(11, 78, 162, 0.32);
      margin-bottom: 10px;
    }

    .winner-name {
      font-size: 26px;
      font-weight: 900;
      color: var(--blue-900);
      margin: 4px 0;
      word-break: break-word;
    }

    .winner-pattern {
      display: inline-block;
      background: #FEF3C7;
      color: #92400E;
      border: 1.5px solid #F59E0B;
      border-radius: 999px;
      padding: 4px 14px;
      font-size: 13px;
      font-weight: 800;
      margin-bottom: 14px;
    }

    .mini-board {
      display: grid;
      grid-template-columns: repeat(6, 1fr);
      gap: 4px;
      max-width: 240px;
      margin: 0 auto 16px;
      padding: 8px;
      background: var(--blue-800);
      border-radius: 14px;
    }

    .mini-cell {
      aspect-ratio: 1 / 1;
      border-radius: 6px;
      background: #FFFFFF;
      color: var(--blue-900);
      font-size: 11px;
      font-weight: 800;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .mini-cell.marked { background: #1E88E5; color: #FFFFFF; }
    .mini-cell.winning { background: #F59E0B; color: #FFFFFF; box-shadow: 0 0 0 2px #FEF3C7; }

    /* ---------- TOAST NOTIFICATION ---------- */
    .toast {
      position: fixed;
      bottom: 18px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 80;
      background: var(--blue-900);
      color: var(--white);
      padding: 11px 18px;
      border-radius: 999px;
      font-size: 14px;
      font-weight: 700;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      max-width: 92vw;
      text-align: center;
      transition: opacity 0.2s ease;
    }
    .toast.error { background: var(--red); }

    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    /* ---------- ROYAL BLUE THEME ---------- */
    html, body { background: radial-gradient(circle at 50% 0%, #2563C9 0%, #0B3576 45%, #061D45 100%) fixed; }
    .brand-title { font-size: 24px; color: #FFD75E; text-shadow: 0 2px 0 #7A4B00; }
    .card { border: 2px solid #F5C451; box-shadow: 0 8px 22px rgba(0,0,0,0.28); }
    .btn { border-radius: 999px; }
    .board-shell { border: 6px solid #F5C451; border-radius: 26px;
      box-shadow: 0 0 0 3px #9A6A12, 0 14px 30px rgba(0,0,0,0.45), inset 0 0 24px rgba(0,0,0,0.35); }
    .board-letter { justify-self: center; position: relative; width: 44px; height: 44px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center; font-size: 23px; border: 2px solid #FFFFFF;
      background: radial-gradient(circle at 35% 28%, #FF8A8A, #C81E1E); box-shadow: 0 4px 8px rgba(0,0,0,0.35); }
    .board-letter:nth-child(2) { background: radial-gradient(circle at 35% 28%, #FFC46B, #D96C00); }
    .board-letter:nth-child(3) { background: radial-gradient(circle at 35% 28%, #6EE7A0, #11803B); }
    .board-letter:nth-child(4) { background: radial-gradient(circle at 35% 28%, #7CC4FF, #1667C9); }
    .board-letter:nth-child(5) { background: radial-gradient(circle at 35% 28%, #D3A6FF, #7427C4); }
    .board-letter.struck { filter: brightness(0.75); }
    .board-letter.struck::after { content: ''; position: absolute; left: -5px; right: -5px; top: 18px; height: 6px;
      background: #FFD75E; border-radius: 3px; transform: rotate(-35deg); }
    .cell, .cell.marked { background: linear-gradient(180deg, #FFFFFF, #E4EEFB); color: #083878; border-color: #FFFFFF;
      box-shadow: 0 4px 0 #8FB4E6; animation: none; }
    .cell.winning { background: linear-gradient(180deg, #FFF3C4, #FFDD77); color: #083878; animation: none; }
    .cell.marked::after, .cell.winning::after { content: ''; position: absolute; inset: 2px; border: 4px solid #E11D2E;
      border-radius: 50%; transform: rotate(-12deg); pointer-events: none; }
    .cell.fresh::after { animation: circlePop 0.35s ease-out; }
    @keyframes circlePop { from { opacity: 0; transform: scale(1.7) rotate(-90deg); } to { opacity: 1; transform: scale(1) rotate(-12deg); } }
    #turnBanner.mine { background: #FFD75E; border-color: #FFFFFF; animation: glow 0.8s ease-in-out infinite alternate; }
    @keyframes glow { to { box-shadow: 0 0 18px 6px rgba(255,215,94,0.75); } }
    .confetti { position: fixed; top: -14px; width: 9px; height: 14px; z-index: 90; pointer-events: none;
      animation: fall linear forwards; }
    @keyframes fall { to { transform: translateY(108vh) rotate(720deg); } }
  </style>
</head>
<body>
  <!-- TOP NAVIGATION BAR -->
  <header class="topbar">
    <div class="brand">
      <div class="brand-badge">36</div>
      <div>
        <div class="brand-title">BINGO 36</div>
        <div class="brand-sub">Classic 6×6 Local Multiplayer</div>
      </div>
    </div>
    <div class="topbar-controls">
      <div class="status-pill" id="connPill" title="Server Connection Status">
        <span class="status-dot" id="connDot"></span>
        <span id="connText">Connecting</span>
      </div>
      <button type="button" class="icon-btn" id="soundToggleBtn" aria-label="Toggle Sound">
        <span id="soundIcon">🔊</span>
        <span id="soundLabel">ON</span>
      </button>
    </div>
  </header>

  <main class="container">
    <!-- ==================== SCREEN 1: HOME / JOIN ==================== -->
    <section id="homeScreen">
      <div class="card">
        <h2 class="card-title">Player Setup</h2>
        <label class="field-label" for="playerNameInput">Your Name</label>
        <input
          id="playerNameInput"
          class="text-input"
          type="text"
          maxlength="18"
          placeholder="e.g. Alex, Priya, Sam"
          autocomplete="off"
        />

        <div style="margin-top: 14px;">
          <button type="button" class="btn btn-primary" id="createRoomBtn">
            Create New Room
          </button>
        </div>

        <div class="divider">or join a friend's room</div>

        <label class="field-label" for="roomCodeInput">4-Letter Room Code</label>
        <input
          id="roomCodeInput"
          class="text-input code-input"
          type="text"
          maxlength="4"
          placeholder="ABCD"
          autocomplete="off"
        />
        <div style="margin-top: 10px;">
          <button type="button" class="btn btn-secondary" id="joinRoomBtn">
            Join Room
          </button>
        </div>
      </div>

      <div class="card">
        <h2 class="card-title">How to Win</h2>
        <div class="pattern-card"><strong>5 Lines</strong>Complete any 5 rows, columns or diagonals</div>
      </div>
    </section>

    <!-- ==================== SCREEN 2: ROOM LOBBY ==================== -->
    <section id="lobbyScreen" class="hidden">
      <div class="room-banner">
        <div class="room-banner-label">Room Code</div>
        <div class="room-code-big" id="lobbyRoomCode">----</div>
        <button type="button" class="copy-chip" id="copyCodeBtn">📋 Tap to Copy Code</button>
        <div class="lan-hint" id="lanAddressHint"></div>
      </div>

      <div class="card">
        <h2 class="card-title">
          <span>Players Connected</span>
          <span class="badge badge-host" id="lobbyCountBadge">0 / 10</span>
        </h2>
        <div class="player-list" id="lobbyPlayerList"></div>

        <div style="margin-top: 14px;" id="hostStartControls">
          <button type="button" class="btn btn-primary" id="startGameBtn">
            Start Bingo Match
          </button>
          <button type="button" class="btn btn-secondary" id="botBtn" style="margin-top:8px;">
            Play with Robot 🤖
          </button>
          <p id="minPlayerHint" style="margin:8px 0 0; font-size:12px; color:var(--muted); text-align:center; font-weight:600;">
            Waiting for at least 2 players to join...
          </p>
        </div>

        <div style="margin-top: 14px; text-align:center; font-size:14px; font-weight:700; color:var(--blue-800);" id="guestWaitMsg" class="hidden">
          Waiting for the host to start the match...
        </div>

        <div style="margin-top: 12px;">
          <button type="button" class="btn btn-danger" id="lobbyLeaveBtn">Leave Room</button>
        </div>
      </div>
    </section>

    <!-- ==================== SCREEN 3: ACTIVE GAME ==================== -->
    <section id="gameScreen" class="hidden">
      <div class="game-meta">
        <div class="meta-pill">Room: <span id="gameRoomCode">----</span></div>
        <div class="meta-pill">Round <span id="gameRoundNum">1</span></div>
        <div class="meta-pill">Marked: <span id="markedCountText">0</span> / 36</div>
      </div>

      <!-- Connected Players Strip -->
      <div class="players-strip" id="gamePlayersStrip"></div>

      <div class="meta-pill" id="turnBanner" style="text-align:center; margin-bottom:8px; font-size:18px;"></div>
      <div class="meta-pill" id="pickBanner" aria-live="polite" data-x="1" style="text-align:center; margin-bottom:10px; font-size:16px;"></div>

      <!-- Classic 6x6 Bingo Board -->
      <div class="board-shell">
        <div class="board-header-letters" id="bingoLetters" style="grid-template-columns:repeat(5,1fr)">
          <div class="board-letter">B</div><div class="board-letter">I</div><div class="board-letter">N</div><div class="board-letter">G</div><div class="board-letter">O</div>
        </div>
        <div style="position:relative;">
          <div class="bingo-grid" id="bingoGrid" role="grid" aria-label="6 by 6 Bingo Board"></div>
          <svg class="strikes" id="strikeLayer" viewBox="0 0 600 600" preserveAspectRatio="none" aria-hidden="true"></svg>
        </div>
      </div>

      <div id="setupBar" class="btn-row hidden" style="margin:0 0 12px;">
        <button type="button" class="btn btn-secondary" id="randomBtn">Random</button>
        <button type="button" class="btn btn-secondary" id="clearBtn">Clear</button>
        <button type="button" class="btn btn-primary" id="readyBtn">Ready</button>
      </div>

      <div class="card" style="padding: 12px 14px;">
        <div style="font-size:12px; color:var(--muted); font-weight:600; text-align:center;">
          Choose one number on your turn. It is marked on every board. Complete any 5 lines to win!
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-secondary" id="toggleRulesBtn" style="padding:10px; font-size:14px;">
            How to Win
          </button>
          <button type="button" class="btn btn-danger" id="gameLeaveBtn" style="padding:10px; font-size:14px;">
            Leave Room
          </button>
        </div>
        <div id="inGameRulesBox" class="patterns-grid hidden" style="margin-top:10px;">
          <div class="pattern-card"><strong>5 Lines</strong>Any 5 complete lines win</div>
        </div>
      </div>
    </section>
  </main>

  <!-- ==================== WINNER ANNOUNCEMENT MODAL ==================== -->
  <div id="winnerModal" class="modal-backdrop hidden" role="dialog" aria-modal="true">
    <div class="modal-card">
      <div class="bingo-burst">BINGO!</div>
      <div style="font-size:13px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:1px;">
        Match Winner
      </div>
      <div class="winner-name" id="winnerNameText">Player</div>
      <div class="winner-pattern" id="winnerPatternText">Pattern</div>

      <div class="mini-board" id="winnerMiniBoard" aria-label="Winner's Board"></div>

      <div id="winnerHostButtons">
        <button type="button" class="btn btn-gold" id="newGameBtn">
          Start New Game
        </button>
        <div style="margin-top: 8px;">
          <button type="button" class="btn btn-secondary" id="backToLobbyBtn">
            Return to Room Lobby
          </button>
        </div>
      </div>

      <div id="winnerGuestNote" class="hidden" style="font-size:14px; font-weight:700; color:var(--blue-800); margin-top:8px;">
        Waiting for the host to start a New Game...
      </div>
    </div>
  </div>

  <!-- TOAST MESSAGE -->
  <div id="toast" class="toast hidden"></div>

  <script>
    (() => {
      // ======================================================================
      // A. OFFLINE WEB AUDIO API SOUND ENGINE
      // ======================================================================
      let audioCtx = null;
      let soundEnabled = localStorage.getItem('bingo36_sound') !== 'off';

      function getAudioContext() {
        if (!audioCtx) {
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (Ctx) audioCtx = new Ctx();
        }
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        return audioCtx;
      }

      function playMarkSound(isMarking) {
        if (!soundEnabled) return;
        const ctx = getAudioContext();
        if (!ctx) return;

        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = isMarking ? 'triangle' : 'sine';
        if (isMarking) {
          osc.frequency.setValueAtTime(520, now);
          osc.frequency.exponentialRampToValueAtTime(780, now + 0.08);
        } else {
          osc.frequency.setValueAtTime(420, now);
          osc.frequency.exponentialRampToValueAtTime(260, now + 0.09);
        }

        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(0.24, now + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.13);
      }

      function playBingoWinSound() {
        if (!soundEnabled) return;
        const ctx = getAudioContext();
        if (!ctx) return;

        const notes = [523.25, 659.25, 783.99, 1046.5, 1318.51]; // C5 E5 G5 C6 E6
        const now = ctx.currentTime;

        notes.forEach((freq, idx) => {
          const start = now + idx * 0.11;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();

          osc.type = idx === notes.length - 1 ? 'triangle' : 'sine';
          osc.frequency.setValueAtTime(freq, start);

          gain.gain.setValueAtTime(0.001, start);
          gain.gain.linearRampToValueAtTime(0.22, start + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.001, start + (idx === notes.length - 1 ? 0.65 : 0.28));

          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start);
          osc.stop(start + 0.7);
        });
      }

      // ======================================================================
      // B. CLIENT STATE & DOM REFERENCES
      // ======================================================================
      const state = {
        ws: null,
        connected: false,
        room: null,
        me: null,
        lastAnnouncedRoundWinner: null
      };

      const el = {
        connDot: document.getElementById('connDot'),
        connText: document.getElementById('connText'),
        soundToggleBtn: document.getElementById('soundToggleBtn'),
        soundIcon: document.getElementById('soundIcon'),
        soundLabel: document.getElementById('soundLabel'),

        homeScreen: document.getElementById('homeScreen'),
        lobbyScreen: document.getElementById('lobbyScreen'),
        gameScreen: document.getElementById('gameScreen'),

        playerNameInput: document.getElementById('playerNameInput'),
        roomCodeInput: document.getElementById('roomCodeInput'),
        createRoomBtn: document.getElementById('createRoomBtn'),
        joinRoomBtn: document.getElementById('joinRoomBtn'),

        lobbyRoomCode: document.getElementById('lobbyRoomCode'),
        copyCodeBtn: document.getElementById('copyCodeBtn'),
        lanAddressHint: document.getElementById('lanAddressHint'),
        lobbyCountBadge: document.getElementById('lobbyCountBadge'),
        lobbyPlayerList: document.getElementById('lobbyPlayerList'),
        hostStartControls: document.getElementById('hostStartControls'),
        startGameBtn: document.getElementById('startGameBtn'),
        minPlayerHint: document.getElementById('minPlayerHint'),
        guestWaitMsg: document.getElementById('guestWaitMsg'),
        lobbyLeaveBtn: document.getElementById('lobbyLeaveBtn'),

        gameRoomCode: document.getElementById('gameRoomCode'),
        gameRoundNum: document.getElementById('gameRoundNum'),
        markedCountText: document.getElementById('markedCountText'),
        gamePlayersStrip: document.getElementById('gamePlayersStrip'),
        bingoGrid: document.getElementById('bingoGrid'),
        toggleRulesBtn: document.getElementById('toggleRulesBtn'),
        inGameRulesBox: document.getElementById('inGameRulesBox'),
        gameLeaveBtn: document.getElementById('gameLeaveBtn'),

        winnerModal: document.getElementById('winnerModal'),
        winnerNameText: document.getElementById('winnerNameText'),
        winnerPatternText: document.getElementById('winnerPatternText'),
        winnerMiniBoard: document.getElementById('winnerMiniBoard'),
        winnerHostButtons: document.getElementById('winnerHostButtons'),
        winnerGuestNote: document.getElementById('winnerGuestNote'),
        newGameBtn: document.getElementById('newGameBtn'),
        backToLobbyBtn: document.getElementById('backToLobbyBtn'),

        toast: document.getElementById('toast')
      };

      // Restore saved player name for convenience
      const savedName = localStorage.getItem('bingo36_name');
      if (savedName) el.playerNameInput.value = savedName;

      // Update sound button UI
      function renderSoundButton() {
        el.soundIcon.textContent = soundEnabled ? '🔊' : '🔇';
        el.soundLabel.textContent = soundEnabled ? 'ON' : 'OFF';
      }
      renderSoundButton();

      // Toast helper (replaces alert)
      let toastTimer = null;
      function showToast(msg, isError = false) {
        el.toast.textContent = msg;
        el.toast.classList.toggle('error', isError);
        el.toast.classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 3200);
      }

      // Clipboard helper compatible with local HTTP LAN URLs
      function copyText(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        let ok = false;
        try {
          ok = document.execCommand('copy');
        } catch (_) {}
        document.body.removeChild(ta);
        showToast(ok ? 'Copied: ' + text : 'Room code: ' + text);
      }

      // ======================================================================
      // C. WEBSOCKET CONNECTION & AUTO-RECONNECT
      // ======================================================================
      function setConnectionUI(status) {
        el.connDot.classList.remove('connected', 'disconnected');
        if (status === 'connected') {
          el.connDot.classList.add('connected');
          el.connText.textContent = 'Online';
        } else if (status === 'disconnected') {
          el.connDot.classList.add('disconnected');
          el.connText.textContent = 'Offline';
        } else {
          el.connText.textContent = 'Connecting';
        }
      }

      function connectWebSocket() {
        setConnectionUI('connecting');
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(proto + '//' + location.host);
        state.ws = ws;

        ws.onopen = () => {
          state.connected = true;
          setConnectionUI('connected');

          // Attempt automatic rejoin if player refreshed mid-session
          const savedSession = sessionStorage.getItem('bingo36_session');
          if (savedSession) {
            try {
              const s = JSON.parse(savedSession);
              if (s.roomCode && s.playerId && s.name) {
                sendWS({
                  type: 'join_room',
                  name: s.name,
                  roomCode: s.roomCode,
                  playerId: s.playerId
                });
              }
            } catch (_) {}
          }
        };

        ws.onmessage = (event) => {
          let msg;
          try {
            msg = JSON.parse(event.data);
          } catch (_) {
            return;
          }

          if (msg.type === 'error') {
            showToast(msg.message, true);
            // If rejoin failed because room no longer exists, clear stale session
            if (!state.room) sessionStorage.removeItem('bingo36_session');
            return;
          }

          if (msg.type === 'room_state') {
            state.room = msg.room;
            state.me = msg.me;
            sessionStorage.setItem('bingo36_session', JSON.stringify({
              roomCode: msg.room.code,
              playerId: msg.me.id,
              name: msg.me.name
            }));
            renderApp();
            return;
          }

          if (msg.type === 'number_picked') {
            document.getElementById('pickBanner').textContent =
              msg.name + ' chose ' + msg.number;
            return;
          }

          if (msg.type === 'match_started') {
            document.getElementById('pickBanner').textContent = 'Waiting for the first number...';
            state.lastAnnouncedRoundWinner = null;
            showToast('Round ' + msg.round + ' started! Set your board.');
            return;
          }

          if (msg.type === 'bingo_winner') {
            const key = (state.room ? state.room.round : 0) + ':' + msg.winner.id;
            if (state.lastAnnouncedRoundWinner !== key) {
              state.lastAnnouncedRoundWinner = key;
              playBingoWinSound();
              dropConfetti();
            }
            return;
          }

          if (msg.type === 'left_room') {
            state.room = null;
            state.me = null;
            sessionStorage.removeItem('bingo36_session');
            renderApp();
          }
        };

        ws.onclose = () => {
          state.connected = false;
          setConnectionUI('disconnected');
          setTimeout(connectWebSocket, 2000);
        };

        ws.onerror = () => {
          ws.close();
        };
      }

      function sendWS(payload) {
        if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
          showToast('Not connected to local server. Reconnecting...', true);
          return false;
        }
        state.ws.send(JSON.stringify(payload));
        return true;
      }

      // ======================================================================
      // D. UI RENDERING
      // ======================================================================
      function dropConfetti() {
        const colors = ['#FFD75E', '#E11D2E', '#22C55E', '#38BDF8', '#FFFFFF', '#C084FC'];
        for (let i = 0; i < 90; i++) {
          const bit = document.createElement('div');
          bit.className = 'confetti';
          bit.style.left = Math.random() * 100 + 'vw';
          bit.style.background = colors[i % colors.length];
          bit.style.animationDuration = 2 + Math.random() * 2 + 's';
          document.body.appendChild(bit);
          setTimeout(() => bit.remove(), 4200);
        }
      }

      function renderApp() {
        const room = state.room;
        const me = state.me;

        if (!room || !me) {
          el.homeScreen.classList.remove('hidden');
          el.lobbyScreen.classList.add('hidden');
          el.gameScreen.classList.add('hidden');
          el.winnerModal.classList.add('hidden');
          return;
        }

        el.homeScreen.classList.add('hidden');

        if (room.status === 'LOBBY') {
          el.lobbyScreen.classList.remove('hidden');
          el.gameScreen.classList.add('hidden');
          el.winnerModal.classList.add('hidden');
          renderLobby(room, me);
        } else {
          el.lobbyScreen.classList.add('hidden');
          el.gameScreen.classList.remove('hidden');
          renderGame(room, me);

          if (room.status === 'FINISHED' && room.winner) {
            renderWinnerModal(room, me);
          } else {
            el.winnerModal.classList.add('hidden');
          }
        }
      }

      function renderLobby(room, me) {
        el.lobbyRoomCode.textContent = room.code;
        el.lanAddressHint.textContent = 'Other phones on same Wi-Fi/Hotspot open: ' + location.origin;
        el.lobbyCountBadge.textContent = room.players.length + ' / ' + room.maxPlayers;

        el.lobbyPlayerList.innerHTML = '';
        let connectedCount = 0;
        room.players.forEach((p) => {
          if (p.connected) connectedCount++;
          const row = document.createElement('div');
          row.className = 'player-item';

          const left = document.createElement('div');
          left.className = 'player-left';

          const dot = document.createElement('span');
          dot.className = 'p-dot ' + (p.connected ? 'online' : 'offline');

          const name = document.createElement('span');
          name.className = 'p-name';
          name.textContent = p.name;

          left.appendChild(dot);
          left.appendChild(name);

          const badges = document.createElement('div');
          badges.style.display = 'flex';
          badges.style.gap = '6px';

          if (p.id === me.id) {
            const b = document.createElement('span');
            b.className = 'badge badge-you';
            b.textContent = 'You';
            badges.appendChild(b);
          }
          if (p.isHost) {
            const b = document.createElement('span');
            b.className = 'badge badge-host';
            b.textContent = 'Host';
            badges.appendChild(b);
          }
          if (!p.connected) {
            const b = document.createElement('span');
            b.className = 'badge badge-off';
            b.textContent = 'Offline';
            badges.appendChild(b);
          }

          row.appendChild(left);
          row.appendChild(badges);
          el.lobbyPlayerList.appendChild(row);
        });

        const isHost = room.hostId === me.id;
        document.getElementById('botBtn').textContent =
          room.players.some((p) => p.isBot) ? 'Remove Robot' : 'Play with Robot 🤖';
        el.hostStartControls.classList.toggle('hidden', !isHost);
        el.guestWaitMsg.classList.toggle('hidden', isHost);

        if (isHost) {
          const canStart = connectedCount >= room.minPlayers;
          el.startGameBtn.disabled = !canStart;
          el.minPlayerHint.textContent = canStart
            ? connectedCount + ' players ready! Tap Start Bingo Match.'
            : 'Need at least ' + room.minPlayers + ' players connected to start.';
        }
      }

      // Draw a long line over every completed row, column and diagonal
      function drawStrikes(svg, marked) {
        const lines = [[0, 35], [5, 30]];
        for (let a = 0; a < 6; a++) lines.push([a * 6, a * 6 + 5], [a, 30 + a]);
        lines.forEach(([from, to]) => {
          const step = (to - from) / 5;
          const full = [0, 1, 2, 3, 4, 5].every((k) => marked[from + k * step]);
          const id = from + '-' + to;
          const old = svg.querySelector('[data-id="' + id + '"]');
          if (!full) {
            if (old) old.remove();
            return;
          }
          if (old) return; // already drawn, do not animate again
          const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          const pos = { x1: from % 6, y1: Math.floor(from / 6), x2: to % 6, y2: Math.floor(to / 6) };
          Object.keys(pos).forEach((key) => line.setAttribute(key, pos[key] * 100 + 50));
          line.setAttribute('pathLength', '1');
          line.setAttribute('data-id', id);
          svg.appendChild(line);
        });
      }

      function renderGame(room, me) {
        drawStrikes(document.getElementById('strikeLayer'), me.marked);
        el.gameRoomCode.textContent = room.code;
        el.gameRoundNum.textContent = room.round;

        const myMarkedCount = me.marked.reduce((acc, v) => acc + (v ? 1 : 0), 0);
        el.markedCountText.textContent = myMarkedCount;

        const myTurn = room.status === 'PLAYING' && room.turnId === me.id;
        const setup = room.status === 'SETUP';
        if (setup && state.draftRound !== room.code + room.round) {
          state.draftRound = room.code + room.round;
          state.draft = new Array(36).fill(0);
        }
        Array.from(document.getElementById('bingoLetters').children).forEach((letter, k) => {
          const struck = !setup && me.lines > k;
          letter.classList.toggle('struck', struck);
        });
        document.getElementById('setupBar').classList.toggle('hidden', !setup || me.ready);
        document.getElementById('readyBtn').disabled = setup && state.draft.includes(0);

        document.getElementById('turnBanner').textContent = setup
          ? (me.ready ? 'Waiting for other players...' : 'Tap empty boxes to place numbers 1 to 36')
          : room.status !== 'PLAYING'
          ? 'Match over'
          : (myTurn ? 'YOUR TURN: choose a number' : 'Wait: ' + room.turnName + ' is choosing') +
            ' | Lines ' + me.lines + '/5';
        el.bingoGrid.style.opacity = myTurn || room.status !== 'PLAYING' ? '1' : '0.65';
        if (setup) el.bingoGrid.style.opacity = '1';

        // Players strip
        el.gamePlayersStrip.innerHTML = '';
        room.players.forEach((p) => {
          const chip = document.createElement('div');
          chip.className = 'player-chip' + (p.id === me.id ? ' is-me' : '');

          const dot = document.createElement('span');
          dot.className = 'p-dot ' + (p.connected ? 'online' : 'offline');

          const name = document.createElement('span');
          name.textContent = p.name;

          const count = document.createElement('span');
          count.className = 'chip-count';
          count.textContent = p.markedCount + '/36';

          chip.appendChild(dot);
          chip.appendChild(name);
          chip.appendChild(count);
          el.gamePlayersStrip.appendChild(chip);
        });

        // 6x6 Bingo Grid
        const myWinSet = new Set(
          room.status === 'FINISHED' && room.winner && room.winner.id === me.id
            ? room.winner.winningCells
            : []
        );

        el.bingoGrid.innerHTML = '';
        const roundKey = room.code + room.round;
        if (state.seenRound !== roundKey) {
          state.seenRound = roundKey;
          state.seen = new Set();
        }
        document.getElementById('turnBanner').classList.toggle('mine', myTurn);
        for (let i = 0; i < 36; i++) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'cell';
          btn.textContent = me.board[i];
          btn.setAttribute('aria-pressed', me.marked[i] ? 'true' : 'false');

          if (myWinSet.has(i)) {
            btn.classList.add('winning');
          } else if (me.marked[i]) {
            btn.classList.add('marked');
          }

          if (setup && !me.ready) {
            // Tap an empty box to place the next number, tap again to remove it
            btn.textContent = state.draft[i] || '';
            btn.addEventListener('click', () => {
              if (state.draft[i]) {
                state.draft[i] = 0;
              } else {
                let n = 1;
                while (state.draft.includes(n)) n++;
                state.draft[i] = n;
              }
              playMarkSound(true);
              renderApp();
            });
          } else if (myTurn && !me.marked[i]) {
            btn.addEventListener('click', () => {
              playMarkSound(true);
              sendWS({ type: 'toggle_cell', index: i });
            }, { once: true });
          } else {
            btn.disabled = true;
          }

          if (me.marked[i] && !state.seen.has(i)) {
            state.seen.add(i);
            btn.classList.add('fresh');
          }
          el.bingoGrid.appendChild(btn);
        }
      }

      function renderWinnerModal(room, me) {
        const w = room.winner;
        el.winnerNameText.textContent = w.name + (w.id === me.id ? ' (You!)' : '');
        el.winnerPatternText.textContent = 'Winning Pattern: ' + w.pattern;

        const winSet = new Set(w.winningCells || []);
        el.winnerMiniBoard.innerHTML = '';
        for (let i = 0; i < 36; i++) {
          const c = document.createElement('div');
          c.className = 'mini-cell';
          c.textContent = w.board[i];
          if (winSet.has(i)) c.classList.add('winning');
          else if (w.marked[i]) c.classList.add('marked');
          el.winnerMiniBoard.appendChild(c);
        }

        const isHost = room.hostId === me.id;
        el.winnerHostButtons.classList.toggle('hidden', !isHost);
        el.winnerGuestNote.classList.toggle('hidden', isHost);

        const miniStrikes = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        miniStrikes.setAttribute('class', 'strikes');
        miniStrikes.setAttribute('viewBox', '0 0 600 600');
        miniStrikes.setAttribute('preserveAspectRatio', 'none');
        drawStrikes(miniStrikes, w.marked);
        el.winnerMiniBoard.appendChild(miniStrikes);

        el.winnerModal.classList.remove('hidden');
      }

      // ======================================================================
      // E. EVENT LISTENERS
      // ======================================================================
      el.soundToggleBtn.addEventListener('click', () => {
        soundEnabled = !soundEnabled;
        localStorage.setItem('bingo36_sound', soundEnabled ? 'on' : 'off');
        renderSoundButton();
        if (soundEnabled) playMarkSound(true);
      });

      el.createRoomBtn.addEventListener('click', () => {
        const name = el.playerNameInput.value.trim();
        if (!name) {
          showToast('Please enter your name first.', true);
          el.playerNameInput.focus();
          return;
        }
        localStorage.setItem('bingo36_name', name);
        getAudioContext();
        sendWS({ type: 'create_room', name });
      });

      el.joinRoomBtn.addEventListener('click', () => {
        const name = el.playerNameInput.value.trim();
        const roomCode = el.roomCodeInput.value.trim().toUpperCase();
        if (!name) {
          showToast('Please enter your name first.', true);
          el.playerNameInput.focus();
          return;
        }
        if (roomCode.length !== 4) {
          showToast('Enter a 4-character Room Code.', true);
          el.roomCodeInput.focus();
          return;
        }
        localStorage.setItem('bingo36_name', name);
        getAudioContext();
        sendWS({ type: 'join_room', name, roomCode });
      });

      el.roomCodeInput.addEventListener('input', () => {
        el.roomCodeInput.value = el.roomCodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      });

      el.copyCodeBtn.addEventListener('click', () => {
        if (state.room) copyText(state.room.code);
      });

      document.getElementById('botBtn').addEventListener('click', () => {
        sendWS({ type: 'toggle_bot' });
      });

      document.getElementById('randomBtn').addEventListener('click', () => {
        const nums = Array.from({ length: 36 }, (_, i) => i + 1);
        for (let i = 35; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [nums[i], nums[j]] = [nums[j], nums[i]];
        }
        state.draft = nums;
        renderApp();
      });
      document.getElementById('clearBtn').addEventListener('click', () => {
        state.draft = new Array(36).fill(0);
        renderApp();
      });
      document.getElementById('readyBtn').addEventListener('click', () => {
        sendWS({ type: 'set_board', board: state.draft });
      });

      el.startGameBtn.addEventListener('click', () => {
        sendWS({ type: 'start_game' });
      });

      el.newGameBtn.addEventListener('click', () => {
        sendWS({ type: 'new_game' });
      });

      el.backToLobbyBtn.addEventListener('click', () => {
        sendWS({ type: 'return_lobby' });
      });

      el.toggleRulesBtn.addEventListener('click', () => {
        el.inGameRulesBox.classList.toggle('hidden');
      });

      const handleLeave = () => sendWS({ type: 'leave_room' });
      el.lobbyLeaveBtn.addEventListener('click', handleLeave);
      el.gameLeaveBtn.addEventListener('click', handleLeave);

      // Boot WebSocket connection
      connectWebSocket();
    })();
  </script>
<a href="/tiles" style="position:fixed;right:12px;bottom:14px;z-index:50;background:#FBBF24;color:#083878;padding:12px 16px;border-radius:999px;font-weight:900;text-decoration:none;box-shadow:0 4px 14px #0004">🧩 Tiles Race</a>
</body>
</html>`;

// ============================================================================
// 5. HTTP SERVER + WEBSOCKET UPGRADE ROUTER
// ============================================================================


const TILES_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="theme-color" content="#10162d"><title>Tiles Matching Race</title><style>*{box-sizing:border-box}
:root{color-scheme:dark}
body{margin:0;background:radial-gradient(ellipse at 50% -12%,#263c83 0%,#111936 38%,#070b19 78%);color:#f5f7ff;font-family:system-ui,Arial,sans-serif;min-height:100vh}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.22;background-image:linear-gradient(#5e7cff12 1px,transparent 1px),linear-gradient(90deg,#5e7cff12 1px,transparent 1px);background-size:28px 28px;mask-image:linear-gradient(to bottom,#000,transparent 85%)}
.wrap{position:relative;max-width:620px;margin:auto;padding:18px 15px 28px}
.top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 2px 12px}
.top a{color:#9edcff;text-decoration:none;font-weight:850;text-shadow:0 0 14px #36baff80}
.top a:active{opacity:.7}
.panel{position:relative;background:linear-gradient(145deg,#18264aeb,#101a35f5);border:1px solid #617dca55;border-radius:22px;padding:17px;margin:15px 0;box-shadow:0 18px 45px #0008,inset 0 1px #ffffff12;backdrop-filter:blur(12px)}
.panel:before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:linear-gradient(115deg,#60d9ff0c,transparent 42%,#a45cff0b)}
.h{font-size:clamp(24px,6vw,30px);line-height:1.15;font-weight:950;letter-spacing:-.7px;margin:12px 0 7px;background:linear-gradient(90deg,#fff,#9bdcff 48%,#c7a2ff);-webkit-background-clip:text;background-clip:text;color:transparent;text-shadow:0 8px 24px #4a8bff20}
.muted{color:#aebde4;font-size:13px;line-height:1.45}
label{display:block;color:#dce8ff;font-size:13px;font-weight:750;margin:8px 2px 3px}
.input,button{width:100%;border:0;border-radius:14px;padding:14px;margin-top:10px;font-size:15px;font-weight:850;letter-spacing:.15px}
.input{background:#080f24;color:#fff;border:1px solid #526db0;box-shadow:inset 0 3px 10px #0008,0 0 0 3px #5b8cff0a;outline:none}
.input:focus{border-color:#65d9ff;box-shadow:0 0 0 3px #43caff22,0 0 18px #39baff25}
.input::placeholder{color:#7284b2}
button{cursor:pointer;transition:transform .15s ease,filter .15s ease,box-shadow .15s ease}
button:active{transform:translateY(2px) scale(.985);filter:brightness(1.12)}
.primary{background:linear-gradient(110deg,#29c7ff,#586bff 55%,#9b5cff);color:#fff;border:1px solid #b5eaff66;box-shadow:0 7px 0 #253b91,0 12px 24px #356dff55;text-shadow:0 1px 2px #14245d}
.secondary{background:linear-gradient(135deg,#263e78,#49317e);color:#f4f5ff;border:1px solid #8c9dff66;box-shadow:0 6px 0 #17254d,0 10px 22px #0005}
.row{display:flex;gap:8px}.row>*{flex:1;min-width:0}
.hidden{display:none!important}
.code{font-size:clamp(30px,9vw,38px);letter-spacing:8px;font-weight:950;text-align:center;color:#8deaff;text-shadow:0 0 10px #39caff,0 0 28px #326dff;margin:8px 0 13px}
.players{display:grid;gap:8px}
.player{background:linear-gradient(100deg,#101c3b,#1c2b55);border:1px solid #6b8de744;padding:11px 12px;border-radius:13px;display:flex;justify-content:space-between;align-items:center;box-shadow:inset 0 1px #ffffff0b}
.board{position:relative;width:100%;aspect-ratio:1.5/1;max-height:390px;background:radial-gradient(ellipse at 50% 10%,#263e78,#111a35 60%,#090f21);border:1px solid #7e9cff99;border-radius:21px;overflow:hidden;margin:15px auto;box-shadow:inset 0 8px 28px #0009,0 0 0 4px #6d8fff12,0 12px 28px #0007}
.board:after{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;background:linear-gradient(135deg,#8ceaff0c,transparent 35%,#a65cff0b)}
.tile{position:absolute;width:14%;height:20%;border-radius:12px;border:1px solid #d6e9ff;background:linear-gradient(145deg,#fff 0%,#d5e8ff 42%,#8daee8 100%);box-shadow:0 4px 0 #536da9,0 7px 0 #263d76,0 11px 16px #0009,inset 0 2px 4px #fff;display:flex;align-items:center;justify-content:center;transform:translate(-50%,-50%);cursor:pointer;padding:5px;transition:filter .15s,box-shadow .15s}
.tile svg{width:82%;height:82%;filter:drop-shadow(0 3px 3px #26365d)}
.tile:not(.blocked){animation:tileIn .22s ease-out both}
.tile:not(.blocked):active{transform:translate(-50%,-44%) scale(.96)}
.tile.blocked{filter:brightness(.48) saturate(.7);cursor:not-allowed;box-shadow:0 3px 0 #34446b,0 6px 10px #0009}
@keyframes tileIn{from{opacity:.65;filter:brightness(1.3)}to{opacity:1}}
.slots{display:grid;grid-template-columns:repeat(7,1fr);gap:6px;margin:10px 0 8px}
.slot{aspect-ratio:1;background:linear-gradient(145deg,#0a1229,#17264c);border:1px dashed #6f8bd0;border-radius:11px;display:flex;align-items:center;justify-content:center;box-shadow:inset 0 3px 8px #0008,0 0 10px #5b7fff12}
.slot svg{width:80%;height:80%;filter:drop-shadow(0 2px 4px #0009)}
.stats{display:flex;justify-content:space-between;gap:8px;font-size:13px;color:#dce7ff}
.stats b{color:#fff}
.bar{height:10px;background:#080f24;border:1px solid #536aa944;border-radius:99px;overflow:hidden;margin-top:8px;box-shadow:inset 0 2px 5px #0009}
.bar span{display:block;height:100%;background:linear-gradient(90deg,#27e2d0,#42baff,#a36bff);width:0%;box-shadow:0 0 12px #48caff;transition:width .25s ease}
#msg{min-height:24px;color:#ffe39a;font-weight:800;text-align:center;margin-top:10px;text-shadow:0 0 12px #ffb94b55}
.small{font-size:12px;color:#9eafd9;text-align:center;line-height:1.5}
.tile:focus{outline:2px solid #fff;outline-offset:2px}
@media(max-width:380px){.wrap{padding:13px 10px}.panel{padding:13px}.slots{gap:4px}.slot{border-radius:8px}.tile{border-radius:9px;padding:3px}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}}
</style></head><body><div class="wrap"><div class="top"><a href="/">← BINGO 36</a><span class="muted">2 PLAYER CHALLENGE</span></div><div class="h">🧩 Tiles Matching Race</div><div class="muted">Match 3 same picture tiles. Clear the board before your friend!</div>
<section id="lobby" class="panel"><label>Your name</label><input id="name" class="input" maxlength="18" placeholder="Enter your name"><button id="create" class="primary">Create Room</button><div class="small">— OR JOIN FRIEND —</div><input id="code" class="input" maxlength="4" placeholder="ROOM CODE" style="text-transform:uppercase;text-align:center;letter-spacing:5px"><button id="join" class="secondary">Join Room</button><div id="err" class="muted"></div></section>
<section id="room" class="panel hidden"><div class="small">ROOM CODE</div><div id="roomcode" class="code"></div><div id="players" class="players"></div><button id="start" class="primary">Start Race</button><div class="small">Share the code with your friend. Both players get the same tile layout.</div></section>
<section id="game" class="panel hidden"><div class="stats"><b id="myname">You</b><b id="oppname">Friend</b></div><div class="stats"><span id="myprogress">0 / 36 cleared</span><span id="oppprogress">0 / 36 cleared</span></div><div class="bar"><span id="oppbar"></span></div><div class="board" id="board"></div><b>Holding slots (7)</b><div class="slots" id="slots"></div><div class="small">When all 7 slots fill, all held tiles return to the board.</div><div id="msg"></div></section></div>
<script>
const $=id=>document.getElementById(id);let ws,room=null,me=null,layout=[],remaining=[],held=[],playing=false,matched=0;
const art=[
'<circle cx="32" cy="34" r="20" fill="#ef5a67"/><path d="M31 13q4-12 15-8q-2 10-15 11" fill="#45a85a"/><path d="M29 14q-8-7-14-3" stroke="#397b48" stroke-width="4" fill="none"/>',
'<path d="M32 8L39 24 57 26 44 39 47 57 32 48 17 57 20 39 7 26 25 24Z" fill="#ffc84d" stroke="#db8b24" stroke-width="3"/>',
'<path d="M32 5L56 25 46 55 18 55 8 25Z" fill="#58c7ed" stroke="#2675ad" stroke-width="3"/><path d="M32 5L32 55M8 25L56 25" stroke="#d9f7ff" stroke-width="3"/>',
'<path d="M32 55C-2 35 12 8 29 21Q35 7 48 16Q66 36 32 55Z" fill="#ed72a4" stroke="#a83c73" stroke-width="3"/>',
'<path d="M10 49L16 20 27 31 32 8 39 31 50 20 55 49Z" fill="#f4b844" stroke="#a86d20" stroke-width="3"/><rect x="12" y="49" width="40" height="7" rx="3" fill="#b77a2d"/>',
'<circle cx="32" cy="32" r="22" fill="#f6a23c"/><path d="M32 9V55M9 32H55M16 16L48 48M48 16L16 48" stroke="#ffe7a6" stroke-width="3"/>',
'<path d="M9 35Q8 12 32 13Q56 12 55 35L48 51H16Z" fill="#b77adf" stroke="#7047a2" stroke-width="3"/><path d="M19 30Q32 21 45 30" stroke="#f2d9ff" stroke-width="4" fill="none"/>',
'<path d="M32 5L38 24 57 32 38 39 32 59 25 39 7 32 25 24Z" fill="#72d6ae" stroke="#268d72" stroke-width="3"/>',
'<path d="M32 7C12 7 6 27 17 40L32 57 47 40C58 27 52 7 32 7Z" fill="#ff8d55" stroke="#b94f37" stroke-width="3"/><circle cx="25" cy="27" r="3" fill="#fff"/><circle cx="40" cy="27" r="3" fill="#fff"/>',
'<path d="M12 42Q4 18 32 10Q60 18 52 42Z" fill="#6d9df5" stroke="#3456a5" stroke-width="3"/><rect x="27" y="40" width="10" height="15" rx="3" fill="#d6b18a"/>',
'<path d="M32 5L38 23 57 25 43 38 47 56 32 46 17 56 21 38 7 25 26 23Z" fill="#f28bd2" stroke="#a84e9b" stroke-width="3"/>',
'<circle cx="32" cy="32" r="21" fill="#8bd6f1" stroke="#397da5" stroke-width="3"/><path d="M18 35Q32 17 46 35Q32 49 18 35Z" fill="#fff"/><circle cx="32" cy="33" r="6" fill="#397da5"/>'
];
function svg(k){return '<svg viewBox="0 0 64 64" aria-hidden="true">'+art[k]+'</svg>'}
function connect(){return new Promise((resolve,reject)=>{ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/tiles-ws');ws.onopen=resolve;ws.onerror=()=>reject(Error('Connection failed'));ws.onmessage=e=>onmsg(JSON.parse(e.data));ws.onclose=()=>{if(playing)$('msg').textContent='Connection lost. Refresh to reconnect.';};});}
function send(o){if(ws&&ws.readyState===1)ws.send(JSON.stringify(o));}
function onmsg(m){if(m.type==='tiles_error'){$('err').textContent=m.message;$('msg').textContent=m.message;return;}if(m.type==='tiles_state'){room=m.room;me=m.me;layout=m.layout;showRoom();}if(m.type==='tiles_players'){room.players=m.players;room.status=m.status;room.hostId=m.hostId;showPlayers();}if(m.type==='tiles_started'){room.status='PLAYING';layout=m.layout;room.players=m.players;startLocal();}if(m.type==='tiles_winner'){$('msg').textContent=m.winner+' wins the race!';playing=false;showPlayers(m.players);}}
async function connectAndSend(o){$('err').textContent='Connecting…';try{await connect();send(o);$('lobby').classList.add('hidden');}catch(e){$('err').textContent='Could not connect. Keep the Bingo server running.';}}
$('create').onclick=()=>connectAndSend({type:'tiles_create',name:$('name').value});$('join').onclick=()=>connectAndSend({type:'tiles_join',name:$('name').value,code:$('code').value});$('start').onclick=()=>send({type:'tiles_start'});
function showRoom(){$('room').classList.remove('hidden');$('roomcode').textContent=room.code;showPlayers();$('start').style.display=me.id===room.hostId?'block':'none';}
function showPlayers(list){if(list)room.players=list;$('players').innerHTML='';(room.players||[]).forEach(p=>{const d=document.createElement('div');d.className='player';d.innerHTML='<b>'+escapeHtml(p.name)+'</b><span>'+(p.progress||0)+'/36</span>'; $('players').appendChild(d);});}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function startLocal(){playing=true;held=[];matched=0;remaining=layout.map(t=>({...t}));$('room').classList.add('hidden');$('game').classList.remove('hidden');$('myname').textContent=me.name;$('slots').innerHTML='';for(let i=0;i<7;i++)$('slots').insertAdjacentHTML('beforeend','<div class="slot"></div>');render();updateStats();}
function free(t){return !remaining.some(q=>q.id!==t.id&&q.z>t.z&&Math.abs(q.x-t.x)<0.8&&Math.abs(q.y-t.y)<0.8);}
function render(){const b=$('board');b.innerHTML='';remaining.slice().sort((a,b)=>a.z-b.z).forEach(t=>{const d=document.createElement('button');d.className='tile'+(free(t)?'':' blocked');d.style.left=(8+t.x*16.8)+'%';d.style.top=(10+t.y*20+t.z*4)+'%';d.style.zIndex=10+t.z;d.innerHTML=svg(t.kind);d.disabled=!free(t)||!playing;d.onclick=()=>pick(t.id);b.appendChild(d);});$('slots').innerHTML='';for(let i=0;i<7;i++){const d=document.createElement('div');d.className='slot';if(held[i]!==undefined)d.innerHTML=svg(held[i].kind);$('slots').appendChild(d);}}
function pick(id){if(!playing)return;const i=remaining.findIndex(t=>t.id===id);if(i<0||!free(remaining[i]))return;const t=remaining.splice(i,1)[0];held.push(t);const matches=held.filter(q=>q.kind===t.kind);if(matches.length===3){const k=t.kind;held=held.filter(q=>q.kind!==k);matched+=3;}else if(held.length===7){remaining.push(...held);held=[];$('msg').textContent='7 slots full — all held tiles returned to the board!';}else $('msg').textContent='';if(remaining.length===0&&held.length===0){playing=false;send({type:'tiles_progress',progress:36});$('msg').textContent='You cleared the board!';}else send({type:'tiles_progress',progress:matched});render();updateStats();}
function updateStats(){const n=matched;$('myprogress').textContent=n+' / 36 cleared';$('oppbar').style.width=((room.players.find(p=>p.id!==me.id)?.progress||0)/36*100)+'%';const op=room.players.find(p=>p.id!==me.id);$('oppname').textContent=op?op.name:'Friend';$('oppprogress').textContent=(op?.progress||0)+' / 36 cleared';}
</script></body></html>`;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/tiles') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TILES_HTML);
    return;
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CLIENT_HTML);
    return;
  }

  if (urlPath === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
    res.end(MANIFEST_JSON);
    return;
  }

  if (urlPath === '/icon.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
    res.end(ICON_SVG);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(key + WS_MAGIC_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n'
  ].join('\r\n');

  socket.write(responseHeaders);

  const client = new WebSocketClient(socket);
  if ((req.url || '').split('?')[0] === '/tiles-ws') {
    client.onMessage = (text) => handleTileMessage(client, text);
    client.onClose = () => tileLeave(client);
    return;
  }
  activeClients.add(client);
  client.onMessage = (text) => handleClientMessage(client, text);
  client.onClose = () => {
    activeClients.delete(client);
    leaveCurrentRoom(client, false);
  };
});

/**
 * Discover all local IPv4 network addresses (Wi-Fi / Hotspot LAN IPs).
 */
function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push({ iface: name, address: net.address });
      }
    }
  }
  return results;
}

// Bind to 0.0.0.0 so all phones on the same Wi-Fi or hotspot can connect
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n====================================================');
  console.log('   BINGO 36 — Local Multiplayer Server Running!');
  console.log('====================================================');
  console.log(`   Localhost:   http://localhost:${PORT}`);

  const ips = getLocalIPv4Addresses();
  if (ips.length > 0) {
    console.log('\n   Open one of these URLs on every phone:');
    ips.forEach(({ iface, address }) => {
      console.log(`   -> http://${address}:${PORT}   (${iface})`);
    });
  } else {
    console.log('\n   Connect to a Wi-Fi network or turn on Mobile Hotspot');
    console.log('   so other phones can reach this device.');
  }
  console.log('\n   Press Ctrl+C to stop the server.');
  console.log('====================================================\n');
});