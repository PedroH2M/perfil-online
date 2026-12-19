'use strict';

const STORAGE_QP_PLAYERS = 'perfil_online_qp_players_v3';
const RAILWAY_BACKEND_URL = 'https://perfil-backend-production.up.railway.app';
const IS_LOCAL_HOST = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) || window.location.hostname.endsWith('.up.railway.app');
const API_BASE = IS_LOCAL_HOST ? '' : RAILWAY_BACKEND_URL;
const PAWN_COLORS = ['#ff4b33', '#2563eb', '#16a34a', '#eab308', '#8b5cf6', '#ec4899', '#0d9488', '#f97316'];
const TRACK_COLORS = ['#7c3aed', '#ff4b33', '#f59e0b', '#10b981', '#0ea5e9'];

const params = new URLSearchParams(window.location.search);
const ROOM_CODE = (params.get('sala') || '').trim().toUpperCase();
const PLAYER_ID = (params.get('playerId') || '').trim();
const IS_ROOM_MODE = Boolean(ROOM_CODE);

const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('perfil_board_sync') : null;

// ==================== BUILD 41-SPACE SINUOUS PERFIL TRACK ====================
function buildBoardSpaces() {
  const coords = [];
  // Tier 1 (bottom, left -> right): 0..9
  for (let i = 0; i < 10; i++) coords.push({ x: 130 + i * 90, y: 600 });
  // Right U-turn: 10
  coords.push({ x: 995, y: 525 });
  // Tier 2 (lower-mid, right -> left): 11..20
  for (let i = 0; i < 10; i++) coords.push({ x: 940 - i * 90, y: 450 });
  // Left U-turn: 21
  coords.push({ x: 80, y: 370 });
  // Tier 3 (upper-mid, left -> right): 22..31
  for (let i = 0; i < 10; i++) coords.push({ x: 130 + i * 90, y: 290 });
  // Right U-turn: 32
  coords.push({ x: 995, y: 210 });
  // Tier 4 (top, right -> left into PERFIL finish): 33..40
  const topXs = [935, 830, 725, 620, 515, 410, 305, 180];
  topXs.forEach(x => coords.push({ x, y: 130 }));

  return coords.map((pt, idx) => ({
    index: idx,
    x: pt.x,
    y: pt.y,
    isStart: idx === 0,
    isFinish: idx === 40,
    isMilestone: idx > 0 && idx < 40 && idx % 10 === 0,
    color: idx === 0 ? '#16a34a' : (idx === 40 ? '#eab308' : TRACK_COLORS[idx % TRACK_COLORS.length])
  }));
}

const SPACES = buildBoardSpaces();

// ==================== STATE ====================
const state = {
  dim: '2d', // '2d' | '3d'
  players: [],
  selectedPawnId: null,
  eventSource: null,
  roomName: ''
};

// Tiny pop sound
let audioCtx = null;
function playHopSound() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(340, now);
    osc.frequency.exponentialRampToValueAtTime(620, now + 0.08);
    g.gain.setValueAtTime(0.001, now);
    g.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
    osc.connect(g);
    g.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.12);
  } catch { /* ignore */ }
}

function $(id) { return document.getElementById(id); }

function toast(msg) {
  const c = $('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function normalizePlayers(list) {
  return (list || []).map((p, idx) => ({
    id: p.id || `p_${idx}`,
    name: p.name || `Jogador ${idx + 1}`,
    score: Number(p.score) || 0,
    position: Math.max(0, Math.min(40, Number(p.position) || 0)),
    color: p.color || PAWN_COLORS[idx % PAWN_COLORS.length]
  }));
}

function loadLocalPlayers() {
  try {
    const raw = localStorage.getItem(STORAGE_QP_PLAYERS);
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed) && parsed.length > 0) return normalizePlayers(parsed);
  } catch { /* ignore */ }
  return normalizePlayers([
    { id: 'qp1', name: 'Jogador 1', score: 0, position: 0, color: PAWN_COLORS[0] },
    { id: 'qp2', name: 'Jogador 2', score: 0, position: 0, color: PAWN_COLORS[1] }
  ]);
}

function saveLocalPlayers() {
  try {
    localStorage.setItem(STORAGE_QP_PLAYERS, JSON.stringify(state.players));
    syncChannel?.postMessage({ type: 'local_players_updated', players: state.players });
  } catch { /* ignore */ }
}

// ==================== MOVE PIECE (LOCAL OR REAL-TIME ROOM) ====================
async function movePawnTo(playerId, targetPos) {
  const pos = Math.max(0, Math.min(40, Number(targetPos) || 0));
  const p = state.players.find(x => x.id === playerId);
  if (!p) return;

  p.position = pos;
  playHopSound();
  renderAll();

  if (IS_ROOM_MODE) {
    try {
      await fetch(`${API_BASE}/api/rooms/${encodeURIComponent(ROOM_CODE)}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerId: PLAYER_ID || playerId,
          type: 'move_piece',
          payload: { targetPlayerId: playerId, position: pos }
        })
      });
    } catch {
      toast('Falha ao sincronizar movimento com a sala.');
    }
  } else {
    saveLocalPlayers();
  }
}

// ==================== 2D REAL PERFIL SVG BOARD ====================
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function buildTrackSvgPath() {
  return SPACES.map((s, i) => `${i === 0 ? 'M' : 'L'} ${s.x} ${s.y}`).join(' ');
}

function pawnOffsetInSpace(idxInSpace, countInSpace) {
  if (countInSpace <= 1) return { dx: 0, dy: 0 };
  const angle = (idxInSpace / countInSpace) * Math.PI * 2 - Math.PI / 2;
  const r = countInSpace === 2 ? 15 : 18;
  return { dx: Math.cos(angle) * r, dy: Math.sin(angle) * r };
}

function render2DBoard() {
  const svg = $('perfil-svg-board');
  if (!svg) return;
  svg.innerHTML = '';

  // Defs for shadows & board texture
  const defs = svgEl('defs');
  defs.innerHTML = `
    <linearGradient id="boardMat" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1c352d"/>
      <stop offset="50%" stop-color="#172c26"/>
      <stop offset="100%" stop-color="#12231e"/>
    </linearGradient>
    <linearGradient id="goldGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fde047"/>
      <stop offset="100%" stop-color="#ca8a04"/>
    </linearGradient>
    <filter id="pawnShadow" x="-30%" y="-20%" width="160%" height="160%">
      <feDropShadow dx="0" dy="4" stdDeviation="3" flood-color="#000" flood-opacity="0.45"/>
    </filter>
  `;
  svg.appendChild(defs);

  // Outer physical board rim
  svg.appendChild(svgEl('rect', {
    x: 14, y: 14, width: 1072, height: 692, rx: 38,
    fill: '#161822', stroke: '#0b0c12', 'stroke-width': 4
  }));

  // Inner felt board surface
  svg.appendChild(svgEl('rect', {
    x: 28, y: 28, width: 1044, height: 664, rx: 28,
    fill: 'url(#boardMat)', stroke: '#34584c', 'stroke-width': 3
  }));

  // Decorative subtle PERFIL watermark in background
  const wm = svgEl('text', {
    x: 550, y: 390, 'text-anchor': 'middle',
    fill: 'rgba(255,255,255,0.045)', 'font-family': 'Fredoka, sans-serif',
    'font-size': 155, 'font-weight': 700, 'letter-spacing': 18,
    'pointer-events': 'none'
  });
  wm.textContent = 'PERFIL';
  svg.appendChild(wm);

  // Thick ribbon track road beneath spaces
  const d = buildTrackSvgPath();
  svg.appendChild(svgEl('path', {
    d, fill: 'none', stroke: '#0f1d18', 'stroke-width': 58,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  }));
  svg.appendChild(svgEl('path', {
    d, fill: 'none', stroke: 'rgba(255,255,255,0.14)', 'stroke-width': 48,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  }));

  // Render all 41 spaces
  const spacesGroup = svgEl('g', { id: 'svg-spaces-group' });
  SPACES.forEach(sp => {
    const g = svgEl('g', { class: 'svg-space', 'data-space-idx': sp.index });
    const r = sp.isStart || sp.isFinish ? 34 : (sp.isMilestone ? 27 : 23);

    g.appendChild(svgEl('circle', {
      cx: sp.x, cy: sp.y, r: r + 3,
      fill: '#161822'
    }));
    g.appendChild(svgEl('circle', {
      cx: sp.x, cy: sp.y, r,
      fill: sp.isFinish ? 'url(#goldGrad)' : sp.color,
      stroke: '#ffffff', 'stroke-width': sp.isStart || sp.isFinish ? 3 : 2
    }));

    const lbl = svgEl('text', {
      x: sp.x, y: sp.y + (sp.isStart || sp.isFinish ? 4 : 5),
      'text-anchor': 'middle',
      fill: sp.isFinish ? '#161822' : '#ffffff',
      'font-family': sp.isStart || sp.isFinish ? 'Fredoka, sans-serif' : 'JetBrains Mono, monospace',
      'font-size': sp.isStart || sp.isFinish ? 12 : 14,
      'font-weight': 700,
      'pointer-events': 'none'
    });
    lbl.textContent = sp.isStart ? 'INÍCIO' : (sp.isFinish ? 'PERFIL' : String(sp.index));
    g.appendChild(lbl);

    g.addEventListener('click', () => {
      if (state.selectedPawnId) movePawnTo(state.selectedPawnId, sp.index);
    });

    spacesGroup.appendChild(g);
  });
  svg.appendChild(spacesGroup);

  // Render sculpted 2D pawns on top of spaces
  const pawnsGroup = svgEl('g', { id: 'svg-pawns-group' });
  const bySpace = new Map();
  state.players.forEach(p => {
    const arr = bySpace.get(p.position) || [];
    arr.push(p);
    bySpace.set(p.position, arr);
  });

  state.players.forEach(p => {
    const sp = SPACES[p.position] || SPACES[0];
    const groupHere = bySpace.get(p.position) || [p];
    const idxHere = groupHere.indexOf(p);
    const { dx, dy } = pawnOffsetInSpace(idxHere, groupHere.length);
    const px = sp.x + dx;
    const py = sp.y + dy - 10;
    const isSel = p.id === state.selectedPawnId;

    const pg = svgEl('g', {
      class: 'svg-pawn',
      transform: `translate(${px}, ${py})`,
      filter: 'url(#pawnShadow)',
      'data-pawn-id': p.id
    });

    if (isSel) {
      pg.appendChild(svgEl('circle', {
        cx: 0, cy: 10, r: 22,
        fill: 'none', stroke: '#ffffff', 'stroke-width': 3,
        'stroke-dasharray': '6 4'
      }));
    }

    // Classic PERFIL conical pawn silhouette
    pg.appendChild(svgEl('ellipse', { cx: 0, cy: 12, rx: 14, ry: 6, fill: '#161822' }));
    pg.appendChild(svgEl('path', {
      d: 'M -13 11 L -6 -10 L 6 -10 L 13 11 Q 0 16 -13 11 Z',
      fill: p.color, stroke: '#161822', 'stroke-width': 2.2
    }));
    pg.appendChild(svgEl('circle', {
      cx: 0, cy: -14, r: 10,
      fill: p.color, stroke: '#161822', 'stroke-width': 2.2
    }));
    // Glossy highlight
    pg.appendChild(svgEl('circle', { cx: -3.5, cy: -17, r: 3, fill: 'rgba(255,255,255,0.45)' }));

    // Initial on pawn head
    const init = svgEl('text', {
      x: 0, y: -10, 'text-anchor': 'middle',
      fill: '#ffffff', 'font-family': 'Fredoka, sans-serif',
      'font-size': 11, 'font-weight': 700, 'pointer-events': 'none'
    });
    init.textContent = p.name.charAt(0).toUpperCase();
    pg.appendChild(init);

    // Drag & drop directly on 2D SVG map!
    enable2DPawnDrag(svg, pg, p);
    pawnsGroup.appendChild(pg);
  });

  svg.appendChild(pawnsGroup);
}

function enable2DPawnDrag(svg, pawnEl, player) {
  let pointerId = null;
  let dragging = false;
  let startClientX = 0;
  let startClientY = 0;

  function clientToSvg(cx, cy) {
    const pt = svg.createSVGPoint();
    pt.x = cx;
    pt.y = cy;
    const ctm = svg.getScreenCTM();
    return ctm ? pt.matrixTransform(ctm.inverse()) : { x: 0, y: 0 };
  }

  pawnEl.addEventListener('pointerdown', ev => {
    ev.stopPropagation();
    pointerId = ev.pointerId;
    startClientX = ev.clientX;
    startClientY = ev.clientY;
    dragging = false;
    state.selectedPawnId = player.id;
    renderDock();
    try { pawnEl.setPointerCapture(pointerId); } catch { /* ignore */ }
  });

  pawnEl.addEventListener('pointermove', ev => {
    if (pointerId !== ev.pointerId) return;
    if (!dragging && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) > 6) {
      dragging = true;
      pawnEl.classList.add('is-dragging');
    }
    if (!dragging) return;
    const pSvg = clientToSvg(ev.clientX, ev.clientY);
    pawnEl.setAttribute('transform', `translate(${pSvg.x}, ${pSvg.y - 10})`);
  });

  function endDrag(ev) {
    if (pointerId !== ev.pointerId) return;
    pointerId = null;
    if (!dragging) {
      render2DBoard();
      return;
    }
    dragging = false;
    pawnEl.classList.remove('is-dragging');
    const pSvg = clientToSvg(ev.clientX, ev.clientY);
    // Find nearest board space
    let bestIdx = player.position;
    let bestDist = Infinity;
    for (const sp of SPACES) {
      const d = Math.hypot(sp.x - pSvg.x, sp.y - pSvg.y);
      if (d < bestDist) { bestDist = d; bestIdx = sp.index; }
    }
    movePawnTo(player.id, bestIdx);
  }

  pawnEl.addEventListener('pointerup', endDrag);
  pawnEl.addEventListener('pointercancel', endDrag);
}

// ==================== 3D REAL PERFIL BOARD (THREE.JS) ====================
const threeState = {
  loaded: false,
  loading: false,
  THREE: null,
  renderer: null,
  scene: null,
  camera: null,
  tileMeshes: [],
  pawnMeshes: new Map(), // playerId -> { group, currentPos, targetPos, hopT }
  haloMesh: null,
  // Spherical orbit camera state
  yaw: 0,
  pitch: 0.78,
  radius: 21,
  targetYaw: 0,
  targetPitch: 0.78,
  targetRadius: 21,
  rafId: null
};

function spaceTo3D(sp) {
  return {
    x: (sp.x - 550) / 48,
    z: (sp.y - 360) / 48
  };
}

function makeTileTexture(THREE, label, bgColor, textColor = '#ffffff') {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(64, 64, 58, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = textColor;
  ctx.font = label.length > 2 ? 'bold 28px Fredoka, sans-serif' : 'bold 46px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 64, 66);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

async function init3DBoard() {
  if (threeState.loaded || threeState.loading) return;
  threeState.loading = true;
  $('three-loading').classList.remove('hidden');

  try {
    const THREE = await import('https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js');
    threeState.THREE = THREE;

    const host = $('three-canvas-host');
    const w = host.clientWidth || window.innerWidth;
    const h = host.clientHeight || 500;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.innerHTML = '';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 100);

    // Warm tabletop studio lighting
    const hemi = new THREE.HemisphereLight(0xffffff, 0x2a3b34, 1.05);
    scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xfff9f0, 1.25);
    dir.position.set(10, 18, 12);
    dir.castShadow = true;
    dir.shadow.mapSize.set(1024, 1024);
    dir.shadow.camera.near = 2;
    dir.shadow.camera.far = 45;
    dir.shadow.camera.left = -15;
    dir.shadow.camera.right = 15;
    dir.shadow.camera.top = 12;
    dir.shadow.camera.bottom = -12;
    scene.add(dir);

    // Physical Board Base Slab (dark carbon frame + emerald felt top)
    const rimMesh = new THREE.Mesh(
      new THREE.BoxGeometry(23.2, 0.65, 15.2),
      new THREE.MeshStandardMaterial({ color: 0x161822, roughness: 0.55, metalness: 0.15 })
    );
    rimMesh.position.y = -0.35;
    rimMesh.receiveShadow = true;
    scene.add(rimMesh);

    const feltMesh = new THREE.Mesh(
      new THREE.BoxGeometry(22.2, 0.12, 14.2),
      new THREE.MeshStandardMaterial({ color: 0x19332b, roughness: 0.88 })
    );
    feltMesh.position.y = 0.02;
    feltMesh.receiveShadow = true;
    scene.add(feltMesh);

    // Subtle track connecting tube
    const pathPts = SPACES.map(sp => {
      const p = spaceTo3D(sp);
      return new THREE.Vector3(p.x, 0.12, p.z);
    });
    const curve = new THREE.CatmullRomCurve3(pathPts, false, 'catmullrom', 0.15);
    const roadMesh = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 180, 0.24, 8, false),
      new THREE.MeshStandardMaterial({ color: 0x10221c, roughness: 0.7 })
    );
    roadMesh.scale.y = 0.35;
    roadMesh.position.y = 0.08;
    roadMesh.receiveShadow = true;
    scene.add(roadMesh);

    // 41 Raised 3D Colored Track Tiles
    threeState.tileMeshes = [];
    SPACES.forEach(sp => {
      const pos = spaceTo3D(sp);
      const rad = sp.isStart || sp.isFinish ? 0.76 : (sp.isMilestone ? 0.6 : 0.52);
      const label = sp.isStart ? 'INÍCIO' : (sp.isFinish ? 'PERFIL' : String(sp.index));
      const tex = makeTileTexture(THREE, label, sp.color, sp.isFinish ? '#161822' : '#ffffff');

      const sideMat = new THREE.MeshStandardMaterial({ color: 0x161822, roughness: 0.5 });
      const topMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.35 });
      const cyl = new THREE.Mesh(
        new THREE.CylinderGeometry(rad, rad * 1.05, 0.2, 28),
        [sideMat, topMat, sideMat]
      );
      cyl.position.set(pos.x, 0.16, pos.z);
      cyl.castShadow = true;
      cyl.receiveShadow = true;
      cyl.userData = { spaceIndex: sp.index };
      scene.add(cyl);
      threeState.tileMeshes.push(cyl);
    });

    // Selection Halo Ring under active pawn
    const halo = new THREE.Mesh(
      new THREE.RingGeometry(0.42, 0.56, 32),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide })
    );
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.3;
    scene.add(halo);
    threeState.haloMesh = halo;

    threeState.renderer = renderer;
    threeState.scene = scene;
    threeState.camera = camera;
    threeState.loaded = true;

    bind3DInteractions(renderer.domElement);
    sync3DPawns();
    start3DLoop();

    window.addEventListener('resize', handle3DResize);
  } catch (err) {
    console.error(err);
    toast('Não foi possível carregar o modo 3D neste navegador. Voltando para 2D.');
    setDimMode('2d');
  } finally {
    threeState.loading = false;
    $('three-loading').classList.add('hidden');
  }
}

function create3DPawnMesh(THREE, colorHex) {
  const group = new THREE.Group();
  const points = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.36, 0.0),
    new THREE.Vector2(0.38, 0.1),
    new THREE.Vector2(0.28, 0.2),
    new THREE.Vector2(0.17, 0.78),
    new THREE.Vector2(0.22, 0.84),
    new THREE.Vector2(0.14, 0.92),
    new THREE.Vector2(0.0, 0.92)
  ];
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(colorHex),
    roughness: 0.24,
    metalness: 0.08
  });

  const body = new THREE.Mesh(new THREE.LatheGeometry(points, 24), mat);
  body.castShadow = true;
  group.add(body);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 24, 18), mat);
  head.position.y = 1.12;
  head.castShadow = true;
  group.add(head);

  return group;
}

function sync3DPawns() {
  if (!threeState.loaded) return;
  const { THREE, scene, pawnMeshes } = threeState;

  const activeIds = new Set(state.players.map(p => p.id));
  for (const [id, rec] of pawnMeshes.entries()) {
    if (!activeIds.has(id)) {
      scene.remove(rec.group);
      pawnMeshes.delete(id);
    }
  }

  const bySpace = new Map();
  state.players.forEach(p => {
    const arr = bySpace.get(p.position) || [];
    arr.push(p);
    bySpace.set(p.position, arr);
  });

  state.players.forEach(p => {
    const sp = SPACES[p.position] || SPACES[0];
    const base3 = spaceTo3D(sp);
    const groupHere = bySpace.get(p.position) || [p];
    const idxHere = groupHere.indexOf(p);
    const off = pawnOffsetInSpace(idxHere, groupHere.length);
    const tx = base3.x + off.dx / 48;
    const tz = base3.z + off.dy / 48;

    let rec = pawnMeshes.get(p.id);
    if (!rec) {
      const group = create3DPawnMesh(THREE, p.color);
      group.userData = { pawnId: p.id };
      group.position.set(tx, 0.26, tz);
      scene.add(group);
      rec = {
        group,
        fromX: tx, fromZ: tz,
        toX: tx, toZ: tz,
        hopT: 1
      };
      pawnMeshes.set(p.id, rec);
    } else if (Math.hypot(rec.toX - tx, rec.toZ - tz) > 0.02) {
      rec.fromX = rec.group.position.x;
      rec.fromZ = rec.group.position.z;
      rec.toX = tx;
      rec.toZ = tz;
      rec.hopT = 0;
    }
  });
}

function bind3DInteractions(dom) {
  const { THREE } = threeState;
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  let down = false;
  let dragged = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;

  dom.addEventListener('pointerdown', ev => {
    down = true;
    dragged = false;
    startX = lastX = ev.clientX;
    startY = lastY = ev.clientY;
    try { dom.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
  });

  dom.addEventListener('pointermove', ev => {
    if (!down) return;
    const dx = ev.clientX - lastX;
    const dy = ev.clientY - lastY;
    lastX = ev.clientX;
    lastY = ev.clientY;

    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
      dragged = true;
    }
    if (dragged) {
      threeState.targetYaw -= dx * 0.007;
      threeState.targetPitch = Math.max(0.28, Math.min(1.48, threeState.targetPitch + dy * 0.006));
    }
  });

  dom.addEventListener('pointerup', ev => {
    if (!down) return;
    down = false;
    if (dragged) return;

    // Raycast click on 3D pawns or tiles!
    const rect = dom.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, threeState.camera);

    const pawnGroups = [...threeState.pawnMeshes.values()].map(r => r.group);
    const pawnHits = raycaster.intersectObjects(pawnGroups, true);
    if (pawnHits.length > 0) {
      let obj = pawnHits[0].object;
      while (obj && !obj.userData.pawnId) obj = obj.parent;
      if (obj && obj.userData.pawnId) {
        state.selectedPawnId = obj.userData.pawnId;
        playHopSound();
        renderDock();
        return;
      }
    }

    const tileHits = raycaster.intersectObjects(threeState.tileMeshes, false);
    if (tileHits.length > 0 && state.selectedPawnId) {
      const idx = tileHits[0].object.userData.spaceIndex;
      if (typeof idx === 'number') movePawnTo(state.selectedPawnId, idx);
    }
  });

  dom.addEventListener('wheel', ev => {
    ev.preventDefault();
    threeState.targetRadius = Math.max(10, Math.min(34, threeState.targetRadius + ev.deltaY * 0.015));
  }, { passive: false });
}

function handle3DResize() {
  if (!threeState.loaded) return;
  const host = $('three-canvas-host');
  const w = host.clientWidth || window.innerWidth;
  const h = host.clientHeight || 500;
  threeState.camera.aspect = w / h;
  threeState.camera.updateProjectionMatrix();
  threeState.renderer.setSize(w, h);
}

function start3DLoop() {
  if (threeState.rafId) return;
  const tick = () => {
    threeState.rafId = requestAnimationFrame(tick);
    if (state.dim !== '3d' || !threeState.loaded) return;

    // Smooth camera orbit damping
    threeState.yaw += (threeState.targetYaw - threeState.yaw) * 0.12;
    threeState.pitch += (threeState.targetPitch - threeState.pitch) * 0.12;
    threeState.radius += (threeState.targetRadius - threeState.radius) * 0.12;

    const r = threeState.radius;
    const x = r * Math.sin(threeState.yaw) * Math.cos(threeState.pitch);
    const y = r * Math.sin(threeState.pitch);
    const z = r * Math.cos(threeState.yaw) * Math.cos(threeState.pitch);
    threeState.camera.position.set(x, y, z);
    threeState.camera.lookAt(0, 0.2, 0);

    // Parabolic pawn hop animations
    for (const [id, rec] of threeState.pawnMeshes.entries()) {
      if (rec.hopT < 1) {
        rec.hopT = Math.min(1, rec.hopT + 0.065);
        const t = rec.hopT;
        const ease = 1 - Math.pow(1 - t, 3);
        const px = rec.fromX + (rec.toX - rec.fromX) * ease;
        const pz = rec.fromZ + (rec.toZ - rec.fromZ) * ease;
        const py = 0.26 + Math.sin(t * Math.PI) * 1.45;
        rec.group.position.set(px, py, pz);
      }
      if (id === state.selectedPawnId && threeState.haloMesh) {
        threeState.haloMesh.position.x = rec.group.position.x;
        threeState.haloMesh.position.z = rec.group.position.z;
        const s = 1 + Math.sin(performance.now() * 0.006) * 0.12;
        threeState.haloMesh.scale.set(s, s, 1);
      }
    }

    threeState.renderer.render(threeState.scene, threeState.camera);
  };
  tick();
}

// ==================== DOCK & MODE SWITCHER ====================
function renderDock() {
  const listEl = $('dock-pawns-list');
  const infoEl = $('dock-active-info');

  if (!state.selectedPawnId && state.players[0]) {
    state.selectedPawnId = state.players[0].id;
  }
  const active = state.players.find(p => p.id === state.selectedPawnId) || state.players[0];

  listEl.innerHTML = state.players.map(p => `
    <button class="dock-pawn-pill ${active && p.id === active.id ? 'active' : ''}" data-pick-pawn="${p.id}" type="button">
      <span class="dock-pawn-swatch" style="background:${p.color}"></span>
      <span>${p.name}</span>
      <span class="dock-pawn-pos">${p.position}</span>
    </button>
  `).join('');

  listEl.querySelectorAll('[data-pick-pawn]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedPawnId = btn.dataset.pickPawn;
      renderAll();
    });
  });

  if (active) {
    const lbl = active.position === 0 ? 'INÍCIO' : (active.position === 40 ? 'PERFIL (FIM)' : `Casa ${active.position}`);
    infoEl.innerHTML = `Peão: <strong>${active.name}</strong> · ${lbl}`;
  } else {
    infoEl.textContent = 'Nenhum peão na mesa';
  }
}

function renderAll() {
  renderDock();
  render2DBoard();
  if (threeState.loaded) sync3DPawns();
}

function setDimMode(dim) {
  state.dim = dim;
  $('btn-mode-2d').classList.toggle('active', dim === '2d');
  $('btn-mode-3d').classList.toggle('active', dim === '3d');
  $('board-2d-view').classList.toggle('active', dim === '2d');
  $('board-3d-view').classList.toggle('active', dim === '3d');
  $('cam-presets').classList.toggle('hidden', dim !== '3d');

  if (dim === '3d') {
    if (!threeState.loaded) init3DBoard();
    else { handle3DResize(); sync3DPawns(); }
  }
}

// ==================== ROOM SSE / LOCAL SYNC ====================
function initRoomSync() {
  const badge = $('board-mode-badge');
  badge.textContent = `SALA ${ROOM_CODE} · AO VIVO`;
  badge.classList.add('is-live');
  $('btn-back-game').href = `/?sala=${encodeURIComponent(ROOM_CODE)}`;

  const es = new EventSource(`${API_BASE}/api/rooms/${encodeURIComponent(ROOM_CODE)}/events?playerId=${encodeURIComponent(PLAYER_ID || 'board')}`);
  state.eventSource = es;

  es.addEventListener('state', ev => {
    try {
      const room = JSON.parse(ev.data);
      state.players = normalizePlayers(room.players);
      if (!state.selectedPawnId) {
        state.selectedPawnId = (PLAYER_ID && state.players.some(p => p.id === PLAYER_ID))
          ? PLAYER_ID
          : (state.players[0]?.id || null);
      }
      renderAll();
    } catch { /* ignore */ }
  });

  es.onerror = () => {
    // Auto-reconnects
  };
}

function initLocalSync() {
  $('board-mode-badge').textContent = 'MESA LOCAL';
  $('btn-add-local-pawn').classList.remove('hidden');
  state.players = loadLocalPlayers();
  state.selectedPawnId = state.players[0]?.id || null;
  renderAll();

  window.addEventListener('storage', ev => {
    if (ev.key === STORAGE_QP_PLAYERS) {
      state.players = loadLocalPlayers();
      renderAll();
    }
  });

  syncChannel?.addEventListener('message', ev => {
    if (ev.data?.type === 'local_players_updated') {
      state.players = normalizePlayers(ev.data.players);
      renderAll();
    }
  });
}

// ==================== WIRE EVENTS ====================
$('btn-mode-2d').addEventListener('click', () => setDimMode('2d'));
$('btn-mode-3d').addEventListener('click', () => setDimMode('3d'));

document.querySelectorAll('[data-cam]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.dataset.cam === 'top') {
      threeState.targetYaw = 0;
      threeState.targetPitch = 1.46;
      threeState.targetRadius = 22;
    } else {
      threeState.targetYaw = 0;
      threeState.targetPitch = 0.78;
      threeState.targetRadius = 21;
    }
  });
});

document.querySelectorAll('[data-step]').forEach(btn => {
  btn.addEventListener('click', () => {
    const active = state.players.find(p => p.id === state.selectedPawnId);
    if (!active) return;
    movePawnTo(active.id, active.position + Number(btn.dataset.step));
  });
});

$('btn-add-local-pawn').addEventListener('click', () => {
  const name = prompt('Nome do novo peão:', `Jogador ${state.players.length + 1}`);
  if (!name || !name.trim()) return;
  const id = `qp_${Math.random().toString(36).slice(2, 8)}`;
  state.players.push({
    id,
    name: name.trim().slice(0, 20),
    score: 0,
    position: 0,
    color: PAWN_COLORS[state.players.length % PAWN_COLORS.length]
  });
  state.selectedPawnId = id;
  saveLocalPlayers();
  renderAll();
});

$('btn-reset-pawns').addEventListener('click', async () => {
  if (!confirm('Voltar todos os peões para a casa INÍCIO (0)?')) return;
  for (const p of state.players) {
    await movePawnTo(p.id, 0);
  }
  toast('Todos os peões voltaram para o início!');
});

$('btn-copy-board-link').addEventListener('click', () => {
  navigator.clipboard?.writeText(window.location.href);
  toast('Link do tabuleiro copiado!');
});

if (IS_ROOM_MODE) initRoomSync();
else initLocalSync();
