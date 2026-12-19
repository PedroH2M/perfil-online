const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3456;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DECKS_FILE = path.join(DATA_DIR, 'decks.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

const PLAYER_COLORS = [
  '#E63946', '#10B981', '#F59E0B', '#8B5CF6',
  '#3B82F6', '#EC4899', '#14B8A6', '#F97316'
];

// In-memory rooms + SSE clients
const rooms = new Map();

function ensureDecksFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DECKS_FILE)) fs.writeFileSync(DECKS_FILE, '[]', 'utf8');
}

function readDecks() {
  ensureDecksFile();
  try {
    const raw = fs.readFileSync(DECKS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function writeDecks(decks) {
  ensureDecksFile();
  fs.writeFileSync(DECKS_FILE, JSON.stringify(decks, null, 2), 'utf8');
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAnswer(guessText, card) {
  const g = normalizeText(guessText);
  if (!g) return false;
  const targets = [card.answer, ...(card.aliases || [])]
    .map(normalizeText)
    .filter(Boolean);
  return targets.some(t => t === g);
}

function generateId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function getNonMediatorPlayers(room) {
  const nonMed = room.players.filter(p => p.id !== room.mediatorId);
  return nonMed.length > 0 ? nonMed : room.players;
}

function getNextTurnPlayerId(room, currentId) {
  const pool = getNonMediatorPlayers(room);
  if (pool.length === 0) return null;
  const idx = pool.findIndex(p => p.id === currentId);
  return pool[(idx + 1) % pool.length].id;
}

function sanitizeRoomForPlayer(room, playerId) {
  const isMediator = room.mediatorId === playerId;
  const isRevealed = room.roundStatus === 'revealed';
  let cardPayload = null;

  if (room.currentCard) {
    const revealedTexts = {};
    for (const idx of room.revealedClues) {
      revealedTexts[idx] = room.currentCard.clues[idx];
    }
    if (isMediator || isRevealed) {
      cardPayload = {
        id: room.currentCard.id,
        category: room.currentCard.category,
        answer: room.currentCard.answer,
        aliases: room.currentCard.aliases || [],
        clues: room.currentCard.clues,
        revealedTexts,
        totalClues: room.currentCard.clues.length
      };
    } else {
      cardPayload = {
        id: room.currentCard.id,
        category: room.currentCard.category,
        answer: null,
        clues: null,
        revealedTexts,
        totalClues: room.currentCard.clues.length
      };
    }
  }

  return {
    code: room.code,
    deckId: room.deckId,
    deckName: room.deckName,
    totalCardsInDeck: room.deckCards.length,
    remainingCards: room.deckOrder.length,
    hostId: room.hostId,
    mediatorId: room.mediatorId,
    turnPlayerId: room.turnPlayerId || null,
    awaitingAnswerClue: typeof room.awaitingAnswerClue === 'number' ? room.awaitingAnswerClue : null,
    settings: room.settings,
    players: room.players,
    currentCard: cardPayload,
    revealedClues: room.revealedClues,
    roundStatus: room.roundStatus,
    roundWinner: room.roundWinner,
    guesses: room.guesses.slice(-40),
    roundNumber: room.roundNumber,
    history: room.history.slice(-20)
  };
}

function broadcastRoom(room) {
  for (const client of room.clients) {
    try {
      const payload = JSON.stringify(sanitizeRoomForPlayer(room, client.playerId));
      client.res.write(`event: state\ndata: ${payload}\n\n`);
    } catch {
      // Ignore closed streams
    }
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache'
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 10 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

function finishRoundWithWinner(room, winnerPlayer) {
  const totalClues = room.currentCard ? room.currentCard.clues.length : 20;
  const opened = room.revealedClues.length;
  const winnerPoints = Math.max(1, totalClues - opened);
  const mediatorPoints = opened;

  winnerPlayer.score += winnerPoints;
  winnerPlayer.position = Math.min(40, (winnerPlayer.position || 0) + winnerPoints);
  const mediator = room.players.find(p => p.id === room.mediatorId);
  if (mediator && mediator.id !== winnerPlayer.id) {
    mediator.score += mediatorPoints;
    mediator.position = Math.min(40, (mediator.position || 0) + mediatorPoints);
  }

  room.roundStatus = 'revealed';
  room.roundWinner = {
    playerId: winnerPlayer.id,
    playerName: winnerPlayer.name,
    points: winnerPoints,
    mediatorName: mediator ? mediator.name : '',
    mediatorPoints: mediator && mediator.id !== winnerPlayer.id ? mediatorPoints : 0,
    cluesOpened: opened
  };

  room.history.push({
    round: room.roundNumber,
    answer: room.currentCard.answer,
    category: room.currentCard.category,
    winnerName: winnerPlayer.name,
    winnerPoints,
    mediatorName: mediator ? mediator.name : '',
    mediatorPoints: mediator && mediator.id !== winnerPlayer.id ? mediatorPoints : 0,
    cluesOpened: opened
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  // --- DECKS API ---
  if (pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, mode: 'node', rooms: rooms.size });
  }

  if (pathname === '/api/decks' && req.method === 'GET') {
    return sendJson(res, 200, readDecks());
  }

  if (pathname === '/api/decks' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const decks = readDecks();
      const newDeck = {
        id: body.id || generateId('deck'),
        name: String(body.name || 'Novo Deck').trim(),
        description: String(body.description || '').trim(),
        author: String(body.author || 'Comunidade').trim(),
        tags: Array.isArray(body.tags) ? body.tags : [],
        createdAt: new Date().toISOString(),
        cards: Array.isArray(body.cards) ? body.cards.map(c => ({
          id: c.id || generateId('card'),
          category: c.category || 'Coisa',
          answer: String(c.answer || '').trim(),
          aliases: Array.isArray(c.aliases) ? c.aliases : [],
          clues: Array.isArray(c.clues) ? c.clues.slice(0, 20) : []
        })) : []
      };
      decks.unshift(newDeck);
      writeDecks(decks);
      return sendJson(res, 201, newDeck);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const deckMatch = pathname.match(/^\/api\/decks\/([^/]+)$/);
  if (deckMatch) {
    const deckId = decodeURIComponent(deckMatch[1]);
    if (req.method === 'PUT') {
      try {
        const body = await parseBody(req);
        const decks = readDecks();
        const idx = decks.findIndex(d => d.id === deckId);
        if (idx === -1) return sendJson(res, 404, { error: 'Deck não encontrado' });
        decks[idx] = {
          ...decks[idx],
          name: body.name !== undefined ? String(body.name).trim() : decks[idx].name,
          description: body.description !== undefined ? String(body.description).trim() : decks[idx].description,
          author: body.author !== undefined ? String(body.author).trim() : decks[idx].author,
          tags: Array.isArray(body.tags) ? body.tags : decks[idx].tags,
          cards: Array.isArray(body.cards) ? body.cards : decks[idx].cards,
          updatedAt: new Date().toISOString()
        };
        writeDecks(decks);
        return sendJson(res, 200, decks[idx]);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'DELETE') {
      const decks = readDecks();
      const filtered = decks.filter(d => d.id !== deckId);
      if (filtered.length === decks.length) {
        return sendJson(res, 404, { error: 'Deck não encontrado' });
      }
      writeDecks(filtered);
      return sendJson(res, 200, { deleted: deckId });
    }
  }

  // --- ROOMS API ---
  if (pathname === '/api/rooms' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const decks = readDecks();
      const deck = decks.find(d => d.id === body.deckId) || decks[0];
      if (!deck || !deck.cards || deck.cards.length === 0) {
        return sendJson(res, 400, { error: 'Selecione um deck com pelo menos 1 carta.' });
      }
      const code = generateRoomCode();
      const playerId = generateId('p');
      const playerName = String(body.playerName || 'Anfitrião').trim().slice(0, 24) || 'Anfitrião';

      const room = {
        code,
        deckId: deck.id,
        deckName: deck.name,
        deckCards: deck.cards,
        deckOrder: shuffleArray(deck.cards.map(c => c.id)),
        hostId: playerId,
        mediatorId: playerId,
        turnPlayerId: null,
        awaitingAnswerClue: null,
        settings: {
          allowPlayersReveal: body.settings?.allowPlayersReveal !== false,
          autoApproveExact: body.settings?.autoApproveExact !== false,
          rotateMediator: body.settings?.rotateMediator !== false,
          responseTimeSec: Math.max(0, Math.min(300, Number(body.settings?.responseTimeSec ?? 30) || 0))
        },
        players: [{
          id: playerId,
          name: playerName,
          score: 0,
          position: 0,
          color: PLAYER_COLORS[0],
          connected: true
        }],
        currentCard: null,
        revealedClues: [],
        roundStatus: 'waiting',
        roundWinner: null,
        guesses: [],
        roundNumber: 0,
        history: [],
        clients: new Set()
      };

      rooms.set(code, room);
      return sendJson(res, 201, {
        code,
        playerId,
        room: sanitizeRoomForPlayer(room, playerId)
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const roomJoinMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/join$/);
  if (roomJoinMatch && req.method === 'POST') {
    const code = roomJoinMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'Sala não encontrada. Verifique o código!' });

    try {
      const body = await parseBody(req);
      const playerName = String(body.playerName || 'Jogador').trim().slice(0, 24) || 'Jogador';
      let player = body.playerId ? room.players.find(p => p.id === body.playerId) : null;

      if (player) {
        player.connected = true;
        if (playerName) player.name = playerName;
      } else {
        const playerId = generateId('p');
        player = {
          id: playerId,
          name: playerName,
          score: 0,
          position: 0,
          color: PLAYER_COLORS[room.players.length % PLAYER_COLORS.length],
          connected: true
        };
        room.players.push(player);
        if (room.roundStatus === 'playing' && (!room.turnPlayerId || room.turnPlayerId === room.mediatorId)) {
          room.turnPlayerId = player.id;
        }
      }

      broadcastRoom(room);
      return sendJson(res, 200, {
        code,
        playerId: player.id,
        room: sanitizeRoomForPlayer(room, player.id)
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const roomEventsMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/events$/);
  if (roomEventsMatch && req.method === 'GET') {
    const code = roomEventsMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });

    const playerId = urlObj.searchParams.get('playerId') || '';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });

    const client = { res, playerId };
    room.clients.add(client);

    const player = room.players.find(p => p.id === playerId);
    if (player && !player.connected) {
      player.connected = true;
      broadcastRoom(room);
    } else {
      const initPayload = JSON.stringify(sanitizeRoomForPlayer(room, playerId));
      res.write(`event: state\ndata: ${initPayload}\n\n`);
    }

    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }, 20000);

    req.on('close', () => {
      clearInterval(ping);
      room.clients.delete(client);
    });
    return;
  }

  const roomActionMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/action$/);
  if (roomActionMatch && req.method === 'POST') {
    const code = roomActionMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });

    try {
      const { playerId, type, payload = {} } = await parseBody(req);
      const actor = room.players.find(p => p.id === playerId);
      if (!actor && type !== 'move_piece') return sendJson(res, 403, { error: 'Jogador não pertence à sala' });

      const isMediator = actor ? room.mediatorId === playerId : false;
      const isHost = actor ? room.hostId === playerId : false;

      if (type === 'draw_card') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Apenas o mediador pode puxar carta.' });
        if (room.currentCard && room.settings.rotateMediator && room.players.length > 1 && payload.rotate !== false) {
          const curIdx = room.players.findIndex(p => p.id === room.mediatorId);
          const nextIdx = (curIdx + 1) % room.players.length;
          room.mediatorId = room.players[nextIdx].id;
        }
        if (room.deckOrder.length === 0) {
          room.deckOrder = shuffleArray(room.deckCards.map(c => c.id));
        }
        let chosenId = null;
        if (payload.category && payload.category !== 'Todas') {
          const idx = room.deckOrder.findIndex(id => {
            const c = room.deckCards.find(card => card.id === id);
            return c && c.category === payload.category;
          });
          if (idx !== -1) {
            chosenId = room.deckOrder.splice(idx, 1)[0];
          }
        }
        if (!chosenId) {
          chosenId = room.deckOrder.shift();
        }
        const card = room.deckCards.find(c => c.id === chosenId) || room.deckCards[0];
        room.currentCard = card;
        room.revealedClues = [];
        room.roundStatus = 'playing';
        room.roundWinner = null;
        room.guesses = [];
        room.roundNumber += 1;
        room.turnPlayerId = getNextTurnPlayerId(room, room.mediatorId);
        room.awaitingAnswerClue = null;
      } else if (type === 'reveal_clue') {
        if (room.roundStatus !== 'playing' || !room.currentCard) {
          return sendJson(res, 400, { error: 'Nenhuma carta em jogo.' });
        }
        if (!room.turnPlayerId) {
          room.turnPlayerId = getNextTurnPlayerId(room, room.mediatorId);
        }
        const turnPlayer = room.players.find(p => p.id === room.turnPlayerId);
        const isMyTurn = room.turnPlayerId === playerId;
        const hasOtherGuessers = room.players.some(p => p.id !== room.mediatorId);
        if (hasOtherGuessers && !isMyTurn) {
          return sendJson(res, 403, { error: `Só ${turnPlayer ? turnPlayer.name : 'o jogador da vez'} pode escolher a dica agora!` });
        }
        if (!isMediator && !room.settings.allowPlayersReveal) {
          return sendJson(res, 403, { error: 'Apenas o mediador pode abrir dicas nesta sala.' });
        }
        const total = room.currentCard.clues.length;
        let idx = payload.index;
        if (payload.random) {
          const available = [];
          for (let i = 0; i < total; i++) {
            if (!room.revealedClues.includes(i)) available.push(i);
          }
          if (available.length > 0) {
            idx = available[Math.floor(Math.random() * available.length)];
          }
        }
        if (typeof idx === 'number' && idx >= 0 && idx < total && !room.revealedClues.includes(idx)) {
          room.revealedClues.push(idx);
          room.awaitingAnswerClue = idx;
        }
      } else if (type === 'guess') {
        if (room.roundStatus !== 'playing' || !room.currentCard) {
          return sendJson(res, 400, { error: 'Rodada não está ativa.' });
        }
        if (isMediator) {
          return sendJson(res, 403, { error: 'O mediador já sabe a resposta!' });
        }
        if (room.turnPlayerId && room.turnPlayerId !== room.mediatorId && actor.id !== room.turnPlayerId) {
          const turnPlayer = room.players.find(p => p.id === room.turnPlayerId);
          return sendJson(res, 403, { error: `Só ${turnPlayer ? turnPlayer.name : 'o jogador da vez'} pode responder agora!` });
        }
        const text = String(payload.text || '').trim().slice(0, 120);
        if (!text) return sendJson(res, 400, { error: 'Digite uma resposta.' });

        const isCorrect = room.settings.autoApproveExact && matchesAnswer(text, room.currentCard);
        room.guesses.push({
          id: generateId('g'),
          playerId: actor.id,
          playerName: actor.name,
          playerColor: actor.color,
          text,
          correct: isCorrect,
          ts: Date.now()
        });

        if (isCorrect) {
          room.awaitingAnswerClue = null;
          finishRoundWithWinner(room, actor);
        } else {
          room.awaitingAnswerClue = null;
          room.turnPlayerId = getNextTurnPlayerId(room, actor.id);
        }
      } else if (type === 'pass_turn') {
        const isMyTurn = room.turnPlayerId === playerId;
        if (!isMyTurn && !isMediator && !isHost) {
          return sendJson(res, 403, { error: 'Apenas o jogador da vez ou mediador pode passar o turno.' });
        }
        room.awaitingAnswerClue = null;
        if (payload.targetPlayerId && room.players.some(p => p.id === payload.targetPlayerId)) {
          room.turnPlayerId = payload.targetPlayerId;
        } else {
          room.turnPlayerId = getNextTurnPlayerId(room, room.turnPlayerId || room.mediatorId);
        }
      } else if (type === 'approve_guess') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Apenas o mediador pode validar palpites.' });
        if (room.roundStatus !== 'playing') return sendJson(res, 400, { error: 'Rodada já encerrada.' });
        const guess = room.guesses.find(g => g.id === payload.guessId);
        if (guess) {
          guess.correct = true;
          const winner = room.players.find(p => p.id === guess.playerId);
          if (winner) finishRoundWithWinner(room, winner);
        }
      } else if (type === 'award_player') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Apenas o mediador pode atribuir ponto.' });
        if (room.roundStatus !== 'playing') return sendJson(res, 400, { error: 'Rodada já encerrada.' });
        const winner = room.players.find(p => p.id === payload.targetPlayerId);
        if (winner) finishRoundWithWinner(room, winner);
      } else if (type === 'give_up_reveal') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Apenas o mediador pode revelar.' });
        if (room.currentCard && room.roundStatus === 'playing') {
          room.roundStatus = 'revealed';
          room.roundWinner = null;
          room.history.push({
            round: room.roundNumber,
            answer: room.currentCard.answer,
            category: room.currentCard.category,
            winnerName: 'Ninguém acertou',
            winnerPoints: 0,
            mediatorName: room.players.find(p => p.id === room.mediatorId)?.name || '',
            mediatorPoints: 0,
            cluesOpened: room.revealedClues.length
          });
        }
      } else if (type === 'pass_mediator') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Sem permissão.' });
        const target = room.players.find(p => p.id === payload.targetPlayerId);
        if (target) room.mediatorId = target.id;
      } else if (type === 'change_deck') {
        if (!isMediator && !isHost) return sendJson(res, 403, { error: 'Sem permissão.' });
        const decks = readDecks();
        const deck = decks.find(d => d.id === payload.deckId);
        if (deck && deck.cards.length > 0) {
          room.deckId = deck.id;
          room.deckName = deck.name;
          room.deckCards = deck.cards;
          room.deckOrder = shuffleArray(deck.cards.map(c => c.id));
          room.currentCard = null;
          room.revealedClues = [];
          room.roundStatus = 'waiting';
          room.roundWinner = null;
          room.guesses = [];
        }
      } else if (type === 'update_settings') {
        if (!isHost && !isMediator) return sendJson(res, 403, { error: 'Sem permissão.' });
        room.settings = { ...room.settings, ...payload };
      } else if (type === 'move_piece') {
        const targetId = payload.targetPlayerId || playerId;
        const target = room.players.find(p => p.id === targetId);
        if (target) {
          const nextPos = Math.max(0, Math.min(40, Number(payload.position) || 0));
          target.position = nextPos;
        }
      } else if (type === 'reset_scores') {
        if (!isHost) return sendJson(res, 403, { error: 'Apenas o anfitrião pode zerar placar.' });
        room.players.forEach(p => { p.score = 0; p.position = 0; });
        room.history = [];
        room.roundNumber = 0;
        room.deckOrder = shuffleArray(room.deckCards.map(c => c.id));
      }

      broadcastRoom(room);
      return sendJson(res, 200, { room: sanitizeRoomForPlayer(room, playerId) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const roomGetMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
  if (roomGetMatch && req.method === 'GET') {
    const code = roomGetMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'Sala não encontrada' });
    const playerId = urlObj.searchParams.get('playerId') || '';
    return sendJson(res, 200, sanitizeRoomForPlayer(room, playerId));
  }

  // --- STATIC FILES ---
  let safePath = pathname === '/' ? '/index.html' : pathname;
  safePath = path.normalize(safePath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  PERFIL ONLINE rodando em http://localhost:${PORT}\n`);
});
