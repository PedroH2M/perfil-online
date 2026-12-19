(() => {
  'use strict';

  const STORAGE_DECKS_KEY = 'perfil_online_decks_v4';
  const STORAGE_QP_PLAYERS = 'perfil_online_qp_players_v3';
  const STORAGE_PLAYER_NAME = 'perfil_online_player_name_v1';
  const STORAGE_GEMINI_KEY = 'perfil_online_gemini_key_v1';
  const STORAGE_SOUND_KEY = 'perfil_online_sound_v1';
  const STORAGE_RESPONSE_TIME = 'perfil_online_response_time_v1';
  const RAILWAY_BACKEND_URL = 'https://perfil-backend-production.up.railway.app';
  const IS_LOCAL_HOST = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) || window.location.hostname.endsWith('.up.railway.app');
  const API_BASE = IS_LOCAL_HOST ? '' : RAILWAY_BACKEND_URL;

  const CATEGORIES = ['Pessoa', 'Lugar', 'Coisa', 'Ano', 'Digital'];
  const PAWN_COLORS = ['#ff4b33', '#2563eb', '#16a34a', '#eab308', '#8b5cf6', '#ec4899', '#0d9488', '#f97316'];
  const boardSyncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('perfil_board_sync') : null;

  const CATEGORY_SAY = {
    Pessoa: 'Diga: Eu sou uma <strong>PESSOA</strong>',
    Lugar: 'Diga: Eu sou um <strong>LUGAR</strong>',
    Coisa: 'Diga: Eu sou uma <strong>COISA</strong>',
    Ano: 'Diga: Eu sou um <strong>ANO</strong>',
    Digital: 'Diga: Eu sou <strong>DIGITAL</strong>'
  };

  // ==================== TACTILE GAME SOUND FX (WEB AUDIO) ====================
  const sfx = {
    enabled: loadLocal(STORAGE_SOUND_KEY, true),
    ctx: null,
    getCtx() {
      if (!this.enabled) return null;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx) this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return this.ctx;
    },
    tone(freq, dur, type = 'triangle', gainVal = 0.08, delay = 0) {
      const ctx = this.getCtx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    },
    slip() {
      const ctx = this.getCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.exponentialRampToValueAtTime(480, now + 0.11);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.07, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    },
    pop() {
      this.tone(520, 0.07, 'triangle', 0.075, 0);
      this.tone(680, 0.06, 'sine', 0.05, 0.035);
    },
    action() {
      this.tone(440, 0.11, 'square', 0.05, 0);
      this.tone(587, 0.14, 'square', 0.055, 0.09);
      this.tone(784, 0.18, 'triangle', 0.07, 0.18);
    },
    win() {
      this.tone(523.25, 0.12, 'triangle', 0.08, 0);
      this.tone(659.25, 0.12, 'triangle', 0.08, 0.09);
      this.tone(783.99, 0.14, 'triangle', 0.08, 0.18);
      this.tone(1046.5, 0.28, 'triangle', 0.09, 0.28);
    }
  };

  // ==================== APP STATE ====================
  const state = {
    serverOnline: false,
    decks: [],
    activeView: 'home',

    qp: {
      deckId: null,
      categoryFilter: 'Todas',
      remainingIds: [],
      currentCard: null,
      cardNumber: 0,
      revealedClues: [],
      answerVisible: false,
      animateRise: false,
      selectedPawnId: 'qp1',
      turnPlayerId: 'qp1',
      responseTimeSec: Number(loadLocal(STORAGE_RESPONSE_TIME, 30)) || 0,
      players: loadLocal(STORAGE_QP_PLAYERS, [
        { id: 'qp1', name: 'Jogador 1', score: 0, position: 0, color: '#ff4b33' },
        { id: 'qp2', name: 'Jogador 2', score: 0, position: 0, color: '#2563eb' }
      ])
    },

    room: {
      code: null,
      playerId: null,
      selectedPawnId: null,
      data: null,
      eventSource: null,
      mediatorBlurAnswer: false,
      lastRevealedRound: 0,
      lastCardId: null,
      lastRevealedCount: 0
    },

    editor: {
      isNew: false,
      deckDraft: null,
      selectedCardIndex: -1,
      cardFilter: ''
    },

    validatedImportDeck: null
  };

  // ==================== HELPERS ====================
  function $(id) { return document.getElementById(id); }

  function loadLocal(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveLocal(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
      if (key === STORAGE_QP_PLAYERS) {
        boardSyncChannel?.postMessage({ type: 'local_players_updated', players: val });
      }
    } catch { /* ignore */ }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function uid(prefix = 'id') {
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function shuffle(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function isActionClue(text) {
    const t = String(text || '').trim().toLowerCase();
    return (
      /^avance\s+\d+\s+casa/.test(t) ||
      /^volte\s+\d+\s+casa/.test(t) ||
      /^perca\s+(a|sua)\s+vez/.test(t) ||
      /^escolha\s+\d+\s+jogador/.test(t)
    );
  }

  function categorySayHtml(cat) {
    return CATEGORY_SAY[cat] || `Diga: Eu sou <strong>${escapeHtml((cat || 'PERFIL').toUpperCase())}</strong>`;
  }

  function normalizeAnswerText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function matchesCardAnswer(guessText, card) {
    if (!card) return false;
    const g = normalizeAnswerText(guessText);
    if (!g) return false;
    const targets = [card.answer, ...(card.aliases || [])].map(normalizeAnswerText).filter(Boolean);
    return targets.some(t => t === g);
  }

  function getActiveQpTurnPlayer() {
    if (!state.qp.players || state.qp.players.length === 0) return null;
    let p = state.qp.players.find(x => x.id === state.qp.turnPlayerId);
    if (!p) {
      p = state.qp.players[0];
      state.qp.turnPlayerId = p.id;
    }
    return p;
  }

  function advanceQpTurn() {
    if (!state.qp.players || state.qp.players.length === 0) return null;
    const idx = state.qp.players.findIndex(x => x.id === state.qp.turnPlayerId);
    const next = state.qp.players[(idx + 1) % state.qp.players.length];
    state.qp.turnPlayerId = next.id;
    return next;
  }

  let cluePopupRandomHandler = null;
  let cluePopupAnswerHandler = null;
  let cluePopupPassHandler = null;
  let clueTimerInterval = null;

  function stopClueTimer() {
    if (clueTimerInterval) {
      clearInterval(clueTimerInterval);
      clueTimerInterval = null;
    }
  }

  function closeCluePopup() {
    stopClueTimer();
    $('modal-clue-popup')?.classList.add('hidden');
  }

  function startClueTimer(totalSec, onExpire) {
    stopClueTimer();
    const timerEl = $('clue-popup-timer');
    const barWrap = $('clue-popup-timer-bar-wrap');
    const barEl = $('clue-popup-timer-bar');
    if (!timerEl || !barWrap || !barEl) return;

    const secs = Math.max(0, Number(totalSec) || 0);
    if (secs <= 0) {
      timerEl.classList.add('hidden');
      barWrap.classList.add('hidden');
      return;
    }

    timerEl.classList.remove('hidden', 'is-urgent');
    barWrap.classList.remove('hidden');
    let remainingMs = secs * 1000;
    const startTs = Date.now();
    const endTs = startTs + remainingMs;

    const paint = () => {
      remainingMs = Math.max(0, endTs - Date.now());
      const remSec = Math.ceil(remainingMs / 1000);
      timerEl.textContent = `${remSec}s`;
      timerEl.classList.toggle('is-urgent', remSec <= 5 && remSec > 0);
      barEl.style.width = `${(remainingMs / (secs * 1000)) * 100}%`;
      if (remainingMs <= 0) {
        stopClueTimer();
        if (typeof onExpire === 'function') onExpire();
      }
    };
    paint();
    clueTimerInterval = setInterval(paint, 120);
  }

  function showCluePopup({
    index,
    text,
    category,
    openedCount,
    totalClues = 20,
    turnPlayerName = '',
    canAnswer = false,
    waitMessage = '',
    timerSec = 0,
    onSubmitAnswer = null,
    onPassTurn = null,
    onTimeout = null,
    onRandom = null
  }) {
    const modal = $('modal-clue-popup');
    const cardEl = $('clue-popup-card');
    const badgeEl = $('clue-popup-number');
    const catEl = $('clue-popup-category');
    const textEl = $('clue-popup-text');
    const statsEl = $('clue-popup-stats');
    const turnStrip = $('clue-popup-turn-strip');
    const answerZone = $('clue-popup-answer-zone');
    const answerInput = $('clue-popup-answer-input');
    const feedbackEl = $('clue-popup-answer-feedback');
    const waitNote = $('clue-popup-wait-note');
    const passBtn = $('clue-popup-pass-btn');
    const randomBtn = $('clue-popup-random-btn');
    if (!modal || !cardEl) return;

    const isAct = isActionClue(text);
    const numStr = String(index + 1).padStart(2, '0');
    const guesserPts = Math.max(1, totalClues - openedCount);
    const mediatorPts = openedCount;

    cardEl.classList.toggle('is-action', isAct);
    cardEl.style.animation = 'none';
    void cardEl.offsetWidth;
    cardEl.style.animation = '';

    badgeEl.textContent = isAct ? `AÇÃO #${numStr}` : `DICA #${numStr}`;
    catEl.textContent = category ? category.toUpperCase() : 'PERFIL';
    textEl.textContent = text || '';
    statsEl.innerHTML = `
      <span>Acertador <strong>+${guesserPts} casas</strong></span>
      <span>${openedCount}/${totalClues}</span>
      <span>Mediador <strong>+${mediatorPts}</strong></span>
    `;

    if (turnPlayerName) {
      turnStrip.classList.remove('hidden');
      turnStrip.textContent = isAct
        ? `Carta de ação sorteada por ${turnPlayerName}`
        : `Vez de ${turnPlayerName} responder`;
    } else {
      turnStrip.classList.add('hidden');
    }

    feedbackEl.classList.add('hidden');
    feedbackEl.className = 'clue-popup-feedback hidden';
    feedbackEl.textContent = '';

    cluePopupAnswerHandler = onSubmitAnswer;
    cluePopupPassHandler = onPassTurn;
    cluePopupRandomHandler = onRandom;

    if (!isAct && canAnswer && onSubmitAnswer) {
      answerZone.classList.remove('hidden');
      waitNote.classList.add('hidden');
      answerInput.value = '';
      answerInput.disabled = false;
      answerInput.placeholder = turnPlayerName ? `Resposta de ${turnPlayerName}...` : 'Qual é a sua resposta?';
      setTimeout(() => answerInput.focus(), 80);
    } else if (!isAct && waitMessage) {
      answerZone.classList.add('hidden');
      waitNote.classList.remove('hidden');
      waitNote.textContent = waitMessage;
    } else {
      answerZone.classList.add('hidden');
      waitNote.classList.add('hidden');
    }

    if (passBtn) {
      passBtn.classList.toggle('hidden', !onPassTurn);
      passBtn.textContent = isAct ? 'Próximo jogador' : 'Passar vez';
    }
    if (randomBtn) {
      randomBtn.classList.toggle('hidden', !onRandom || openedCount >= totalClues || Boolean(onSubmitAnswer));
    }

    modal.classList.remove('hidden');

    if (!isAct && timerSec > 0 && (canAnswer || waitMessage)) {
      startClueTimer(timerSec, () => {
        if (typeof onTimeout === 'function') {
          onTimeout();
        } else {
          toast('Tempo esgotado!', 'info');
        }
      });
    } else {
      stopClueTimer();
      $('clue-popup-timer')?.classList.add('hidden');
      $('clue-popup-timer-bar-wrap')?.classList.add('hidden');
    }
  }

  function toast(msg, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  function launchConfetti() {
    const layer = $('confetti-layer');
    const colors = ['#ff4b33', '#161822', '#ff9c8e', '#16a34a', '#fbbf24'];
    for (let i = 0; i < 50; i++) {
      const piece = document.createElement('div');
      piece.className = 'confetti-piece';
      piece.style.left = `${Math.random() * 100}%`;
      piece.style.background = colors[i % colors.length];
      piece.style.animationDuration = `${1.3 + Math.random() * 1.4}s`;
      piece.style.animationDelay = `${Math.random() * 0.22}s`;
      layer.appendChild(piece);
      setTimeout(() => piece.remove(), 3000);
    }
  }

  async function apiFetch(url, options = {}) {
    const fullUrl = url.startsWith('http') ? url : `${API_BASE}${url}`;
    const res = await fetch(fullUrl, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
    return data;
  }

  function getDeckById(id) {
    return state.decks.find(d => d.id === id) || state.decks[0] || null;
  }

  function countCategories(cards) {
    const counts = { Pessoa: 0, Lugar: 0, Coisa: 0, Ano: 0, Digital: 0 };
    (cards || []).forEach(c => {
      if (counts[c.category] !== undefined) counts[c.category]++;
    });
    return counts;
  }

  function updateSoundButtonUI() {
    const btn = $('btn-sound-toggle');
    if (!btn) return;
    btn.classList.toggle('muted', !sfx.enabled);
    btn.setAttribute('aria-pressed', String(sfx.enabled));
    btn.querySelector('.icon-sound-on')?.classList.toggle('hidden', !sfx.enabled);
    btn.querySelector('.icon-sound-off')?.classList.toggle('hidden', sfx.enabled);
  }

  // ==================== SWIPE / "SLIPAR" PHYSICS ENGINE ====================
  function attachSwipeDeck(stageEl, { enabled = true, onSwipeComplete, tapToComplete = false }) {
    const shell = stageEl.querySelector('.swipe-card-shell');
    if (!shell || !enabled) return;

    const under1 = stageEl.querySelector('.under-card-1');
    const stampLeft = shell.querySelector('.swipe-stamp-left');
    const stampRight = shell.querySelector('.swipe-stamp-right');

    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let dx = 0;
    let dy = 0;
    let dragging = false;
    let axisLocked = null;
    let animatingOut = false;

    function updateUnderCard(progress) {
      if (!under1) return;
      const p = Math.min(1, Math.max(0, progress));
      const scale = 0.96 + 0.04 * p;
      const ty = 8 - 8 * p;
      under1.style.transition = 'none';
      under1.style.transform = `translateY(${ty}px) scale(${scale})`;
    }

    function resetUnderCard() {
      if (!under1) return;
      under1.style.transition = '';
      under1.style.transform = '';
    }

    function triggerFlyOut(direction = 'right') {
      if (animatingOut) return;
      animatingOut = true;
      sfx.slip();
      shell.classList.remove('is-dragging');
      shell.classList.add(direction === 'left' ? 'fly-left' : 'fly-right');
      if (under1) {
        under1.style.transition = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';
        under1.style.transform = 'translateY(0px) scale(1)';
      }
      setTimeout(() => onSwipeComplete(direction), 245);
    }

    stageEl._triggerSlipOut = triggerFlyOut;

    shell.addEventListener('pointerdown', ev => {
      if (animatingOut) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      if (!tapToComplete && ev.target.closest('button, input, select, textarea, a, [data-qp-clue], [data-room-clue]')) {
        return;
      }
      pointerId = ev.pointerId;
      startX = ev.clientX;
      startY = ev.clientY;
      startTime = Date.now();
      dx = 0;
      dy = 0;
      dragging = false;
      axisLocked = null;
    });

    shell.addEventListener('pointermove', ev => {
      if (pointerId !== ev.pointerId || animatingOut) return;
      const curDx = ev.clientX - startX;
      const curDy = ev.clientY - startY;

      if (!axisLocked) {
        if (Math.abs(curDx) < 10 && Math.abs(curDy) < 10) return;
        if (Math.abs(curDx) > Math.abs(curDy) * 1.15) {
          axisLocked = 'x';
          dragging = true;
          shell.classList.add('is-dragging');
          try { shell.setPointerCapture(pointerId); } catch { /* ignore */ }
        } else {
          axisLocked = 'y';
          return;
        }
      }

      if (axisLocked !== 'x') return;
      ev.preventDefault();
      dx = curDx;
      dy = curDy;

      const rot = Math.max(-14, Math.min(14, dx * 0.045));
      shell.style.transform = `translate3d(${dx}px, ${dy * 0.14}px, 0) rotate(${rot}deg)`;

      const progress = Math.min(1, Math.abs(dx) / 110);
      updateUnderCard(progress);

      if (stampLeft && stampRight) {
        if (dx > 18) {
          stampLeft.style.opacity = String(progress);
          stampRight.style.opacity = '0';
        } else if (dx < -18) {
          stampRight.style.opacity = String(progress);
          stampLeft.style.opacity = '0';
        } else {
          stampLeft.style.opacity = '0';
          stampRight.style.opacity = '0';
        }
      }
    });

    function finishDrag(ev) {
      if (pointerId !== ev.pointerId || animatingOut) return;
      const elapsed = Math.max(1, Date.now() - startTime);
      const velocity = Math.abs(dx) / elapsed;
      const wasTap = !dragging && Math.abs(ev.clientX - startX) < 10 && Math.abs(ev.clientY - startY) < 10;

      pointerId = null;

      if (wasTap && tapToComplete) {
        triggerFlyOut('right');
        return;
      }

      if (!dragging) return;
      dragging = false;
      shell.classList.remove('is-dragging');

      const passedThreshold = Math.abs(dx) > 85 || (velocity > 0.45 && Math.abs(dx) > 36);
      if (passedThreshold) {
        triggerFlyOut(dx >= 0 ? 'right' : 'left');
      } else {
        shell.style.transform = '';
        if (stampLeft) stampLeft.style.opacity = '0';
        if (stampRight) stampRight.style.opacity = '0';
        resetUnderCard();
      }
    }

    shell.addEventListener('pointerup', finishDrag);
    shell.addEventListener('pointercancel', finishDrag);
  }

  // ==================== NAVIGATION ====================
  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const target = $(`view-${viewName}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-tab, .bottom-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    window.scrollTo({ top: 0, behavior: 'instant' });

    if (viewName === 'quickplay') {
      ensureQuickPlayReady();
      renderQuickPlay();
    } else if (viewName === 'decks') {
      renderAllDecks();
    } else if (viewName === 'home') {
      renderHomeDecks();
    }
  }

  function updateRoomNavBadges(code) {
    const deskBtn = $('nav-active-room-desktop');
    const mobBtn = $('nav-active-room-mobile');
    document.querySelectorAll('.nav-room-code-text').forEach(el => {
      el.textContent = code || 'Sala';
    });
    if (code) {
      deskBtn?.classList.remove('hidden');
      mobBtn?.classList.remove('hidden');
    } else {
      deskBtn?.classList.add('hidden');
      mobBtn?.classList.add('hidden');
    }
  }

  // ==================== SERVER & DECKS SYNC ====================
  async function initServerAndDecks() {
    const pill = $('server-status-pill');
    try {
      await apiFetch('/api/health');
      state.serverOnline = true;
      pill.classList.add('online');
      pill.querySelector('.status-text').textContent = 'Ao vivo';

      const serverDecks = await apiFetch('/api/decks');
      if (Array.isArray(serverDecks) && serverDecks.length > 0) {
        state.decks = serverDecks;
      } else {
        state.decks = structuredClone(window.DEFAULT_PERFIL_DECKS || []);
      }
      saveLocal(STORAGE_DECKS_KEY, state.decks);
    } catch {
      state.serverOnline = false;
      pill.classList.remove('online');
      pill.querySelector('.status-text').textContent = 'Local';
      const cached = loadLocal(STORAGE_DECKS_KEY, null);
      state.decks = (Array.isArray(cached) && cached.length > 0)
        ? cached
        : structuredClone(window.DEFAULT_PERFIL_DECKS || []);
    }

    const totalCards = state.decks.reduce((acc, d) => acc + (d.cards || []).length, 0);
    const statsEl = $('hero-stats-line');
    if (statsEl) {
      statsEl.textContent = `${totalCards} cartas · 5 categorias · Tempo real`;
    }

    populateDeckSelects();
    renderHomeDecks();
    renderAllDecks();
    checkInviteUrl();
  }

  function populateDeckSelects() {
    const selects = [$('create-deck-select'), $('qp-deck-select'), $('room-deck-switcher')];
    selects.forEach(sel => {
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = state.decks.map(d =>
        `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)} (${(d.cards || []).length})</option>`
      ).join('');
      if (prev && state.decks.some(d => d.id === prev)) {
        sel.value = prev;
      }
    });
    if (!state.qp.deckId && state.decks[0]) {
      state.qp.deckId = state.decks[0].id;
    }
    if ($('qp-deck-select') && state.qp.deckId) {
      $('qp-deck-select').value = state.qp.deckId;
    }
  }

  function renderDeckCardHtml(deck, compact = false) {
    const cards = deck.cards || [];
    const cats = countCategories(cards);

    return `
      <article class="deck-card" data-deck-id="${escapeHtml(deck.id)}">
        <div class="deck-card-top">
          <h3>${escapeHtml(deck.name)}</h3>
          <span class="deck-count-badge">${cards.length} cartas</span>
        </div>
        <p class="deck-desc">${escapeHtml(deck.description || 'Deck personalizado de PERFIL.')}</p>
        <div class="deck-cat-counts">
          <span class="deck-cat-chip"><strong>${cats.Pessoa}</strong> Pessoa</span>
          <span class="deck-cat-chip"><strong>${cats.Lugar}</strong> Lugar</span>
          <span class="deck-cat-chip"><strong>${cats.Coisa}</strong> Coisa</span>
          <span class="deck-cat-chip"><strong>${cats.Ano}</strong> Ano</span>
          <span class="deck-cat-chip is-digital"><strong>${cats.Digital}</strong> Digital</span>
        </div>
        <div class="deck-card-actions">
          <button class="btn btn-accent btn-xs" data-action="play-deck" data-id="${escapeHtml(deck.id)}" type="button">Jogar Deck</button>
          <button class="btn btn-ink btn-xs" data-action="room-deck" data-id="${escapeHtml(deck.id)}" type="button">Abrir Sala</button>
          <button class="btn btn-outline btn-xs" data-action="edit-deck" data-id="${escapeHtml(deck.id)}" type="button">Editar</button>
          ${!compact ? `
            <button class="btn btn-ghost btn-xs" data-action="export-deck" data-id="${escapeHtml(deck.id)}" type="button">JSON</button>
            <button class="btn btn-danger-ghost btn-xs" data-action="delete-deck" data-id="${escapeHtml(deck.id)}" type="button">Excluir</button>
          ` : ''}
        </div>
      </article>
    `;
  }

  function renderHomeDecks() {
    const grid = $('home-decks-grid');
    if (!grid) return;
    grid.innerHTML = state.decks.slice(0, 6).map(d => renderDeckCardHtml(d, true)).join('');
  }

  function renderAllDecks() {
    const grid = $('all-decks-grid');
    if (!grid) return;
    const q = ($('decks-search-input')?.value || '').trim().toLowerCase();
    const filtered = state.decks.filter(d => {
      if (!q) return true;
      const inMeta = `${d.name} ${d.description} ${(d.tags || []).join(' ')}`.toLowerCase().includes(q);
      const inCards = (d.cards || []).some(c => `${c.answer} ${c.category}`.toLowerCase().includes(q));
      return inMeta || inCards;
    });
    const totalCards = filtered.reduce((s, d) => s + (d.cards || []).length, 0);
    $('decks-total-count').textContent = `${filtered.length} deck(s) · ${totalCards} cartas`;
    if (filtered.length === 0) {
      grid.innerHTML = `<div class="surface" style="grid-column:1/-1;text-align:center;padding:2rem;"><p class="muted-sm">Nenhum deck encontrado.</p></div>`;
      return;
    }
    grid.innerHTML = filtered.map(d => renderDeckCardHtml(d, false)).join('');
  }

  // ==================== QUICK PLAY (PHOTO-FAITHFUL ZEBRA CARD + SLIPAR) ====================
  function resetQuickPlayDeck(deckId) {
    state.qp.deckId = deckId;
    const deck = getDeckById(deckId);
    const cards = deck ? deck.cards || [] : [];
    state.qp.remainingIds = shuffle(cards.map(c => c.id));
    state.qp.currentCard = null;
    state.qp.cardNumber = 0;
    state.qp.revealedClues = [];
    state.qp.answerVisible = false;
    state.qp.animateRise = false;
    if ($('qp-deck-select')) $('qp-deck-select').value = deckId;
  }

  function ensureQuickPlayReady() {
    const deck = getDeckById(state.qp.deckId);
    if (!deck) return;
    if (state.qp.deckId !== deck.id || (state.qp.remainingIds.length === 0 && !state.qp.currentCard)) {
      resetQuickPlayDeck(deck.id);
    }
  }

  function drawQuickPlayCard() {
    const deck = getDeckById(state.qp.deckId);
    if (!deck || !deck.cards || deck.cards.length === 0) {
      toast('Este deck não possui cartas.', 'error');
      return;
    }
    if (state.qp.remainingIds.length === 0) {
      state.qp.remainingIds = shuffle(deck.cards.map(c => c.id));
      toast('Monte embaralhado novamente!', 'info');
    }

    let chosenId = null;
    if (state.qp.categoryFilter !== 'Todas') {
      const idx = state.qp.remainingIds.findIndex(id => {
        const c = deck.cards.find(x => x.id === id);
        return c && c.category === state.qp.categoryFilter;
      });
      if (idx !== -1) {
        chosenId = state.qp.remainingIds.splice(idx, 1)[0];
      } else {
        const matching = deck.cards.filter(c => c.category === state.qp.categoryFilter);
        if (matching.length === 0) {
          toast(`Nenhuma carta de ${state.qp.categoryFilter} neste deck.`, 'error');
          return;
        }
        chosenId = matching[Math.floor(Math.random() * matching.length)].id;
      }
    } else {
      chosenId = state.qp.remainingIds.shift();
    }

    const cardIndexInDeck = deck.cards.findIndex(c => c.id === chosenId);
    state.qp.currentCard = deck.cards[cardIndexInDeck] || deck.cards[0];
    state.qp.cardNumber = cardIndexInDeck >= 0 ? cardIndexInDeck + 1 : 1;
    state.qp.revealedClues = [];
    state.qp.answerVisible = false;
    state.qp.animateRise = true;
    renderQuickPlay();
  }

  function openQuickPlayCluePopup(index, isNew = false) {
    const card = state.qp.currentCard;
    if (!card) return;
    const clueText = card.clues[index];
    const isAct = isActionClue(clueText);
    const turnPlayer = getActiveQpTurnPlayer();
    const timerSec = Math.max(0, Number(state.qp.responseTimeSec) || 0);

    const handlePass = () => {
      stopClueTimer();
      const next = advanceQpTurn();
      closeCluePopup();
      if (next) toast(`Vez de ${next.name} escolher a próxima dica!`, 'info');
      renderQuickPlay();
    };

    const handleSubmit = guessText => {
      stopClueTimer();
      const fb = $('clue-popup-answer-feedback');
      if (matchesCardAnswer(guessText, card)) {
        const opened = state.qp.revealedClues.length;
        const winPts = Math.max(1, card.clues.length - opened);
        if (turnPlayer) {
          turnPlayer.score += winPts;
          turnPlayer.position = Math.min(40, (Number(turnPlayer.position) || 0) + winPts);
          saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
        }
        state.qp.answerVisible = true;
        sfx.win();
        launchConfetti();
        if (fb) {
          fb.className = 'clue-popup-feedback is-right';
          fb.textContent = `Acertou! Era "${card.answer}" (+${winPts} casas)!`;
        }
        renderQuickPlay();
        setTimeout(() => closeCluePopup(), 1400);
      } else {
        sfx.pop();
        const next = advanceQpTurn();
        if (fb) {
          fb.className = 'clue-popup-feedback is-wrong';
          fb.textContent = `Não é "${guessText}". Vez de ${next ? next.name : 'próximo jogador'}!`;
        }
        renderQuickPlay();
        setTimeout(() => closeCluePopup(), 1200);
      }
    };

    showCluePopup({
      index,
      text: clueText,
      category: card.category,
      openedCount: state.qp.revealedClues.length,
      totalClues: card.clues.length,
      turnPlayerName: turnPlayer ? turnPlayer.name : '',
      canAnswer: !isAct && isNew && Boolean(turnPlayer),
      waitMessage: '',
      timerSec: (!isAct && isNew) ? timerSec : 0,
      onSubmitAnswer: isNew ? handleSubmit : null,
      onPassTurn: isNew ? handlePass : null,
      onTimeout: isNew ? () => {
        sfx.action();
        const next = advanceQpTurn();
        toast(`Tempo esgotado! Vez de ${next ? next.name : 'próximo jogador'}.`, 'action');
        closeCluePopup();
        renderQuickPlay();
      } : null,
      onRandom: null
    });
  }

  function revealQuickPlayClue(index) {
    const card = state.qp.currentCard;
    if (!card || index < 0 || index >= card.clues.length) return;
    const isNew = !state.qp.revealedClues.includes(index);
    if (isNew) {
      state.qp.revealedClues.push(index);
      state.qp.animateRise = false;
      const clueText = card.clues[index];
      if (isActionClue(clueText)) sfx.action();
      else sfx.pop();
      renderQuickPlay();
    }
    openQuickPlayCluePopup(index, isNew);
  }

  function revealRandomQuickPlayClue() {
    const card = state.qp.currentCard;
    if (!card) return;
    const avail = [];
    for (let i = 0; i < card.clues.length; i++) {
      if (!state.qp.revealedClues.includes(i)) avail.push(i);
    }
    if (avail.length === 0) {
      toast('Todas as 20 linhas já foram abertas!', 'info');
      return;
    }
    revealQuickPlayClue(avail[Math.floor(Math.random() * avail.length)]);
  }

  function renderQuickPlay() {
    const deck = getDeckById(state.qp.deckId);
    const totalCards = deck ? (deck.cards || []).length : 0;
    const remaining = state.qp.remainingIds.length;
    $('qp-deck-counter').textContent = `${remaining}/${totalCards}`;

    renderQpBoard();
    renderQpPlayers();

    // Update Quick Play Turn Banner
    const turnBanner = $('qp-turn-banner');
    const turnPlayer = getActiveQpTurnPlayer();
    const timerInput = $('qp-response-time');
    if (timerInput && document.activeElement !== timerInput) {
      timerInput.value = String(state.qp.responseTimeSec ?? 30);
    }
    if (turnBanner) {
      if (turnPlayer) {
        turnBanner.classList.remove('hidden');
        turnBanner.classList.add('is-my-turn');
        turnBanner.innerHTML = `
          <div class="turn-banner-info">
            <span class="turn-dot"></span>
            <span>Turno de <strong>${escapeHtml(turnPlayer.name)}</strong> — escolha uma dica e responda</span>
          </div>
          <button class="btn btn-outline btn-xs" id="qp-skip-turn-btn" type="button">Passar vez</button>
        `;
        $('qp-skip-turn-btn')?.addEventListener('click', () => {
          const next = advanceQpTurn();
          if (next) toast(`Vez de ${next.name}!`, 'info');
          renderQuickPlay();
        });
      } else {
        turnBanner.classList.add('hidden');
      }
    }

    const container = $('qp-card-container');
    const card = state.qp.currentCard;

    // Face-down Deck Stack ready to pull
    if (!card) {
      const catLabel = state.qp.categoryFilter === 'Todas' ? 'TODAS AS CATEGORIAS' : `FILTRO: ${state.qp.categoryFilter.toUpperCase()}`;
      container.innerHTML = `
        <div class="swipe-deck-stage" id="qp-swipe-stage">
          <div class="under-card under-card-2"></div>
          <div class="under-card under-card-1"><span class="under-card-label">Próxima carta pronta</span></div>

          <div class="swipe-card-shell">
            <span class="swipe-stamp swipe-stamp-left">PUXAR CARTA →</span>
            <span class="swipe-stamp swipe-stamp-right">← PUXAR CARTA</span>
            <div class="deck-cover-card">
              <div class="deck-cover-pattern"></div>
              <div class="deck-cover-top mono">
                <span>${escapeHtml(catLabel)}</span>
                <span>${totalCards} CARTAS</span>
              </div>
              <div class="deck-cover-center">
                <div class="deck-cover-emblem">PERFIL</div>
                <p class="deck-cover-title">${escapeHtml(deck ? deck.name : 'Baralho PERFIL')}</p>
              </div>
              <div class="deck-cover-cue">
                <span>← Arraste ou toque para sacar →</span>
              </div>
            </div>
          </div>
        </div>
      `;

      attachSwipeDeck($('qp-swipe-stage'), {
        enabled: true,
        tapToComplete: true,
        onSwipeComplete: () => drawQuickPlayCard()
      });
      return;
    }

    const totalClues = card.clues.length;
    const opened = state.qp.revealedClues;
    const latestIdx = opened.length > 0 ? opened[opened.length - 1] : -1;
    const guesserPts = Math.max(1, totalClues - opened.length);
    const mediatorPts = opened.length;

    const zebraRowsHtml = card.clues.map((text, i) => {
      const num = `${i + 1}.`;
      const isOpen = opened.includes(i);
      const isLatest = i === latestIdx;
      const isAct = isActionClue(text);

      if (isOpen) {
        return `
          <li class="z-row opened clickable ${isAct ? 'is-action' : (isLatest ? 'latest' : '')}" data-qp-clue="${i}" role="button" tabindex="0" title="Toque para ver em popup">
            <span class="z-num">${num}</span>
            <span class="z-body">${escapeHtml(text)}</span>
            ${isAct ? '<em class="action-chip">AÇÃO</em>' : (isLatest ? '<span class="z-new-tag">NOVA</span>' : '')}
          </li>
        `;
      }
      return `
        <li class="z-row concealed clickable" data-qp-clue="${i}" role="button" tabindex="0">
          <span class="z-num">${num}</span>
          <span class="z-cover-pill">
            <span>Toque para abrir</span>
            <span class="mono">${String(i + 1).padStart(2, '0')}</span>
          </span>
        </li>
      `;
    }).join('');

    container.innerHTML = `
      <div class="swipe-deck-stage" id="qp-swipe-stage">
        <div class="under-card under-card-2"></div>
        <div class="under-card under-card-1"><span class="under-card-label">Próxima carta no monte</span></div>

        <div class="swipe-card-shell ${state.qp.animateRise ? 'card-rise-in' : ''}">
          <span class="swipe-stamp swipe-stamp-left">PRÓXIMA CARTA →</span>
          <span class="swipe-stamp swipe-stamp-right">← PRÓXIMA CARTA</span>

          <article class="photo-perfil-card">
            <div class="card-drag-strip">
              <span class="mono">#${String(state.qp.cardNumber).padStart(3, '0')}</span>
              <span class="drag-pill-handle"></span>
              <span>Deslize p/ próxima →</span>
            </div>

            <div class="photo-card-inner">
              <header class="photo-card-top">
                <div class="photo-cat-cell">${categorySayHtml(card.category)}</div>
                <button class="photo-ans-cell clickable-ans ${state.qp.answerVisible ? 'is-revealed' : ''}" id="qp-toggle-answer" type="button" title="Toque para espiar ou ocultar a resposta">
                  <span class="photo-ans-text ${state.qp.answerVisible ? '' : 'is-masked'}">${escapeHtml(card.answer)}</span>
                  <span class="ans-peek-chip">${state.qp.answerVisible ? 'OCULTAR' : 'VER'}</span>
                </button>
              </header>

              <ol class="zebra-clue-list">${zebraRowsHtml}</ol>

              <footer class="photo-card-footer mono">
                <span>Acertador <strong>+${guesserPts} casas</strong></span>
                <span>${opened.length}/${totalClues}</span>
                <span>Mediador <strong>+${mediatorPts}</strong></span>
              </footer>
            </div>
          </article>
        </div>
      </div>

      <div class="card-table-actions">
        <button class="btn btn-outline btn-sm" id="qp-random-clue" type="button">Sortear dica</button>
        <button class="btn btn-outline btn-sm" id="qp-reveal-all" type="button">Abrir todas</button>
        <button class="btn btn-ghost btn-sm" id="qp-back-to-deck" type="button">Voltar ao monte</button>
        <button class="btn btn-accent btn-sm" id="qp-next-card-inline" type="button">Próxima carta →</button>
      </div>
    `;

    state.qp.animateRise = false;

    const stageEl = $('qp-swipe-stage');
    attachSwipeDeck(stageEl, {
      enabled: true,
      tapToComplete: false,
      onSwipeComplete: () => drawQuickPlayCard()
    });

    container.querySelectorAll('[data-qp-clue]').forEach(row => {
      const trigger = () => revealQuickPlayClue(Number(row.dataset.qpClue));
      row.addEventListener('click', trigger);
      row.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); trigger(); } });
    });

    $('qp-toggle-answer')?.addEventListener('click', () => {
      state.qp.answerVisible = !state.qp.answerVisible;
      sfx.pop();
      renderQuickPlay();
    });
    $('qp-random-clue')?.addEventListener('click', revealRandomQuickPlayClue);
    $('qp-next-card-inline')?.addEventListener('click', () => {
      if (stageEl && stageEl._triggerSlipOut) stageEl._triggerSlipOut('right');
      else drawQuickPlayCard();
    });
    $('qp-back-to-deck')?.addEventListener('click', () => {
      state.qp.currentCard = null;
      state.qp.revealedClues = [];
      state.qp.answerVisible = false;
      renderQuickPlay();
    });
    $('qp-reveal-all')?.addEventListener('click', () => {
      for (let i = 0; i < card.clues.length; i++) {
        if (!state.qp.revealedClues.includes(i)) state.qp.revealedClues.push(i);
      }
      state.qp.answerVisible = true;
      sfx.pop();
      renderQuickPlay();
    });
  }

  function renderBoardLauncherCard(containerId, { players, boardUrl, subtitle }) {
    const el = $(containerId);
    if (!el) return;
    const list = (players || []).map((p, idx) => ({
      ...p,
      position: Math.max(0, Math.min(40, Number(p.position) || 0)),
      color: p.color || PAWN_COLORS[idx % PAWN_COLORS.length]
    }));

    const pawnsSummary = list.map(p => {
      const posLbl = p.position === 0 ? 'Início' : (p.position === 40 ? 'PERFIL' : `Casa ${p.position}`);
      return `
        <span class="pawn-select-chip" style="cursor:default;">
          <span class="pawn-dot" style="background:${escapeHtml(p.color)}"></span>
          <span>${escapeHtml(p.name)} · <strong>${posLbl}</strong></span>
        </span>
      `;
    }).join('');

    el.innerHTML = `
      <div class="board-panel">
        <div class="board-head">
          <h3>Mapa do Tabuleiro (2D / 3D)</h3>
          <span class="live-tag mono">40 CASAS</span>
        </div>
        <p class="muted-sm" style="margin-bottom:0.7rem;">${escapeHtml(subtitle)}</p>
        <div class="board-pawn-bar">${pawnsSummary || '<span class="muted-sm">Adicione jogadores abaixo</span>'}</div>
        <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
          <a class="btn btn-accent btn-sm" href="${escapeHtml(boardUrl)}" target="_blank" rel="noopener" style="flex:1;text-decoration:none;">Abrir Mapa 2D / 3D ↗</a>
          <button class="btn btn-outline btn-sm" data-copy-board-url="${escapeHtml(boardUrl)}" type="button">Copiar Link</button>
        </div>
      </div>
    `;

    el.querySelector('[data-copy-board-url]')?.addEventListener('click', ev => {
      const rel = ev.currentTarget.dataset.copyBoardUrl;
      const full = new URL(rel, window.location.origin).toString();
      navigator.clipboard?.writeText(full);
      toast('Link do tabuleiro copiado!', 'success');
    });
  }

  function renderQpBoard() {
    renderBoardLauncherCard('qp-board-container', {
      players: state.qp.players,
      boardUrl: '/tabuleiro.html?modo=local',
      subtitle: 'Abra o mapa real estilo PERFIL em 2D ou 3D em outra aba ou tela e mova os peões livremente.'
    });
  }

  function renderQpPlayers() {
    const list = $('qp-players-list');
    if (!list) return;
    const opened = state.qp.revealedClues.length;
    const total = state.qp.currentCard ? state.qp.currentCard.clues.length : 20;
    const winPts = Math.max(1, total - opened);

    const sorted = [...state.qp.players].sort((a, b) => b.score - a.score);
    if (sorted.length === 0) {
      list.innerHTML = `<p class="muted-sm">Nenhum jogador adicionado.</p>`;
      return;
    }

    list.innerHTML = sorted.map(p => `
      <div class="player-row">
        <div class="player-left">
          <span class="player-avatar">${escapeHtml(p.name.charAt(0).toUpperCase())}</span>
          <span class="player-name">${escapeHtml(p.name)}</span>
        </div>
        <div class="player-right">
          <span class="score-pill">${p.score}</span>
          <button class="btn btn-accent btn-xs" data-qp-award="${p.id}" type="button">+${winPts}</button>
          <button class="btn btn-outline btn-xs" data-qp-med="${p.id}" type="button">M+${opened}</button>
          <button class="btn btn-ghost btn-xs" data-qp-remove="${p.id}" type="button">×</button>
        </div>
      </div>
    `).join('');

    list.querySelectorAll('[data-qp-award]').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = state.qp.players.find(x => x.id === btn.dataset.qpAward);
        if (!p) return;
        p.score += winPts;
        p.position = Math.min(40, (Number(p.position) || 0) + winPts);
        state.qp.answerVisible = true;
        saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
        sfx.win();
        launchConfetti();
        toast(`${p.name} acertou e avançou +${winPts} casas!`, 'success');
        renderQuickPlay();
      });
    });

    list.querySelectorAll('[data-qp-med]').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = state.qp.players.find(x => x.id === btn.dataset.qpMed);
        if (!p || opened === 0) return;
        p.score += opened;
        p.position = Math.min(40, (Number(p.position) || 0) + opened);
        saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
        sfx.pop();
        toast(`${p.name} avançou +${opened} casas como mediador!`, 'info');
        renderQuickPlay();
      });
    });

    list.querySelectorAll('[data-qp-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.qp.players = state.qp.players.filter(x => x.id !== btn.dataset.qpRemove);
        saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
        renderQpPlayers();
      });
    });
  }

  // ==================== REAL-TIME MULTIPLAYER ROOM ====================
  async function createRoom(playerName, deckId, settings) {
    if (!state.serverOnline) {
      toast('Servidor offline. Inicie com start.ps1 ou node server.js.', 'error');
      return;
    }
    try {
      saveLocal(STORAGE_PLAYER_NAME, playerName);
      const res = await apiFetch('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ playerName, deckId, settings })
      });
      enterRoomSession(res.code, res.playerId, res.room);
      toast(`Sala ${res.code} aberta!`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function joinRoom(playerName, code) {
    if (!state.serverOnline) {
      toast('Conecte-se ao servidor para entrar em salas online.', 'error');
      return;
    }
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode) return toast('Digite o código da sala.', 'error');
    try {
      saveLocal(STORAGE_PLAYER_NAME, playerName);
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(cleanCode)}/join`, {
        method: 'POST',
        body: JSON.stringify({ playerName })
      });
      enterRoomSession(res.code, res.playerId, res.room);
      toast(`Entrou na sala ${res.code}!`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function enterRoomSession(code, playerId, initialRoomData) {
    closeRoomEventSource();
    state.room.code = code;
    state.room.playerId = playerId;
    state.room.data = initialRoomData;
    state.room.mediatorBlurAnswer = false;
    state.room.lastRevealedRound = 0;
    state.room.lastCardId = initialRoomData?.currentCard?.id || null;
    state.room.lastRevealedCount = (initialRoomData?.revealedClues || []).length;

    updateRoomNavBadges(code);
    switchView('room');
    renderRoom();

    try {
      const url = new URL(window.location.href);
      url.searchParams.set('sala', code);
      window.history.replaceState({}, '', url.toString());
    } catch { /* ignore */ }

    connectRoomEvents(code, playerId);
  }

  function connectRoomEvents(code, playerId) {
    closeRoomEventSource();
    const es = new EventSource(`${API_BASE}/api/rooms/${encodeURIComponent(code)}/events?playerId=${encodeURIComponent(playerId)}`);
    state.room.eventSource = es;

    es.addEventListener('state', ev => {
      try {
        const nextData = JSON.parse(ev.data);
        const prevStatus = state.room.data?.roundStatus;
        const prevCount = state.room.lastRevealedCount;
        const nextRevealed = nextData.revealedClues || [];
        state.room.data = nextData;

        // Play audio feedback + show clue popup for newly revealed clue/action in real time!
        if (nextData.currentCard && nextRevealed.length > prevCount) {
          const newestIdx = nextRevealed[nextRevealed.length - 1];
          const txt = nextData.currentCard.revealedTexts?.[newestIdx] || nextData.currentCard.clues?.[newestIdx] || '';
          const isAct = isActionClue(txt);
          if (isAct) sfx.action();
          else sfx.pop();

          const myId = state.room.playerId;
          const isMed = nextData.mediatorId === myId;
          const isHost = nextData.hostId === myId;
          const turnPlayer = (nextData.players || []).find(p => p.id === nextData.turnPlayerId);
          const isMyTurn = nextData.turnPlayerId === myId && !isMed;
          const timerSec = Math.max(0, Number(nextData.settings?.responseTimeSec ?? 30) || 0);

          showCluePopup({
            index: newestIdx,
            text: txt,
            category: nextData.currentCard.category,
            openedCount: nextRevealed.length,
            totalClues: nextData.currentCard.totalClues || 20,
            turnPlayerName: turnPlayer ? turnPlayer.name : '',
            canAnswer: !isAct && isMyTurn && nextData.roundStatus === 'playing',
            waitMessage: !isAct && !isMyTurn && nextData.roundStatus === 'playing'
              ? `Só ${turnPlayer ? turnPlayer.name : 'o jogador da vez'} pode responder agora.`
              : '',
            timerSec: (!isAct && nextData.roundStatus === 'playing') ? timerSec : 0,
            onSubmitAnswer: isMyTurn ? async answerText => {
              stopClueTimer();
              await sendRoomAction('guess', { text: answerText });
              closeCluePopup();
            } : null,
            onPassTurn: (isMyTurn || isMed || isHost) ? async () => {
              stopClueTimer();
              await sendRoomAction('pass_turn');
              closeCluePopup();
            } : null,
            onTimeout: isMyTurn ? async () => {
              sfx.action();
              toast('Tempo esgotado! Passando a vez...', 'action');
              await sendRoomAction('pass_turn');
              closeCluePopup();
            } : null,
            onRandom: null
          });
        } else if (prevStatus === 'playing' && nextData.roundStatus === 'revealed') {
          closeCluePopup();
        } else if (nextData.awaitingAnswerClue === null && !$('modal-clue-popup')?.classList.contains('hidden')) {
          closeCluePopup();
        }
        state.room.lastRevealedCount = nextRevealed.length;

        if (nextData.roundStatus === 'revealed' && nextData.roundWinner && prevStatus !== 'revealed' && state.room.lastRevealedRound !== nextData.roundNumber) {
          state.room.lastRevealedRound = nextData.roundNumber;
          sfx.win();
          launchConfetti();
        }
        renderRoom();
      } catch { /* ignore */ }
    });
  }

  function closeRoomEventSource() {
    if (state.room.eventSource) {
      state.room.eventSource.close();
      state.room.eventSource = null;
    }
  }

  function leaveRoom() {
    closeRoomEventSource();
    state.room.code = null;
    state.room.playerId = null;
    state.room.data = null;
    updateRoomNavBadges(null);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('sala');
      window.history.replaceState({}, '', url.toString());
    } catch { /* ignore */ }
    switchView('home');
    toast('Você saiu da sala.', 'info');
  }

  async function sendRoomAction(type, payload = {}) {
    if (!state.room.code || !state.room.playerId) return;
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(state.room.code)}/action`, {
        method: 'POST',
        body: JSON.stringify({ playerId: state.room.playerId, type, payload })
      });
      if (res.room) {
        state.room.data = res.room;
        renderRoom();
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderRoom() {
    const r = state.room.data;
    if (!r) return;

    const myId = state.room.playerId;
    const isMediator = r.mediatorId === myId;
    const isHost = r.hostId === myId;
    const canDraw = isMediator || isHost;
    const mediatorPlayer = (r.players || []).find(p => p.id === r.mediatorId);

    $('room-display-code').textContent = r.code;
    $('room-deck-name').textContent = r.deckName;
    $('room-deck-remaining').textContent = `${r.remainingCards}/${r.totalCardsInDeck}`;
    $('room-player-count').textContent = (r.players || []).length;

    const switcher = $('room-deck-switcher');
    if (canDraw) {
      switcher.classList.remove('hidden');
      switcher.value = r.deckId;
    } else {
      switcher.classList.add('hidden');
    }
    $('btn-room-reset-scores').classList.toggle('hidden', !isHost);

    // Response timer config inside Room
    const roomTimerWrap = $('room-timer-config-wrap');
    const roomTimerInput = $('room-response-time');
    if (roomTimerWrap && roomTimerInput) {
      roomTimerWrap.classList.toggle('hidden', !canDraw);
      if (document.activeElement !== roomTimerInput) {
        roomTimerInput.value = String(r.settings?.responseTimeSec ?? 30);
      }
    }

    // Room Turn Banner
    const turnPlayer = (r.players || []).find(p => p.id === r.turnPlayerId);
    const isMyTurn = r.roundStatus === 'playing' && r.turnPlayerId === myId && !isMediator;
    const roomTurnBanner = $('room-turn-banner');
    if (roomTurnBanner) {
      if (r.roundStatus === 'playing' && turnPlayer) {
        roomTurnBanner.classList.remove('hidden');
        roomTurnBanner.classList.toggle('is-my-turn', isMyTurn);
        roomTurnBanner.innerHTML = `
          <div class="turn-banner-info">
            <span class="turn-dot"></span>
            <span>${isMyTurn
              ? '<strong>SUA VEZ!</strong> Escolha uma dica na carta e responda'
              : `Turno de <strong>${escapeHtml(turnPlayer.name)}</strong> — só ${escapeHtml(turnPlayer.name)} escolhe e responde`}</span>
          </div>
          ${(isMyTurn || canDraw) ? `<button class="btn btn-outline btn-xs" id="room-skip-turn-btn" type="button">Passar vez</button>` : ''}
        `;
        $('room-skip-turn-btn')?.addEventListener('click', () => sendRoomAction('pass_turn'));
      } else {
        roomTurnBanner.classList.add('hidden');
      }
    }

    // Separate Board Link (2D / 3D) inside Room
    const roomBoardUrl = `/tabuleiro.html?sala=${encodeURIComponent(r.code)}&playerId=${encodeURIComponent(myId)}`;
    const topBoardBtn = $('btn-room-open-board');
    if (topBoardBtn) topBoardBtn.href = roomBoardUrl;

    renderBoardLauncherCard('room-board-container', {
      players: r.players || [],
      boardUrl: roomBoardUrl,
      subtitle: 'Abra o mapa real em 2D ou 3D em uma aba/tela separada — os peões sincronizam em tempo real com a sala!'
    });

    // Players list
    const playersSorted = [...(r.players || [])].sort((a, b) => b.score - a.score);
    $('room-players-list').innerHTML = playersSorted.map(p => {
      const pIsMed = p.id === r.mediatorId;
      const pIsMe = p.id === myId;
      const pIsTurn = r.roundStatus === 'playing' && p.id === r.turnPlayerId && !pIsMed;
      return `
        <div class="player-row ${pIsMe ? 'is-me' : ''} ${pIsMed ? 'is-mediator' : ''} ${pIsTurn ? 'is-turn' : ''}">
          <div class="player-left">
            <span class="player-avatar">${escapeHtml(p.name.charAt(0).toUpperCase())}</span>
            <span class="player-name">${escapeHtml(p.name)}${pIsMe ? ' (você)' : ''}</span>
            ${pIsMed ? `<span class="med-tag">Med</span>` : ''}
            ${pIsTurn ? `<span class="turn-tag">VEZ</span>` : ''}
          </div>
          <div class="player-right">
            <span class="score-pill">${p.score}</span>
            ${canDraw && r.roundStatus === 'playing' && !pIsMed ? `<button class="btn btn-accent btn-xs" data-room-award="${p.id}" type="button">Pontuar</button>` : ''}
            ${canDraw && !pIsMed ? `<button class="btn btn-outline btn-xs" data-room-pass-med="${p.id}" title="Passar mediador" type="button">Med</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    $('room-players-list').querySelectorAll('[data-room-award]').forEach(btn => {
      btn.addEventListener('click', () => sendRoomAction('award_player', { targetPlayerId: btn.dataset.roomAward }));
    });
    $('room-players-list').querySelectorAll('[data-room-pass-med]').forEach(btn => {
      btn.addEventListener('click', () => sendRoomAction('pass_mediator', { targetPlayerId: btn.dataset.roomPassMed }));
    });

    // Guesses feed
    const feed = $('room-guesses-feed');
    if (!r.guesses || r.guesses.length === 0) {
      feed.innerHTML = `<p class="muted-sm" style="text-align:center;padding:0.8rem 0;">Nenhum palpite ainda.</p>`;
    } else {
      feed.innerHTML = r.guesses.map(g => `
        <div class="guess-item ${g.correct ? 'correct' : ''}">
          <div>
            <span class="guess-author">${escapeHtml(g.playerName)}:</span>
            <span>${escapeHtml(g.text)}</span>
          </div>
          ${g.correct
            ? `<span class="live-tag mono">ACERTOU</span>`
            : (canDraw && r.roundStatus === 'playing'
                ? `<button class="btn btn-accent btn-xs" data-approve-guess="${g.id}" type="button">Acertou</button>`
                : '')}
        </div>
      `).join('');
      feed.scrollTop = feed.scrollHeight;
      feed.querySelectorAll('[data-approve-guess]').forEach(btn => {
        btn.addEventListener('click', () => sendRoomAction('approve_guess', { guessId: btn.dataset.approveGuess }));
      });
    }

    const guessForm = $('form-room-guess');
    const medNote = $('mediator-guess-note');
    if (isMediator) {
      guessForm.classList.add('hidden');
      medNote.classList.toggle('hidden', r.roundStatus !== 'playing');
    } else {
      medNote.classList.add('hidden');
      guessForm.classList.remove('hidden');
      const allowGuessNow = r.roundStatus === 'playing' && (!r.turnPlayerId || r.turnPlayerId === myId || r.turnPlayerId === r.mediatorId);
      $('input-room-guess').disabled = !allowGuessNow;
      const submitBtn = guessForm.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = !allowGuessNow;
      $('input-room-guess').placeholder = r.roundStatus !== 'playing'
        ? 'Aguardando próxima carta...'
        : (allowGuessNow
            ? 'Sua vez! Arrisque sua resposta...'
            : `Vez de ${turnPlayer ? turnPlayer.name : 'outro jogador'} responder...`);
    }

    // History
    const histEl = $('room-history-list');
    if (!r.history || r.history.length === 0) {
      histEl.innerHTML = `<p class="muted-sm">Nenhuma rodada encerrada.</p>`;
    } else {
      histEl.innerHTML = [...r.history].reverse().map(h => `
        <div class="history-row">
          <div>
            <strong>#${h.round} ${escapeHtml(h.answer)}</strong>
            <span class="muted-sm">(${escapeHtml(h.category)})</span>
          </div>
          <span class="muted-sm mono">${escapeHtml(h.winnerName)} ${h.winnerPoints ? `+${h.winnerPoints}` : ''}</span>
        </div>
      `).join('');
    }

    // Main Card Stage
    const stage = $('room-stage-content');
    if (!r.currentCard || r.roundStatus === 'waiting') {
      stage.innerHTML = `
        <div class="swipe-deck-stage" id="room-swipe-stage">
          <div class="under-card under-card-2"></div>
          <div class="under-card under-card-1"><span class="under-card-label">Sala ${escapeHtml(r.code)}</span></div>

          <div class="swipe-card-shell">
            ${canDraw ? '<span class="swipe-stamp swipe-stamp-left">PUXAR CARTA →</span><span class="swipe-stamp swipe-stamp-right">← PUXAR CARTA</span>' : ''}
            <div class="deck-cover-card">
              <div class="deck-cover-pattern"></div>
              <div class="deck-cover-top mono">
                <span>SALA ${escapeHtml(r.code)}</span>
                <span>${r.totalCardsInDeck} CARTAS</span>
              </div>
              <div class="deck-cover-center">
                <div class="deck-cover-emblem">PERFIL</div>
                <p class="deck-cover-title">
                  Mediador: <strong>${escapeHtml(mediatorPlayer ? mediatorPlayer.name : 'Anfitrião')}</strong><br/>
                  ${escapeHtml(r.deckName)}
                </p>
              </div>
              <div class="deck-cover-cue">
                <span>${canDraw ? '← Arraste ou toque para sacar →' : 'Aguardando o mediador puxar...'}</span>
              </div>
            </div>
          </div>
        </div>
      `;

      if (canDraw) {
        attachSwipeDeck($('room-swipe-stage'), {
          enabled: true,
          tapToComplete: true,
          onSwipeComplete: () => sendRoomAction('draw_card')
        });
      }
      return;
    }

    const card = r.currentCard;
    const isNewCard = state.room.lastCardId !== card.id;
    state.room.lastCardId = card.id;

    const totalClues = card.totalClues || 20;
    const revealed = r.revealedClues || [];
    const latestIdx = revealed.length > 0 ? revealed[revealed.length - 1] : -1;
    const guesserPts = Math.max(1, totalClues - revealed.length);
    const mediatorPts = revealed.length;
    const hasOtherGuessers = (r.players || []).some(p => p.id !== r.mediatorId);
    const canRevealClue = r.roundStatus === 'playing' && (
      hasOtherGuessers
        ? (r.turnPlayerId === myId && !isMediator && r.settings?.allowPlayersReveal !== false)
        : (isMediator || isHost)
    );

    let victoryHtml = '';
    if (r.roundStatus === 'revealed') {
      if (r.roundWinner) {
        victoryHtml = `
          <div class="card-victory-strip">
            <div>
              <strong>${escapeHtml(r.roundWinner.playerName)} acertou!</strong>
              <span>+${r.roundWinner.points} casas · ${r.roundWinner.cluesOpened} linha(s) aberta(s)</span>
            </div>
            ${canDraw ? `<button class="btn btn-ink btn-xs" id="room-victory-next-btn" type="button">Próxima →</button>` : ''}
          </div>
        `;
      } else {
        victoryHtml = `
          <div class="card-victory-strip" style="background:var(--ink-30);">
            <div>
              <strong>Carta revelada</strong>
              <span>Resposta: ${escapeHtml(card.answer)}</span>
            </div>
            ${canDraw ? `<button class="btn btn-accent btn-xs" id="room-victory-next-btn" type="button">Próxima →</button>` : ''}
          </div>
        `;
      }
    }

    let answerCellHtml = '';
    if (r.roundStatus === 'revealed') {
      answerCellHtml = `<div class="photo-ans-cell is-revealed"><span class="photo-ans-text">${escapeHtml(card.answer)}</span></div>`;
    } else if (isMediator) {
      answerCellHtml = `
        <button class="photo-ans-cell clickable-ans" id="room-toggle-med-blur" type="button" title="Toque para borrar ou mostrar a resposta">
          <span class="photo-ans-text ${state.room.mediatorBlurAnswer ? 'is-masked' : ''}">${escapeHtml(card.answer)}</span>
          <span class="ans-peek-chip">${state.room.mediatorBlurAnswer ? 'VER' : 'OCULTAR'}</span>
        </button>
      `;
    } else {
      answerCellHtml = `<div class="photo-ans-cell"><span class="photo-ans-text">• SECRETO •</span></div>`;
    }

    const zebraRowsHtml = Array.from({ length: totalClues }, (_, i) => {
      const num = `${i + 1}.`;
      const isOpen = revealed.includes(i);
      const isLatest = i === latestIdx;
      const text = card.revealedTexts?.[i] || ((isMediator || r.roundStatus === 'revealed') && card.clues ? card.clues[i] : '');
      const isAct = text ? isActionClue(text) : false;

      if (isOpen) {
        return `
          <li class="z-row opened clickable ${isAct ? 'is-action' : (isLatest ? 'latest' : '')}" data-room-clue-view="${i}" role="button" tabindex="0" title="Toque para ver em popup">
            <span class="z-num">${num}</span>
            <span class="z-body">${escapeHtml(text)}</span>
            ${isAct ? '<em class="action-chip">AÇÃO</em>' : (isLatest ? '<span class="z-new-tag">NOVA</span>' : '')}
          </li>
        `;
      }

      if (r.roundStatus === 'revealed' && text) {
        return `
          <li class="z-row" style="opacity:0.6;">
            <span class="z-num">${num}</span>
            <span class="z-body">${escapeHtml(text)}</span>
            ${isAct ? '<em class="action-chip">AÇÃO</em>' : ''}
          </li>
        `;
      }

      if (isMediator && text) {
        return `
          <li class="z-row mediator-preview ${canRevealClue ? '' : 'is-turn-locked'}" ${canRevealClue ? `data-room-clue="${i}" role="button" tabindex="0"` : ''}>
            <span class="z-num">${num}</span>
            <span class="z-body">${escapeHtml(text)}</span>
            ${isAct ? '<em class="action-chip">AÇÃO</em>' : ''}
            ${canRevealClue ? '<span class="z-open-btn">ABRIR</span>' : ''}
          </li>
        `;
      }

      return `
        <li class="z-row concealed ${canRevealClue ? 'clickable' : 'is-turn-locked'}" ${canRevealClue ? `data-room-clue="${i}" role="button" tabindex="0"` : ''}>
          <span class="z-num">${num}</span>
          <span class="z-cover-pill">
            <span>${canRevealClue ? 'Toque para abrir' : `Aguardando ${turnPlayer ? escapeHtml(turnPlayer.name) : 'jogador da vez'}`}</span>
            <span class="mono">${String(i + 1).padStart(2, '0')}</span>
          </span>
        </li>
      `;
    }).join('');

    stage.innerHTML = `
      <div class="swipe-deck-stage" id="room-swipe-stage">
        <div class="under-card under-card-2"></div>
        <div class="under-card under-card-1"><span class="under-card-label">Próxima carta no monte</span></div>

        <div class="swipe-card-shell ${isNewCard ? 'card-rise-in' : ''}">
          ${canDraw ? '<span class="swipe-stamp swipe-stamp-left">PRÓXIMA CARTA →</span><span class="swipe-stamp swipe-stamp-right">← PRÓXIMA CARTA</span>' : ''}

          <article class="photo-perfil-card">
            <div class="card-drag-strip">
              <span class="mono">RODADA ${String(r.roundNumber).padStart(2, '0')}</span>
              <span class="drag-pill-handle"></span>
              <span>${canDraw ? 'Deslize p/ próxima →' : `Med: ${escapeHtml(mediatorPlayer ? mediatorPlayer.name : '')}`}</span>
            </div>

            <div class="photo-card-inner">
              <header class="photo-card-top">
                <div class="photo-cat-cell">${categorySayHtml(card.category)}</div>
                ${answerCellHtml}
              </header>

              ${victoryHtml}

              <ol class="zebra-clue-list">${zebraRowsHtml}</ol>

              <footer class="photo-card-footer mono">
                <span>Acertador <strong>+${guesserPts} casas</strong></span>
                <span>${revealed.length}/${totalClues}</span>
                <span>Mediador <strong>+${mediatorPts}</strong></span>
              </footer>
            </div>
          </article>
        </div>
      </div>

      <div class="card-table-actions">
        ${canRevealClue ? `<button class="btn btn-outline btn-sm" id="room-random-clue-btn" type="button">Sortear dica</button>` : '<span></span>'}
        ${canDraw && r.roundStatus === 'playing' ? `<button class="btn btn-ghost btn-sm" id="room-giveup-btn" type="button">Revelar resposta</button>` : ''}
        ${canDraw ? `<button class="btn btn-accent btn-sm" id="room-next-card-btn" type="button">Próxima carta →</button>` : ''}
      </div>
    `;

    const stageEl = $('room-swipe-stage');
    if (canDraw) {
      attachSwipeDeck(stageEl, {
        enabled: true,
        tapToComplete: false,
        onSwipeComplete: () => sendRoomAction('draw_card')
      });
    }

    stage.querySelectorAll('[data-room-clue]').forEach(row => {
      const trigger = () => sendRoomAction('reveal_clue', { index: Number(row.dataset.roomClue) });
      row.addEventListener('click', trigger);
      row.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); trigger(); } });
    });

    stage.querySelectorAll('[data-room-clue-view]').forEach(row => {
      const trigger = () => {
        const idx = Number(row.dataset.roomClueView);
        const txt = card.revealedTexts?.[idx] || card.clues?.[idx] || '';
        showCluePopup({
          index: idx,
          text: txt,
          category: card.category,
          openedCount: revealed.length,
          totalClues,
          onRandom: canRevealClue ? () => sendRoomAction('reveal_clue', { random: true }) : null
        });
      };
      row.addEventListener('click', trigger);
      row.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); trigger(); } });
    });

    const slipNext = () => {
      if (stageEl && stageEl._triggerSlipOut) stageEl._triggerSlipOut('right');
      else sendRoomAction('draw_card');
    };
    $('room-random-clue-btn')?.addEventListener('click', () => sendRoomAction('reveal_clue', { random: true }));
    $('room-next-card-btn')?.addEventListener('click', slipNext);
    $('room-victory-next-btn')?.addEventListener('click', slipNext);
    $('room-giveup-btn')?.addEventListener('click', () => sendRoomAction('give_up_reveal'));
    $('room-toggle-med-blur')?.addEventListener('click', () => {
      state.room.mediatorBlurAnswer = !state.room.mediatorBlurAnswer;
      sfx.pop();
      renderRoom();
    });
  }

  // ==================== DECK PERSISTENCE ====================
  async function persistNewDeck(deckObj) {
    if (state.serverOnline) {
      const saved = await apiFetch('/api/decks', {
        method: 'POST',
        body: JSON.stringify(deckObj)
      });
      state.decks.unshift(saved);
      saveLocal(STORAGE_DECKS_KEY, state.decks);
      return saved;
    }
    const saved = { ...deckObj, id: deckObj.id || uid('deck'), createdAt: new Date().toISOString() };
    state.decks.unshift(saved);
    saveLocal(STORAGE_DECKS_KEY, state.decks);
    return saved;
  }

  async function persistUpdateDeck(deckObj) {
    if (state.serverOnline) {
      const updated = await apiFetch(`/api/decks/${encodeURIComponent(deckObj.id)}`, {
        method: 'PUT',
        body: JSON.stringify(deckObj)
      });
      const idx = state.decks.findIndex(d => d.id === deckObj.id);
      if (idx !== -1) state.decks[idx] = updated;
      saveLocal(STORAGE_DECKS_KEY, state.decks);
      return updated;
    }
    const idx = state.decks.findIndex(d => d.id === deckObj.id);
    if (idx !== -1) state.decks[idx] = deckObj;
    saveLocal(STORAGE_DECKS_KEY, state.decks);
    return deckObj;
  }

  async function persistDeleteDeck(deckId) {
    if (state.decks.length <= 1) {
      toast('Mantenha pelo menos 1 deck na biblioteca.', 'error');
      return;
    }
    if (!confirm('Deseja excluir este deck permanentemente?')) return;
    try {
      if (state.serverOnline) {
        await apiFetch(`/api/decks/${encodeURIComponent(deckId)}`, { method: 'DELETE' });
      }
      state.decks = state.decks.filter(d => d.id !== deckId);
      saveLocal(STORAGE_DECKS_KEY, state.decks);
      populateDeckSelects();
      renderHomeDecks();
      renderAllDecks();
      toast('Deck excluído.', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function exportDeckJson(deckId) {
    const deck = getDeckById(deckId);
    if (!deck) return;
    const blob = new Blob([JSON.stringify(deck, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${deck.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.perfil.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('Arquivo JSON exportado.', 'success');
  }

  // ==================== DECK EDITOR MODAL ====================
  function openDeckEditor(deckId = null) {
    if (deckId) {
      const existing = state.decks.find(d => d.id === deckId);
      if (!existing) return;
      state.editor.isNew = false;
      state.editor.deckDraft = structuredClone(existing);
      $('editor-modal-title').textContent = 'Editar Deck';
    } else {
      state.editor.isNew = true;
      state.editor.deckDraft = {
        id: uid('deck'),
        name: '',
        description: '',
        author: loadLocal(STORAGE_PLAYER_NAME, 'Você'),
        tags: [],
        cards: []
      };
      $('editor-modal-title').textContent = 'Novo Deck Manual';
    }

    $('ed-deck-name').value = state.editor.deckDraft.name || '';
    $('ed-deck-desc').value = state.editor.deckDraft.description || '';
    $('ed-deck-tags').value = (state.editor.deckDraft.tags || []).join(', ');
    state.editor.cardFilter = '';
    if ($('ed-card-search')) $('ed-card-search').value = '';
    state.editor.selectedCardIndex = state.editor.deckDraft.cards.length > 0 ? 0 : -1;

    renderEditorCardsList();
    renderEditorCardForm();
    $('modal-deck-editor').classList.remove('hidden');
  }

  function renderEditorCardsList() {
    const cards = state.editor.deckDraft.cards;
    $('ed-cards-count').textContent = cards.length;
    const list = $('ed-cards-list');
    const q = (state.editor.cardFilter || '').trim().toLowerCase();

    const filteredEntries = cards
      .map((c, idx) => ({ card: c, idx }))
      .filter(({ card }) => !q || `${card.answer} ${card.category}`.toLowerCase().includes(q));

    if (filteredEntries.length === 0) {
      list.innerHTML = `<p class="muted-sm" style="padding:0.5rem;">Nenhuma carta encontrada.</p>`;
      return;
    }

    list.innerHTML = filteredEntries.map(({ card: c, idx }) => `
      <button class="ed-card-item ${idx === state.editor.selectedCardIndex ? 'active' : ''}" data-ed-select="${idx}" type="button">
        <span style="display:flex;align-items:center;gap:0.45rem;min-width:0;">
          <span class="ed-cat-mini">${escapeHtml((c.category || '').slice(0, 3))}</span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(c.answer || '(Sem nome)')}</span>
        </span>
        <span class="mono muted-sm">${(c.clues || []).filter(Boolean).length}/20</span>
      </button>
    `).join('');

    list.querySelectorAll('[data-ed-select]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveCurrentCardFieldsToDraft();
        state.editor.selectedCardIndex = Number(btn.dataset.edSelect);
        renderEditorCardsList();
        renderEditorCardForm();
      });
    });
  }

  function renderEditorCardForm() {
    const idx = state.editor.selectedCardIndex;
    const card = state.editor.deckDraft.cards[idx];
    const emptyEl = $('ed-card-empty');
    const fieldsEl = $('ed-card-fields');

    if (!card) {
      emptyEl.classList.remove('hidden');
      fieldsEl.classList.add('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    fieldsEl.classList.remove('hidden');
    $('ed-bulk-paste-box').classList.add('hidden');

    $('ed-card-category').value = card.category || 'Pessoa';
    $('ed-card-answer').value = card.answer || '';
    $('ed-card-aliases').value = (card.aliases || []).join(', ');

    const clues = Array.from({ length: 20 }, (_, i) => (card.clues && card.clues[i]) || '');
    const grid = $('ed-clues-grid');
    grid.innerHTML = clues.map((val, i) => `
      <div class="clue-input-row">
        <span>${i + 1}.</span>
        <input type="text" data-clue-idx="${i}" value="${escapeHtml(val)}" placeholder="Linha ${i + 1} (dica ou ação)..." />
      </div>
    `).join('');

    updateEditorClueProgress();
    grid.querySelectorAll('input').forEach(inp => {
      inp.addEventListener('input', () => {
        saveCurrentCardFieldsToDraft();
        updateEditorClueProgress();
      });
    });
  }

  function updateEditorClueProgress() {
    const inputs = $('ed-clues-grid').querySelectorAll('input');
    let filled = 0;
    inputs.forEach(i => { if (i.value.trim()) filled++; });
    $('ed-clues-progress').textContent = `(${filled}/20)`;
  }

  function saveCurrentCardFieldsToDraft() {
    const idx = state.editor.selectedCardIndex;
    const card = state.editor.deckDraft?.cards[idx];
    if (!card) return;
    card.category = $('ed-card-category').value;
    card.answer = $('ed-card-answer').value.trim();
    card.aliases = $('ed-card-aliases').value.split(',').map(s => s.trim()).filter(Boolean);
    const clues = [];
    $('ed-clues-grid').querySelectorAll('input').forEach(inp => {
      clues.push(inp.value.trim());
    });
    card.clues = clues;
  }

  // ==================== GENERATOR & IMPORTER MODAL ====================
  function buildAiPromptText() {
    const theme = ($('gen-theme').value || 'Cultura Pop e Mundo Digital').trim();
    const count = Number($('gen-count').value || 10);
    return `Crie um deck oficial do jogo PERFIL em Português do Brasil sobre o tema: "${theme}".

REGRAS DO ESTILO REAL DA CARTA PERFIL:
1. Gere exatamente ${count} cartas equilibradas entre as 5 categorias: "Pessoa", "Lugar", "Coisa", "Ano" e "Digital".
2. Cada carta deve ter EXATAMENTE 20 linhas em "clues":
   - 17 dicas reais em primeira pessoa com tom leve, divertido, esperto e natural (25 a 72 caracteres, sem ponto final, sem frases robóticas, sem citar a resposta).
   - 3 cartas de ação clássicas misturadas entre as posições 6 e 19 (ex: "Avance 2 casas", "Perca sua vez", "Escolha 1 jogador para avançar 2 casas", "Volte 1 casa").
3. Retorne apenas um JSON válido neste formato:

{
  "name": "Perfil: ${theme}",
  "description": "Deck sobre ${theme} com ${count} cartas no estilo oficial PERFIL.",
  "tags": ["${theme}"],
  "cards": [
    {
      "category": "Digital",
      "answer": "Nome da Resposta",
      "aliases": ["Sinônimo"],
      "clues": ["Dica 1", "...", "Avance 2 casas", "...", "Perca sua vez", "..."]
    }
  ]
}`;
  }

  function openGeneratorModal(initialTab = 'prompt') {
    $('gen-prompt-preview').textContent = buildAiPromptText();
    $('gen-gemini-key').value = loadLocal(STORAGE_GEMINI_KEY, '');
    $('gen-ai-status').textContent = '';
    $('import-preview-box').classList.add('hidden');
    state.validatedImportDeck = null;
    switchGenTab(initialTab);
    $('modal-generator').classList.remove('hidden');
  }

  function switchGenTab(tabName) {
    document.querySelectorAll('.modal-tab').forEach(t => t.classList.toggle('active', t.dataset.genTab === tabName));
    document.querySelectorAll('.gen-tab-pane').forEach(p => p.classList.remove('active'));
    $(`gen-tab-${tabName}`)?.classList.add('active');
  }

  function parseAndValidateDeckJson(rawText) {
    let cleaned = String(rawText || '').trim();
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    const deckObj = Array.isArray(parsed) ? parsed[0] : parsed;

    if (!deckObj || typeof deckObj !== 'object' || !Array.isArray(deckObj.cards) || deckObj.cards.length === 0) {
      throw new Error('O JSON precisa conter "name" e um array "cards" não vazio.');
    }

    const normalizedCards = deckObj.cards.map((c, idx) => {
      const cat = CATEGORIES.find(v => v.toLowerCase() === String(c.category || '').trim().toLowerCase()) || 'Coisa';
      const rawList = c.clues || c.hints || c.dicas || [];
      const clues = Array.isArray(rawList) ? rawList.map(x => String(x || '').trim()).filter(Boolean) : [];
      if (!c.answer || clues.length < 5) {
        throw new Error(`Carta #${idx + 1} precisa de resposta e pelo menos 5 linhas.`);
      }
      return {
        id: c.id || uid('card'),
        category: cat,
        answer: String(c.answer).trim(),
        aliases: Array.isArray(c.aliases) ? c.aliases.map(s => String(s).trim()).filter(Boolean) : [],
        clues: clues.slice(0, 20)
      };
    });

    return {
      id: uid('deck'),
      name: String(deckObj.name || 'Deck Importado').trim(),
      description: String(deckObj.description || `Deck com ${normalizedCards.length} cartas.`).trim(),
      author: String(deckObj.author || loadLocal(STORAGE_PLAYER_NAME, 'Comunidade')).trim(),
      tags: Array.isArray(deckObj.tags) ? deckObj.tags : ['Personalizado'],
      cards: normalizedCards
    };
  }

  async function runDirectGeminiGeneration() {
    const apiKey = $('gen-gemini-key').value.trim();
    const theme = $('gen-theme').value.trim();
    const statusEl = $('gen-ai-status');

    if (!theme) return toast('Digite um tema para gerar o deck.', 'error');
    if (!apiKey) return toast('Informe uma Gemini API Key ou copie o prompt.', 'error');

    saveLocal(STORAGE_GEMINI_KEY, apiKey);
    const btn = $('btn-run-gemini-gen');
    btn.disabled = true;
    statusEl.textContent = 'Gerando baralho... aguarde alguns segundos.';

    try {
      const prompt = buildAiPromptText();
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' }
          })
        }
      );

      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error?.message || 'Erro ao chamar Gemini API.');
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const deck = parseAndValidateDeckJson(text);
      await persistNewDeck(deck);
      populateDeckSelects();
      renderHomeDecks();
      renderAllDecks();
      $('modal-generator').classList.add('hidden');
      sfx.win();
      toast(`Deck "${deck.name}" criado com ${deck.cards.length} cartas!`, 'success');
      switchView('decks');
    } catch (err) {
      statusEl.textContent = `Erro: ${err.message}`;
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // ==================== URL INVITE CHECK ====================
  function checkInviteUrl() {
    try {
      const params = new URLSearchParams(window.location.search);
      const sala = params.get('sala');
      if (sala) {
        $('join-room-code').value = sala.toUpperCase();
        $('join-player-name').focus();
        toast(`Convite para a sala ${sala.toUpperCase()}! Digite seu nome.`, 'info');
      }
    } catch { /* ignore */ }
  }

  // ==================== WIRE EVENTS ====================
  function bindEvents() {
    updateSoundButtonUI();
    $('btn-sound-toggle')?.addEventListener('click', () => {
      sfx.enabled = !sfx.enabled;
      saveLocal(STORAGE_SOUND_KEY, sfx.enabled);
      updateSoundButtonUI();
      if (sfx.enabled) sfx.pop();
    });

    const savedName = loadLocal(STORAGE_PLAYER_NAME, '');
    if (savedName) {
      $('create-player-name').value = savedName;
      $('join-player-name').value = savedName;
    }

    $('nav-brand').addEventListener('click', () => switchView('home'));
    document.querySelectorAll('.nav-tab, .bottom-tab').forEach(btn => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    $('btn-hero-quickplay').addEventListener('click', () => switchView('quickplay'));
    $('btn-hero-generator').addEventListener('click', () => openGeneratorModal('prompt'));
    $('btn-see-all-decks').addEventListener('click', () => switchView('decks'));

    $('form-create-room').addEventListener('submit', ev => {
      ev.preventDefault();
      const rt = Math.max(0, Math.min(300, Number($('opt-response-time')?.value ?? 30) || 0));
      saveLocal(STORAGE_RESPONSE_TIME, rt);
      createRoom(
        $('create-player-name').value.trim(),
        $('create-deck-select').value,
        {
          allowPlayersReveal: $('opt-players-reveal').checked,
          rotateMediator: $('opt-rotate-mediator').checked,
          autoApproveExact: true,
          responseTimeSec: rt
        }
      );
    });

    $('qp-response-time')?.addEventListener('change', ev => {
      const val = Math.max(0, Math.min(300, Number(ev.target.value) || 0));
      ev.target.value = String(val);
      state.qp.responseTimeSec = val;
      saveLocal(STORAGE_RESPONSE_TIME, val);
      toast(val > 0 ? `Tempo de resposta: ${val}s` : 'Tempo de resposta: sem limite', 'info');
    });

    $('room-response-time')?.addEventListener('change', ev => {
      const val = Math.max(0, Math.min(300, Number(ev.target.value) || 0));
      ev.target.value = String(val);
      sendRoomAction('update_settings', { responseTimeSec: val });
      toast(val > 0 ? `Tempo da sala: ${val}s` : 'Tempo da sala: sem limite', 'info');
    });

    $('form-join-room').addEventListener('submit', ev => {
      ev.preventDefault();
      joinRoom($('join-player-name').value.trim(), $('join-room-code').value.trim());
    });

    $('qp-deck-select').addEventListener('change', ev => {
      resetQuickPlayDeck(ev.target.value);
      renderQuickPlay();
    });

    $('qp-category-filter').querySelectorAll('.cat-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        $('qp-category-filter').querySelectorAll('.cat-chip').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.qp.categoryFilter = btn.dataset.cat;
        sfx.pop();
        if (state.qp.currentCard) drawQuickPlayCard();
        else renderQuickPlay();
      });
    });

    $('qp-add-player-form').addEventListener('submit', ev => {
      ev.preventDefault();
      const input = $('qp-new-player-input');
      const name = input.value.trim();
      if (!name) return;
      const newId = uid('qp');
      state.qp.players.push({
        id: newId,
        name,
        score: 0,
        position: 0,
        color: PAWN_COLORS[state.qp.players.length % PAWN_COLORS.length]
      });
      state.qp.selectedPawnId = newId;
      input.value = '';
      saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
      renderQuickPlay();
    });

    $('qp-reset-scores').addEventListener('click', () => {
      state.qp.players.forEach(p => { p.score = 0; p.position = 0; });
      saveLocal(STORAGE_QP_PLAYERS, state.qp.players);
      renderQuickPlay();
      toast('Placar e tabuleiro zerados.', 'info');
    });

    $('btn-copy-code').addEventListener('click', () => {
      if (!state.room.code) return;
      navigator.clipboard?.writeText(state.room.code);
      toast(`Código ${state.room.code} copiado.`, 'success');
    });

    $('btn-copy-invite').addEventListener('click', () => {
      if (!state.room.code) return;
      const url = `${window.location.origin}/?sala=${state.room.code}`;
      navigator.clipboard?.writeText(url);
      toast('Link de convite copiado!', 'success');
    });

    $('btn-leave-room').addEventListener('click', leaveRoom);

    $('room-deck-switcher').addEventListener('change', ev => {
      sendRoomAction('change_deck', { deckId: ev.target.value });
    });

    $('btn-room-reset-scores').addEventListener('click', () => {
      if (confirm('Zerar pontuação da sala?')) sendRoomAction('reset_scores');
    });

    $('form-room-guess').addEventListener('submit', ev => {
      ev.preventDefault();
      const inp = $('input-room-guess');
      const text = inp.value.trim();
      if (!text) return;
      inp.value = '';
      sendRoomAction('guess', { text });
    });

    document.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      if (action === 'play-deck') {
        resetQuickPlayDeck(id);
        switchView('quickplay');
      } else if (action === 'room-deck') {
        $('create-deck-select').value = id;
        switchView('home');
        $('create-player-name').focus();
        toast('Deck selecionado! Digite seu nome e crie a sala.', 'info');
      } else if (action === 'edit-deck') {
        openDeckEditor(id);
      } else if (action === 'export-deck') {
        exportDeckJson(id);
      } else if (action === 'delete-deck') {
        persistDeleteDeck(id);
      }
    });

    $('decks-search-input').addEventListener('input', renderAllDecks);
    $('btn-create-empty-deck').addEventListener('click', () => openDeckEditor(null));
    $('btn-open-ai-generator').addEventListener('click', () => openGeneratorModal('prompt'));
    $('btn-open-import-modal').addEventListener('click', () => openGeneratorModal('import'));

    document.querySelectorAll('.modal-close').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.close === 'modal-clue-popup') closeCluePopup();
        else $(btn.dataset.close)?.classList.add('hidden');
      });
    });
    $('clue-popup-answer-form')?.addEventListener('submit', ev => {
      ev.preventDefault();
      const inp = $('clue-popup-answer-input');
      const val = inp ? inp.value.trim() : '';
      if (!val) return;
      if (typeof cluePopupAnswerHandler === 'function') cluePopupAnswerHandler(val);
    });
    $('clue-popup-pass-btn')?.addEventListener('click', () => {
      if (typeof cluePopupPassHandler === 'function') cluePopupPassHandler();
      else closeCluePopup();
    });
    $('clue-popup-random-btn')?.addEventListener('click', () => {
      if (typeof cluePopupRandomHandler === 'function') cluePopupRandomHandler();
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        closeCluePopup();
      }
    });
    document.querySelectorAll('.modal-backdrop').forEach(bg => {
      bg.addEventListener('click', ev => {
        if (ev.target === bg) {
          if (bg.id === 'modal-clue-popup') closeCluePopup();
          else bg.classList.add('hidden');
        }
      });
    });

    $('ed-card-search')?.addEventListener('input', ev => {
      state.editor.cardFilter = ev.target.value;
      renderEditorCardsList();
    });

    $('ed-add-card-btn').addEventListener('click', () => {
      saveCurrentCardFieldsToDraft();
      state.editor.deckDraft.cards.unshift({
        id: uid('card'),
        category: 'Digital',
        answer: 'Nova Carta',
        aliases: [],
        clues: Array(20).fill('')
      });
      state.editor.selectedCardIndex = 0;
      state.editor.cardFilter = '';
      if ($('ed-card-search')) $('ed-card-search').value = '';
      renderEditorCardsList();
      renderEditorCardForm();
      $('ed-card-answer').select();
    });

    $('ed-card-answer').addEventListener('input', () => {
      saveCurrentCardFieldsToDraft();
      renderEditorCardsList();
    });
    $('ed-card-category').addEventListener('change', () => {
      saveCurrentCardFieldsToDraft();
      renderEditorCardsList();
    });

    $('ed-bulk-paste-toggle').addEventListener('click', () => {
      $('ed-bulk-paste-box').classList.toggle('hidden');
    });

    $('ed-apply-bulk-paste').addEventListener('click', () => {
      const lines = $('ed-bulk-paste-input').value
        .split(/\r?\n/)
        .map(l => l.replace(/^\s*\d+[\.\)\-:]\s*/, '').trim())
        .filter(Boolean);
      const inputs = $('ed-clues-grid').querySelectorAll('input');
      lines.slice(0, 20).forEach((line, idx) => {
        if (inputs[idx]) inputs[idx].value = line;
      });
      saveCurrentCardFieldsToDraft();
      updateEditorClueProgress();
      $('ed-bulk-paste-box').classList.add('hidden');
      $('ed-bulk-paste-input').value = '';
      toast(`${Math.min(lines.length, 20)} linhas preenchidas!`, 'success');
    });

    $('ed-delete-card-btn').addEventListener('click', () => {
      const idx = state.editor.selectedCardIndex;
      if (idx < 0) return;
      state.editor.deckDraft.cards.splice(idx, 1);
      state.editor.selectedCardIndex = Math.min(idx, state.editor.deckDraft.cards.length - 1);
      renderEditorCardsList();
      renderEditorCardForm();
    });

    $('ed-save-deck-btn').addEventListener('click', async () => {
      saveCurrentCardFieldsToDraft();
      const draft = state.editor.deckDraft;
      draft.name = $('ed-deck-name').value.trim();
      draft.description = $('ed-deck-desc').value.trim();
      draft.tags = $('ed-deck-tags').value.split(',').map(s => s.trim()).filter(Boolean);

      if (!draft.name) return toast('Informe um nome para o deck.', 'error');
      if (draft.cards.length === 0) return toast('Adicione pelo menos 1 carta.', 'error');

      for (const c of draft.cards) {
        c.clues = (c.clues || []).map(x => String(x || '').trim()).filter(Boolean);
        if (!c.answer || c.clues.length === 0) {
          return toast(`A carta "${c.answer || '(sem nome)'}" precisa de resposta e linhas preenchidas.`, 'error');
        }
      }

      try {
        if (state.editor.isNew) {
          await persistNewDeck(draft);
          toast(`Deck "${draft.name}" criado!`, 'success');
        } else {
          await persistUpdateDeck(draft);
          toast(`Deck "${draft.name}" atualizado!`, 'success');
        }
        populateDeckSelects();
        renderHomeDecks();
        renderAllDecks();
        $('modal-deck-editor').classList.add('hidden');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.querySelectorAll('.modal-tab').forEach(t => {
      t.addEventListener('click', () => switchGenTab(t.dataset.genTab));
    });
    $('gen-theme').addEventListener('input', () => {
      $('gen-prompt-preview').textContent = buildAiPromptText();
    });
    $('gen-count').addEventListener('change', () => {
      $('gen-prompt-preview').textContent = buildAiPromptText();
    });
    $('btn-copy-ai-prompt').addEventListener('click', () => {
      navigator.clipboard?.writeText(buildAiPromptText());
      toast('Prompt copiado!', 'success');
    });
    $('btn-run-gemini-gen').addEventListener('click', runDirectGeminiGeneration);

    $('import-file-input').addEventListener('change', ev => {
      const file = ev.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        $('import-json-textarea').value = reader.result || '';
        $('btn-validate-import').click();
      };
      reader.readAsText(file, 'utf-8');
    });

    $('btn-validate-import').addEventListener('click', () => {
      const preview = $('import-preview-box');
      try {
        const deck = parseAndValidateDeckJson($('import-json-textarea').value);
        state.validatedImportDeck = deck;
        const cats = countCategories(deck.cards);
        preview.classList.remove('hidden');
        preview.innerHTML = `
          <strong>JSON válido:</strong> "${escapeHtml(deck.name)}" com
          <strong>${deck.cards.length} cartas</strong>
          (${cats.Pessoa} Pessoa, ${cats.Lugar} Lugar, ${cats.Coisa} Coisa, ${cats.Ano} Ano, ${cats.Digital} Digital).
        `;
      } catch (err) {
        state.validatedImportDeck = null;
        preview.classList.remove('hidden');
        preview.innerHTML = `<strong style="color:var(--accent-10);">Erro no JSON:</strong> ${escapeHtml(err.message)}`;
      }
    });

    $('btn-save-import').addEventListener('click', async () => {
      try {
        const deck = state.validatedImportDeck || parseAndValidateDeckJson($('import-json-textarea').value);
        await persistNewDeck(deck);
        populateDeckSelects();
        renderHomeDecks();
        renderAllDecks();
        $('import-json-textarea').value = '';
        $('modal-generator').classList.add('hidden');
        toast(`Deck "${deck.name}" salvo com ${deck.cards.length} cartas!`, 'success');
        switchView('decks');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

    // Sync local pawn positions from separate /tabuleiro.html tab
    boardSyncChannel?.addEventListener('message', ev => {
      if (ev.data?.type === 'local_players_updated' && Array.isArray(ev.data.players)) {
        state.qp.players = ev.data.players;
        if (state.activeView === 'quickplay') renderQuickPlay();
      }
    });
    window.addEventListener('storage', ev => {
      if (ev.key === STORAGE_QP_PLAYERS) {
        state.qp.players = loadLocal(STORAGE_QP_PLAYERS, state.qp.players);
        if (state.activeView === 'quickplay') renderQuickPlay();
      }
    });

    // ==================== BOOT ====================
  bindEvents();
  initServerAndDecks();
})();
