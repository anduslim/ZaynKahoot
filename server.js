// Party quiz game server (question sets, phones as controllers)
const express = require('express');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const store = require('./content-store');
const judge = require('./judge');
const tts = require('./tts');

// Questions + settings: the admin panel's saved copy if there is one, otherwise content.js.
// `edited` is the full list the admin edits (switched-off questions included); `content` is
// what the running game uses. Edits saved mid-game wait in `pending` until the next game.
let { content: edited, fromFile } = store.load();
let content = store.live(edited);
let pending = null;
let showRanks = true;                 // scoreboard after each question; the host can switch it live

// Admin password: ADMIN_PASSWORD, or a random code printed below when the server starts.
const ADMIN_KEY = process.env.ADMIN_PASSWORD || String(crypto.randomInt(100000, 1000000));

// Optional key for the /preview page (question browser for co-organisers). Without it the page is open.
const PREVIEW_KEY = process.env.PREVIEW_KEY || '';
const PORT = process.env.PORT || 3000;
const WIFI = {
  ssid: process.env.WIFI_SSID || '',
  password: process.env.WIFI_PASSWORD || '',
  type: process.env.WIFI_TYPE || 'WPA',
};

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 5000, pingTimeout: 8000 });

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: 0 }));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three')));
app.use('/vendor/fredoka', express.static(path.join(__dirname, 'node_modules/@fontsource/fredoka')));
app.use('/vendor/nunito', express.static(path.join(__dirname, 'node_modules/@fontsource/nunito')));
app.use('/vendor/socket.io-client', express.static(path.join(__dirname, 'node_modules/socket.io/client-dist')));
app.get('/', (req, res) => res.redirect('/play'));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public/host.html')));
app.get('/play', (req, res) => res.sendFile(path.join(__dirname, 'public/play.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public/admin.html')));
app.get('/judge', (req, res) => res.sendFile(path.join(__dirname, 'public/judge.html')));   // the host's phone: answers, verdicts, Next
app.get('/preview', (req, res) => res.sendFile(path.join(__dirname, 'public/preview.html')));
app.get('/:slug/preview', (req, res, next) => (req.params.slug === 'api' ? next() : res.sendFile(path.join(__dirname, 'public/preview.html'))));   // one set: /<set slug>/preview

// ---------------------------------------------------------------- preview API (read-only question browser)
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const previewOnly = (req, res, next) => {
  if (!PREVIEW_KEY) return next();
  const k = String(req.get('x-preview-key') || req.query.key || '');
  if (!safeEq(k, PREVIEW_KEY) && !safeEq(k, ADMIN_KEY)) return res.status(401).json({ error: 'This preview needs the preview key' });
  next();
};
app.get('/api/preview', previewOnly, (req, res) => {
  const c = pending || edited;
  res.json({
    title: c.title, style: c.style, activeSet: c.activeSet, mode: c.mode, ai: judge.info().enabled,
    sets: c.sets.map((x) => ({ id: x.id, name: x.name, title: x.title || c.title, points: x.points, timer: x.timer !== false, quizOnly: !!x.quizOnly, questions: x.questions })),
  });
});
// try a typed answer against the judge (local match + AI), so organisers can test the grading
const tries = new Map();
app.post('/api/preview/grade', previewOnly, express.json({ limit: '8kb' }), async (req, res) => {
  const ip = req.ip || 'x', now = Date.now();
  const t = (tries.get(ip) || []).filter((x) => now - x < 60000);
  if (t.length >= 20) return res.status(429).json({ error: 'Too many tries. Wait a minute' });
  t.push(now); tries.set(ip, t);
  const c = pending || edited;
  const q = c.sets.flatMap((x) => x.questions).find((x) => x.id === req.body?.qid);
  const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!q || q.type !== 'text') return res.status(400).json({ error: 'Not a typed-answer question' });
  if (!text) return res.status(400).json({ error: 'Type an answer first' });
  const match = judge.localMatch(q, text);
  if (!judge.enabled()) return res.json({ correct: match, by: 'match', note: match ? '' : 'No AI model set: the host would judge this one' });
  try {
    const r = (await judge.judge(q, [{ id: 'a', text }], c.title)).a;
    if (!r) throw new Error('The AI skipped this answer');
    res.json({ correct: r.correct, by: 'ai', reason: r.reason });
  } catch (e) {
    res.json({ correct: match, by: 'match', note: `AI failed: ${e.message}` });
  }
});

// ---------------------------------------------------------------- admin API
const adminOnly = (req, res, next) => {
  const k = String(req.get('x-admin-key') || '');
  if (!safeEq(k, ADMIN_KEY)) return res.status(401).json({ error: 'Wrong admin password' });
  next();
};
const adminState = () => ({
  content: pending || edited,
  pending: !!pending,
  savedToFile: fromFile,
  phase: game.phase,
  players: activePlayers().length,
  wifi: !!WIFI.ssid,
  publicUrl: process.env.PUBLIC_URL || '',
  passwordFromEnv: !!process.env.ADMIN_PASSWORD,
  ai: judge.info(),
  tts: tts.info(),
  previewKey: !!PREVIEW_KEY,
});
// AI judge address / model / key from Admin → Settings (saved in DATA_DIR/ai.json, wins over LLM_* env)
app.put('/api/admin/ai', adminOnly, express.json({ limit: '8kb' }), (req, res) => {
  try { res.json({ ok: true, ai: judge.setConfig(req.body || {}) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/admin/ai/models', adminOnly, async (req, res) => {
  try { res.json({ ok: true, models: await judge.models() }); } catch (e) { res.json({ ok: false, error: e.message }); }
});
app.post('/api/admin/ai-test', adminOnly, async (req, res) => {
  if (!judge.enabled()) return res.json({ ok: false, error: 'Set the AI address first' });
  try { res.json(await judge.test()); } catch (e) { res.json({ ok: false, error: e.message }); }
});
// Natural voice (Speaches / any OpenAI-compatible /v1/audio/speech) from Admin → Settings, saved in DATA_DIR/tts.json
app.put('/api/admin/tts', adminOnly, express.json({ limit: '8kb' }), (req, res) => {
  try { res.json({ ok: true, tts: tts.setConfig(req.body || {}) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/admin/tts/voices', adminOnly, async (req, res) => {
  if (!tts.enabled()) return res.json({ ok: false, error: 'Save the voice address first' });
  res.json({ ok: true, ...(await tts.voices()) });
});
// The host screen (and Admin's Test button) fetch speech here; the quiz server talks to the speech app,
// so only the server needs to reach it. Text is capped and answers are cached.
let ttsBusy = 0;
app.get('/api/tts', async (req, res) => {
  if (!tts.enabled()) return res.status(404).json({ error: 'The natural voice is off' });
  if (ttsBusy >= 4) return res.status(429).json({ error: 'Busy' });
  ttsBusy++;
  try {
    const buf = await tts.speech(String(req.query.text || '').slice(0, tts.MAX_TEXT));
    res.set('cache-control', 'private, max-age=3600').type('audio/mpeg').send(buf);
  } catch (e) { res.status(502).json({ error: e.message }); }
  finally { ttsBusy--; }
});
app.get('/api/admin/content', adminOnly, (req, res) => res.json(adminState()));
app.get('/api/admin/defaults', adminOnly, (req, res) => res.json(store.defaults()));
app.put('/api/admin/content', adminOnly, express.json({ limit: '1mb' }), (req, res) => {
  let c;
  try { c = store.sanitize(req.body?.content); } catch (e) { return res.status(400).json({ error: e.message }); }
  store.save(c); fromFile = true;
  const restart = req.body?.restart === true;
  if (game.phase === 'lobby' || restart) {
    applyContent(c);
    if (restart && game.phase !== 'lobby') resetGame(true);
    else broadcast();
  } else {
    pending = c;                                        // applied when the host resets / starts a new game
    if (content.style !== c.style) { content.style = c.style; broadcast(); }   // the look changes straight away
  }
  res.json({ ok: true, applied: !pending, ...adminState() });
});
app.post('/api/admin/restore', adminOnly, (req, res) => {
  store.clearSaved(); fromFile = false;
  const c = store.defaults();
  if (game.phase === 'lobby') { applyContent(c); broadcast(); } else pending = c;
  res.json({ ok: true, ...adminState() });
});
// image upload for new questions: raw body, saved to DATA_DIR/uploads
const IMG_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
app.post('/api/admin/upload', adminOnly, express.raw({ type: Object.keys(IMG_TYPES), limit: '12mb' }), (req, res) => {
  const ext = IMG_TYPES[req.get('content-type')];
  if (!ext || !req.body?.length) return res.status(400).json({ error: 'Send a PNG, JPG, WebP or GIF image' });
  const base = String(req.query.name || 'photo').toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'photo';
  const file = `${base}-${Date.now().toString(36)}${ext}`;
  fs.mkdirSync(store.UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(store.UPLOAD_DIR, file), req.body);
  res.json({ ok: true, path: '/uploads/' + file });
});
// every picture the editor can pick from
app.get('/api/admin/images', adminOnly, (req, res) => {
  const walk = (dir, url) => {
    let out = [];
    if (!fs.existsSync(dir)) return out;
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) out = out.concat(walk(path.join(dir, f.name), `${url}/${f.name}`));
      else if (/\.(png|jpe?g|webp|gif|svg)$/i.test(f.name)) out.push(`${url}/${f.name}`);
    }
    return out;
  };
  res.json([...walk(path.join(__dirname, 'public/assets'), '/assets'), ...walk(store.UPLOAD_DIR, '/uploads')].sort());
});
app.get('/qr.svg', async (req, res) => {
  try {
    const svg = await QRCode.toString(String(req.query.text || ''), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').send(svg);
  } catch (e) { res.status(400).send('bad'); }
});
app.get('/config.json', (req, res) => {
  const esc = (s) => s.replace(/([\\;,:"])/g, '\\$1');
  res.json({
    title: content.title,
    style: content.style,
    wifiSsid: content.quizOnly ? '' : WIFI.ssid,
    wifiQr: WIFI.ssid && !content.quizOnly ? `WIFI:T:${WIFI.type};S:${esc(WIFI.ssid)};P:${esc(WIFI.password)};;` : '',
    publicUrl: process.env.PUBLIC_URL || '',
    tts: tts.enabled(),
  });
});

// ---------------------------------------------------------------- game state
let steps = [];
function applyContent(c) {
  edited = c; pending = null;
  content = store.live(c);
  showRanks = content.showRankings !== false;
  steps = content.mode === 'games'
    ? [...content.gamesOnly.filter((g) => g.on).map((g) => ({ kind: 'game', type: g.type })), { kind: 'final' }]   // mini games only
    : [
      ...content.questions.map((q, i) => ({ kind: 'question', qi: i })),
      ...(content.finale !== 'none' ? [{ kind: 'finale' }] : []),
      { kind: 'final' },
    ];
}
applyContent(edited);

const BOT_NAMES = ['Robo Rex', 'Captain Byte', 'Zippy', 'Noodle', 'Turbo Tim', 'Sparkle', 'Bolt', 'Pixel Pat', 'Mango', 'Wobble'];
// avatar choices (drawn by public/js/avatars.js; keep these lists in step with it)
const COLORS = ['#E5383B', '#F97316', '#D49B00', '#2BA84A', '#06B6D4', '#3A86FF', '#8B5CF6', '#EC4899'];
const ANIMALS = ['bear', 'fox', 'cat', 'panda', 'penguin', 'frog', 'owl', 'bunny', 'dog', 'monkey', 'dino', 'unicorn'];
const ACCS = ['none', 'party', 'crown', 'headphones', 'sunglasses', 'glasses', 'bow', 'cap', 'wizard', 'flowers', 'cake', 'pirate'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const randomAvatar = () => ({ animal: pick(ANIMALS), acc: pick(ACCS), color: pick(COLORS) });
function cleanAvatar(a) {
  a = a && typeof a === 'object' ? a : {};
  return {
    animal: ANIMALS.includes(a.animal) ? a.animal : 'bear',
    acc: ACCS.includes(a.acc) ? a.acc : 'none',
    color: /^#[0-9a-fA-F]{6}$/.test(String(a.color)) ? a.color : COLORS[0],
  };
}

// New game (Reset button, or an admin "save and restart"); picks up any saved admin edits.
function resetGame(keepPlayers) {
  if (pending) applyContent(pending);
  const old = game.players;
  newGame();
  if (keepPlayers) for (const [id, p] of old) { p.score = 0; p.lastGain = 0; p.answer = null; p.streak = 0; clearVerdict(p); game.players.set(id, p); }
  else for (const p of old.values()) if (p.socketId) io.to(p.socketId).emit('kicked');
  broadcast();
}

let game;
function newGame() {
  game = {
    pin: String(Math.floor(1000 + Math.random() * 9000)),
    phase: 'lobby',
    step: -1,
    players: new Map(),
    deadline: 0,
    remaining: 0,
    paused: false,
    answerOpenedAt: 0,
    mg: null,
    lastRanks: {},
    grading: null,          // typed answers: { status: 'off' | 'checking' | 'done' | 'error', error }
  };
}
newGame();

const currentStep = () => steps[game.step] || null;
// pictures for the tower runners and the catch mystery, from the full question list
const heroImgs = () => (store.allQuestions(edited).find((x) => x.type === 'hero')?.options || []).map((o) => o.img);
const mysteryImg = () => store.allQuestions(edited).find((x) => x.type === 'pokemon')?.mysteryImg;
const currentQ = () => {
  const s = currentStep();
  return s && s.kind === 'question' ? content.questions[s.qi] : null;
};
const activePlayers = () => [...game.players.values()].filter((p) => !p.kicked);
const ranked = () => activePlayers().sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

// p.answer: an option index, a list of indexes (choice), or the typed text (text)
const picked = (p, i) => (Array.isArray(p.answer) ? p.answer.includes(i) : p.answer === i);
const hasText = (p) => typeof p.answer === 'string' && p.answer.trim() !== '';
function answerCorrect(q, p) {
  if (!q || p.answer == null) return false;
  if (q.type === 'text') return p.verdict === true;
  if (q.type === 'choice') return Array.isArray(p.answer) && p.answer.length === q.pick && p.answer.every((i) => q.correct.includes(i));
  return p.answer === q.correct;
}
const clearVerdict = (p) => { p.verdict = null; p.verdictBy = null; p.verdictReason = ''; };
const SHOW_ANSWER = ['reveal', 'mg_intro', 'mg_play', 'mg_results', 'scoreboard'];

function publicQuestion(q) {
  if (!q) return null;
  const { correct, answers, notes, ...rest } = q;
  const extra = q.type === 'height' ? { heightPhoto: content.heightPhoto } : {};
  return { ...rest, ...extra, index: content.questions.indexOf(q), total: content.questions.length };
}

function mgType() {
  if (!game.mg) return null;
  return game.mg.type;
}

function hostView() {
  const q = currentQ();
  const showAnswer = SHOW_ANSWER.includes(game.phase);
  const counts = q ? q.options.map((_, i) => activePlayers().filter((p) => picked(p, i)).length) : [];
  return {
    title: content.title,
    style: content.style,
    points: content.points,
    hideWifi: !!content.quizOnly,                  // quiz-only sets: no Wi-Fi QR in the lobby
    showRanks,
    timed: content.timer,                          // false: no countdown, the host moves on
    grading: game.grading,
    accepted: q?.type === 'text' && (showAnswer || game.phase === 'grading') ? q.answers : null,
    pin: game.pin,
    phase: game.phase,
    step: game.step,
    stepKind: currentStep()?.kind || null,
    question: publicQuestion(q),
    correct: q && showAnswer ? q.correct : null,
    counts,
    answered: activePlayers().filter((p) => p.answer != null).length,
    paused: game.paused,
    remaining: !content.timer ? 0 : game.paused ? game.remaining : Math.max(0, game.deadline - Date.now()),
    timeLimit: q ? q.timeLimit * 1000 : 0,
    mg: game.mg && { type: game.mg.type, status: game.mg.status, results: game.mg.results, endsAt: game.mg.endsAt, bonus: game.mg.bonus },
    players: ranked().map((p) => ({
      id: p.id, name: p.name, avatar: p.avatar, score: p.score, lastGain: p.lastGain,
      answer: p.answer, connected: p.connected, bot: p.bot, prevRank: game.lastRanks[p.id] ?? null, hero: p.hero ?? 0, streak: p.streak || 0,
      verdict: p.verdict ?? null, verdictBy: p.verdictBy || null, verdictReason: p.verdictReason || '',
      correct: q && showAnswer ? answerCorrect(q, p) : null,
    })),
    isLast: game.step === steps.length - 1,
    heroImgs: heroImgs(),
    mysteryImg: mysteryImg(),
    games: content.games,
  };
}

function playerView(p) {
  const q = currentQ();
  const r = ranked();
  const showAnswer = SHOW_ANSWER.includes(game.phase);
  return {
    title: content.title,
    style: content.style,
    showRanks,
    accepted: q?.type === 'text' && showAnswer ? q.answers : null,
    phase: game.phase,
    timed: content.timer,
    stepKind: currentStep()?.kind || null,
    me: { id: p.id, name: p.name, avatar: p.avatar, score: p.score, lastGain: p.lastGain, rank: r.indexOf(p) + 1, of: r.length, streak: p.streak || 0 },
    question: publicQuestion(q),
    answer: p.answer,
    correct: q && showAnswer ? q.correct : null,
    wasCorrect: q && showAnswer ? answerCorrect(q, p) : null,
    // why a typed answer got (or missed) the point: the AI's short reason, or the host's call
    why: q?.type === 'text' && showAnswer && typeof p.answer === 'string' && p.answer.trim()
      ? (p.verdictBy === 'host' ? 'The host checked this one' : p.verdictReason || '') : '',
    paused: game.paused,
    mysteryImg: mysteryImg(),
    mg: game.mg && { type: game.mg.type, hero: p.hero, endsAt: game.mg.endsAt, myBonus: game.mg.bonus?.[p.id] ?? null, myPlace: game.mg.results ? game.mg.results.indexOf(p.id) + 1 : null },
  };
}

function broadcast() {
  io.to('host').emit('state', hostView());
  for (const p of game.players.values()) {
    if (p.socketId && !p.bot) io.to(p.socketId).emit('state', playerView(p));
  }
}

// ---------------------------------------------------------------- phase flow
function goto(phase) {
  game.phase = phase;
  if (phase === 'answering') {
    const q = currentQ();
    for (const p of game.players.values()) { p.answer = null; p.answerAt = null; clearVerdict(p); }
    game.grading = null;
    game.answerOpenedAt = Date.now();
    game.deadline = content.timer ? Date.now() + q.timeLimit * 1000 : Infinity;
    game.paused = false;
    scheduleBotAnswers(q);
  }
  if (phase === 'grading') startGrading();
  if (phase === 'reveal') scoreQuestion();
  broadcast();
}

// answering is over: typed answers go to the judges first, everything else straight to the reveal
const endAnswering = () => goto(currentQ()?.type === 'text' ? 'grading' : 'reveal');

// ---- typed answers: local word match now, then the AI model; the host can override any verdict
function startGrading() {
  const q = currentQ();
  for (const p of activePlayers()) {
    clearVerdict(p);
    if (!hasText(p)) { p.verdict = false; p.verdictBy = 'blank'; continue; }
    if (judge.localMatch(q, p.answer)) { p.verdict = true; p.verdictBy = 'match'; p.verdictReason = 'That matches the answer.'; }
  }
  runAI();
}
async function runAI() {
  const g = game, step = game.step, q = currentQ();
  // the AI only gets the answers the word match could not settle, so it has less to write
  const list = activePlayers().filter((p) => hasText(p) && p.verdictBy !== 'host' && p.verdictBy !== 'match');
  if (!judge.enabled()) { g.grading = { status: 'off' }; return; }
  if (!list.length) { g.grading = { status: 'done' }; return; }
  g.grading = { status: 'checking' };
  broadcast();
  try {
    const r = await judge.judge(q, list.map((p) => ({ id: p.id, text: p.answer })), content.title);
    if (game !== g || g.step !== step || g.phase !== 'grading') return;          // the host moved on
    let missing = 0;
    for (const p of list) {
      const v = r[p.id];
      if (p.verdictBy === 'host') continue;
      if (!v) { missing++; continue; }
      p.verdict = v.correct; p.verdictBy = 'ai'; p.verdictReason = v.reason;
    }
    g.grading = missing ? { status: 'error', error: `The AI skipped ${missing} answer${missing > 1 ? 's' : ''}` } : { status: 'done' };
  } catch (e) {
    if (game !== g || g.step !== step) return;
    console.warn('  AI judge failed:', e.message);
    g.grading = { status: 'error', error: e.message };
  }
  broadcast();
}
// the host taps an answer: right / wrong. During the reveal the score is corrected too.
function setVerdict(id, correct) {
  const q = currentQ(), p = game.players.get(id);
  if (!q || q.type !== 'text' || !p || !hasText(p) || !['grading', 'reveal', 'scoreboard'].includes(game.phase)) return;
  const was = answerCorrect(q, p);
  p.verdict = !!correct; p.verdictBy = 'host'; p.verdictReason = '';
  if (game.phase !== 'grading' && was !== answerCorrect(q, p)) {
    const d = p.verdict ? content.points : -content.points;
    p.score += d; p.lastGain = Math.max(0, (p.lastGain || 0) + d);
    p.streak = p.verdict ? (p.streak || 0) + 1 : 0;
  }
  broadcast();
}

function scoreQuestion() {
  const q = currentQ();
  game.lastRanks = Object.fromEntries(ranked().map((p, i) => [p.id, i + 1]));
  for (const p of activePlayers()) {
    const ok = answerCorrect(q, p);
    p.lastGain = 0;
    p.streak = ok ? (p.streak || 0) + 1 : 0;                       // answers right in a row
    if (ok) { p.lastGain = content.points; p.score += p.lastGain; }  // points for being right; speed doesn't matter
    // remember chosen hero for the climb game
    if (q.type === 'hero') p.hero = p.answer != null ? p.answer : Math.floor(Math.random() * q.options.length);
  }
}

function startMinigame(type) {
  // no superhero question answered (mini games only, or it was skipped): give everyone a random hero
  if (type === 'climb') { const n = heroImgs().length || 1; for (const p of activePlayers()) if (p.hero == null) p.hero = Math.floor(Math.random() * n); }
  game.mg = { type, status: {}, results: null, bonus: null, endsAt: 0 };
  game.lastRanks = Object.fromEntries(ranked().map((p, i) => [p.id, i + 1]));
  for (const p of activePlayers()) p.lastGain = 0;
  goto('mg_intro');
}

function playMinigame() {
  const dur = { climb: content.games.climbSeconds * 1000, catch: content.games.catchSeconds * 1000, race: 120000 }[game.mg.type];
  game.mg.endsAt = Date.now() + dur;
  if (game.mg.type === 'catch') {
    for (const p of activePlayers()) game.mg.status[p.id] = { balls: 3, state: 'aiming', caught: false, done: false };
    scheduleBotCatch();
  }
  goto('mg_play');
}

function finishMinigame(order) {
  if (game.phase !== 'mg_play') return;
  const ids = new Set(activePlayers().map((p) => p.id));
  order = order.filter((id) => ids.has(id));
  for (const id of ids) if (!order.includes(id)) order.push(id);
  const mult = game.mg.type === 'race' ? content.raceMultiplier : 1;
  const finishedSet = game.mg.finished ? new Set(game.mg.finished) : null;
  game.mg.results = order;
  game.mg.bonus = {};
  order.forEach((id, i) => {
    const p = game.players.get(id);
    const placed = !finishedSet || finishedSet.has(id);
    const base = placed ? (content.minigameBonus[i] ?? content.minigameParticipation) : content.minigameParticipation;
    const b = Math.round(base * mult);
    game.mg.bonus[id] = b;
    p.lastGain = b;
    p.score += b;
  });
  goto('mg_results');
}

function finishCatch() {
  const st = game.mg.status;
  const order = activePlayers()
    .map((p) => ({ id: p.id, s: st[p.id] || { caught: false, balls: 0 } }))
    .sort((a, b) => (b.s.caught - a.s.caught) || (b.s.balls - a.s.balls) || ((a.s.t || 1e12) - (b.s.t || 1e12)))
    .map((x) => x.id);
  game.mg.finished = order.filter((id) => st[id]?.caught);
  finishMinigame(order);
}

function advance() {
  const s = currentStep();
  switch (game.phase) {
    case 'lobby':
      game.step = 0;
      if (steps[0].kind === 'game') startMinigame(steps[0].type); else goto('intro');
      break;
    case 'intro':
      if (s.kind === 'question') goto(currentQ().type === 'text' ? 'answering' : 'showcase');   // nothing to showcase for typed answers
      break;
    case 'showcase':
      goto('answering'); break;
    case 'answering':
      endAnswering(); break;
    case 'grading':
      goto('reveal'); break;
    case 'reveal': {
      const q = currentQ();
      if (q.minigame) startMinigame(q.minigame); else if (showRanks) goto('scoreboard'); else nextStep();
      break;
    }
    case 'mg_intro':
      playMinigame(); break;
    case 'mg_play':
      if (game.mg.type === 'catch') finishCatch();
      else io.to('host').emit('forceFinish');
      break;
    case 'mg_results':
      if (showRanks) goto('scoreboard'); else nextStep();
      break;
    case 'scoreboard':
      nextStep(); break;
  }
}
function nextStep() {
  game.step++;
  game.mg = null;
  if (currentStep().kind === 'question') goto('intro');
  else if (currentStep().kind === 'game') startMinigame(currentStep().type);
  else if (currentStep().kind === 'finale') startMinigame(content.finale);
  else goto('final');
}

setInterval(() => {
  if (game.phase === 'answering' && !game.paused && Date.now() >= game.deadline) endAnswering();
  if (game.phase === 'mg_play' && game.mg.type === 'catch' && Date.now() >= game.mg.endsAt) finishCatch();
}, 200);

// Timed sets end early once every group has answered. A group whose phone dropped off for a moment
// (screen locked, Wi-Fi blip) still counts, so nobody is skipped. Untimed sets wait for the host.
const everyoneAnswered = () => { const all = activePlayers(); return all.length > 0 && all.every((p) => p.answer != null); };
function maybeEndAnswering() {
  if (game.phase !== 'answering' || !content.timer || !everyoneAnswered()) return;
  const step = game.step;
  setTimeout(() => game.phase === 'answering' && game.step === step && everyoneAnswered() && endAnswering(), currentQ()?.type === 'text' ? 2000 : 700);
}

function maybeEndCatch() {
  const st = game.mg.status;
  const live = activePlayers().filter((p) => p.connected || p.bot);
  if (live.every((p) => st[p.id]?.done)) setTimeout(() => game.phase === 'mg_play' && finishCatch(), 2500);
}

// ---------------------------------------------------------------- bots
function addBots(n) {
  for (let i = 0; i < n; i++) {
    const id = 'bot-' + Math.random().toString(36).slice(2, 8);
    const name = BOT_NAMES[game.players.size % BOT_NAMES.length] + (game.players.size >= BOT_NAMES.length ? ' ' + game.players.size : '');
    game.players.set(id, {
      id, name, bot: true, connected: true, score: 0, lastGain: 0, answer: null,
      avatar: randomAvatar(), streak: 0,
    });
  }
  broadcast();
}

function scheduleBotAnswers(q) {
  for (const p of activePlayers().filter((p) => p.bot)) {
    const delay = 1500 + Math.random() * (q.timeLimit * 600);
    setTimeout(() => {
      if (game.phase !== 'answering' || p.answer != null) return;
      p.answer = botAnswer(q);
      p.answerAt = Date.now();
      broadcast();
      maybeEndAnswering();
    }, delay);
  }
}

function botAnswer(q) {
  const right = Math.random() < 0.55;
  const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  if (q.type === 'text') return right ? q.answers[Math.floor(Math.random() * q.answers.length)].split('/')[0].trim() : pick(['I don\'t know', 'Santa Claus', 'a big house', 'the snowman']);
  if (q.type === 'choice') return shuffle(right ? q.correct : q.options.map((_, i) => i)).slice(0, q.pick).sort((a, b) => a - b);
  return right ? q.correct : Math.floor(Math.random() * q.options.length);
}

function scheduleBotCatch() {
  for (const p of activePlayers().filter((p) => p.bot)) {
    const throwOnce = () => {
      if (game.phase !== 'mg_play' || !game.mg || game.mg.type !== 'catch') return;
      const s = game.mg.status[p.id];
      if (s.done) return;
      s.state = 'wobble';
      broadcast();
      setTimeout(() => {
        if (!game.mg || game.mg.type !== 'catch') return;
        s.balls--;
        if (Math.random() < 0.4) { s.caught = true; s.done = true; s.state = 'caught'; s.t = Date.now(); }
        else if (s.balls <= 0) { s.done = true; s.state = 'escaped'; }
        else { s.state = 'aiming'; setTimeout(throwOnce, 1500 + Math.random() * 3000); }
        broadcast();
        maybeEndCatch();
      }, 2200);
    };
    setTimeout(throwOnce, 2000 + Math.random() * 4000);
  }
}

// ---------------------------------------------------------------- sockets
io.on('connection', (socket) => {
  socket.on('host:hello', () => {
    socket.join('host');
    socket.data.host = true;
    socket.emit('state', hostView());
  });

  // Each host screen says which screen it is moving on from. A press or auto-step that arrives after the
  // game has already moved on (two host screens open, a double tap) is ignored, so it can't skip a phase.
  socket.on('host:advance', (from) => {
    if (!socket.data.host) return;
    if (from && (from.phase !== game.phase || from.step !== game.step)) return;
    advance();
  });
  socket.on('host:pause', () => {
    if (!socket.data.host || game.phase !== 'answering' || !content.timer) return;
    if (game.paused) { game.deadline = Date.now() + game.remaining; game.paused = false; }
    else { game.remaining = Math.max(0, game.deadline - Date.now()); game.paused = true; }
    broadcast();
  });
  socket.on('host:kick', (id) => {
    if (!socket.data.host) return;
    const p = game.players.get(id);
    if (!p) return;
    if (p.socketId) io.to(p.socketId).emit('kicked');
    game.players.delete(id);
    broadcast();
  });
  socket.on('host:bots', (n) => socket.data.host && addBots(Math.min(20, Number(n) || 5)));
  socket.on('host:ranks', () => { if (!socket.data.host) return; showRanks = !showRanks; broadcast(); });
  socket.on('host:verdict', (v) => socket.data.host && v && setVerdict(String(v.id), v.correct === true));
  socket.on('host:regrade', () => { if (socket.data.host && game.phase === 'grading') runAI(); });
  socket.on('host:reset', (keepPlayers) => {
    if (!socket.data.host) return;
    resetGame(keepPlayers);
  });
  socket.on('host:mgResults', (order) => {
    if (!socket.data.host || game.phase !== 'mg_play') return;
    game.mg.finished = order.finished || null;
    finishMinigame(order.order || order);
  });
  socket.on('host:mgStatus', (status) => {
    if (!socket.data.host || !game.mg) return;
    // lightweight relay of race/climb progress to phones (place etc.)
    for (const [id, s] of Object.entries(status)) {
      const p = game.players.get(id);
      if (p && p.socketId) io.to(p.socketId).volatile.emit('mgStatus', s);
    }
  });

  // ---- players
  socket.on('join', ({ playerId, name, avatar, pin }, ack) => {
    let p = playerId && game.players.get(playerId);
    if (!p) {
      if (pin && String(pin) !== game.pin) return ack?.({ ok: false, error: 'Wrong game PIN' });
      if (activePlayers().length >= 24) return ack?.({ ok: false, error: 'Game is full' });
      const id = playerId || 'p-' + Math.random().toString(36).slice(2, 10);
      p = { id, score: 0, lastGain: 0, answer: null, bot: false, streak: 0 };
      game.players.set(id, p);
    }
    if (name) p.name = String(name).replace(/\s+/g, ' ').trim().slice(0, 20);
    if (avatar) p.avatar = cleanAvatar(avatar);
    p.name = p.name || 'Player';
    p.avatar = p.avatar || randomAvatar();
    p.socketId = socket.id;
    p.connected = true;
    socket.data.playerId = p.id;
    ack?.({ ok: true, playerId: p.id, pin: game.pin });
    broadcast();
  });

  socket.on('profile', ({ name, avatar }) => {
    const p = game.players.get(socket.data.playerId);
    if (!p) return;
    if (name) p.name = String(name).replace(/\s+/g, ' ').trim().slice(0, 20);
    if (avatar) p.avatar = cleanAvatar(avatar);
    p.ready = true;
    broadcast();
  });

  socket.on('answer', (val) => {
    const p = game.players.get(socket.data.playerId);
    const q = currentQ();
    if (!p || !q || game.phase !== 'answering' || game.paused) return;
    if (q.type === 'text') {                                         // typed answer; can be changed until time is up
      const t = String(val ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!t) return;
      p.answer = t;
    } else if (p.answer != null) return;
    else if (q.type === 'choice') {
      const list = [...new Set((Array.isArray(val) ? val : [val]).map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < q.options.length);
      if (list.length !== q.pick) return;
      p.answer = list.sort((a, b) => a - b);
    } else {
      if (typeof val !== 'number' || val < 0 || val >= q.options.length) return;
      p.answer = val;
    }
    p.answerAt = Date.now();
    broadcast();
    maybeEndAnswering();
  });

  socket.on('input', (steer) => {
    const id = socket.data.playerId;
    if (!id || game.phase !== 'mg_play') return;
    io.to('host').volatile.emit('input', { id, steer: Math.max(-1, Math.min(1, Number(steer) || 0)) });
  });

  socket.on('catch', (s) => {
    const id = socket.data.playerId;
    if (!id || game.phase !== 'mg_play' || game.mg.type !== 'catch') return;
    const cur = game.mg.status[id] || { balls: 3 };
    if (cur.done) return;
    cur.balls = Math.max(0, Math.min(3, Number(s.balls)));
    cur.state = String(s.state || 'aiming').slice(0, 12);
    if (s.caught) { cur.caught = true; cur.done = true; cur.t = Date.now(); }
    else if (cur.balls <= 0 && s.state === 'escaped') cur.done = true;
    game.mg.status[id] = cur;
    broadcast();
    maybeEndCatch();
  });

  socket.on('disconnect', () => {
    const p = game.players.get(socket.data.playerId);
    if (p && p.socketId === socket.id) { p.connected = false; broadcast(); }
  });
});

server.listen(PORT, () => {
  console.log(`\n  ${content.title} running`);
  console.log(`  Host screen : http://localhost:${PORT}/host`);
  console.log(`  Players     : http://localhost:${PORT}/play`);
  console.log(`  Admin panel : http://localhost:${PORT}/admin  (password: ${process.env.ADMIN_PASSWORD ? 'from ADMIN_PASSWORD' : ADMIN_KEY})`);
  console.log(`  Preview     : http://localhost:${PORT}/preview${PREVIEW_KEY ? '?key=<PREVIEW_KEY>' : '  (open to anyone; set PREVIEW_KEY to lock it)'}`);
  console.log(`  AI judge    : ${judge.enabled() ? `${judge.info().model || 'default model'} at ${judge.info().baseUrl}` : 'off (set it in Admin → Settings, or LLM_BASE_URL); the host judges typed answers'}`);
  console.log(`  Questions   : ${fromFile ? store.SAVE_FILE + ' (edited in the admin panel)' : 'content.js'}`);
  console.log(`  For phones (HTTPS needed for tilt on iPhone):  cloudflared tunnel --url http://localhost:${PORT}\n`);
});
