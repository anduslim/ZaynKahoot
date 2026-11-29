// Quiz — phone controller
const socket = io();
const app = document.getElementById('app');
const params = new URLSearchParams(location.search);
const LS = { get: (k) => { try { return JSON.parse(localStorage.getItem('zk_' + k)); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem('zk_' + k, JSON.stringify(v)); } catch (e) {} } };

let playerId = LS.get('id');
let profile = LS.get('profile') || { name: '', avatar: null };
if (!profile.avatar || !profile.avatar.animal) profile.avatar = AVATAR.random();   // new player, or one saved before the animal avatars
let pickTab = 'animal';
let joined = false;
let S = null, key = '';
let steer = 0, btnSteer = 0, motionOK = false, sendTimer = null;
let mgStatus = null;
let catchGame = null;
let gameTitle = '';
let picks = [];            // multiple choice: the answers tapped so far
fetch('/config.json').then((r) => r.json()).then((c) => {
  applyStyle(c.style);
  gameTitle = c.title; document.title = c.title;
  const h = document.querySelector('h1.brand'); if (h) h.innerHTML = brandHTML(c.title);
}).catch(() => {});

// ------------------------------------------------------------- join + avatar builder
function joinScreen(err) {
  const pinNeeded = !params.get('pin');
  app.innerHTML = `
    <h1 class="brand">${gameTitle ? brandHTML(gameTitle) : '&nbsp;'}</h1>
    <div class="av-stage"><div class="av-preview" id="av">${avatarHTML(profile.avatar, 150)}</div>
      <button class="dice" id="dice" aria-label="Surprise me">🎲</button></div>
    <div class="av-name" id="avname"></div>
    ${pinNeeded ? `<label class="lbl">Game PIN<input class="txt" id="pin" inputmode="numeric" maxlength="4" placeholder="1234"></label>` : ''}
    <label class="lbl">Your group name<input class="txt" id="nm" maxlength="20" placeholder="e.g. The Shepherds" value="${esc(profile.name)}"></label>
    <div class="tabs" id="tabs">
      <button data-tab="animal">Animal</button><button data-tab="acc">Accessory</button><button data-tab="color">Colour</button>
    </div>
    <div class="picker" id="picker"></div>
    <div class="combo">${AVATAR.animals.length * AVATAR.accs.length * AVATAR.colors.length}+ combinations!</div>
    ${err ? `<div class="err">${esc(err)}</div>` : ''}
    <button class="cta" id="ready">I'm ready!</button>`;

  const nameEl = document.getElementById('avname');
  const showName = () => {
    const a = profile.avatar;
    nameEl.textContent = AVATAR.label('animal', a.animal) + (a.acc !== 'none' ? ' · ' + AVATAR.label('acc', a.acc) : '');
  };
  const refresh = () => {
    const box = document.getElementById('av');
    box.innerHTML = avatarHTML(profile.avatar, 150);
    box.classList.remove('boing'); void box.offsetWidth; box.classList.add('boing');
    showName(); drawPicker();
    Sound.init(); Sound.play('pop');
  };
  const drawPicker = () => {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === pickTab));
    const a = profile.avatar, el = document.getElementById('picker');
    if (pickTab === 'color') {
      el.className = 'picker colors';
      el.innerHTML = AVATAR.colors.map((c) => `<button class="sw ${c === a.color ? 'on' : ''}" style="background:${c}" data-v="${c}" aria-label="colour"></button>`).join('');
    } else {
      const list = pickTab === 'animal' ? AVATAR.animals : AVATAR.accs;
      el.className = 'picker tiles';
      el.innerHTML = list.map((k) => {
        const av = { ...a, [pickTab]: k };
        return `<button class="tile ${a[pickTab] === k ? 'on' : ''}" data-v="${k}">${avatarHTML(av, 58)}<span>${esc(AVATAR.label(pickTab, k))}</span></button>`;
      }).join('');
    }
    el.querySelectorAll('[data-v]').forEach((b) => b.onclick = () => { profile.avatar = { ...profile.avatar, [pickTab]: b.dataset.v }; refresh(); });
  };
  document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => { pickTab = b.dataset.tab; drawPicker(); });
  document.getElementById('dice').onclick = (e) => {
    profile.avatar = AVATAR.random();
    e.currentTarget.classList.remove('roll'); void e.currentTarget.offsetWidth; e.currentTarget.classList.add('roll');
    refresh();
  };
  showName(); drawPicker();

  document.getElementById('ready').onclick = async () => {
    const name = document.getElementById('nm').value.trim();
    if (!name) return joinScreen("Please type your group name");
    profile.name = name;
    LS.set('profile', profile);
    Sound.init(); Sound.play('join');
    await requestMotion();
    wakeLock();
    const pin = params.get('pin') || document.getElementById('pin')?.value;
    doJoin(pin);
  };
}

function doJoin(pin) {
  socket.emit('join', { playerId, name: profile.name, avatar: profile.avatar, pin }, (res) => {
    if (!res?.ok) { LS.set('id', null); playerId = null; return joinScreen(res?.error || 'Could not join'); }
    playerId = res.playerId; LS.set('id', playerId); joined = true;
    if (S) render(S, true);
    else waitScreen();
  });
}

socket.on('connect', () => { if (joined || (playerId && profile.name)) doJoin(params.get('pin')); });
socket.on('kicked', () => { joined = false; LS.set('id', null); playerId = null; app.innerHTML = `<div class="center"><div class="big">You've been removed from the game</div><button class="cta" onclick="location.reload()">Join again</button></div>`; });
socket.on('state', (st) => { S = st; applyStyle(st.style); if (st.title && st.title !== gameTitle) { gameTitle = st.title; document.title = st.title; } if (!joined) return; const k = st.phase + ':' + st.stepKind + ':' + (st.question?.index ?? '') + ':' + (st.mg?.type || ''); const changed = k !== key; key = k; render(st, changed); });
socket.on('mgStatus', (s) => { mgStatus = s; updateRacePlace(); });

// ------------------------------------------------------------- sensors
async function requestMotion() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      motionOK = r === 'granted';
    } else motionOK = 'DeviceOrientationEvent' in window;
  } catch (e) { motionOK = false; }
  window.addEventListener('deviceorientation', onTilt);
}
function onTilt(e) {
  if (e.gamma == null) return;
  motionOK = true;
  const ang = (screen.orientation && screen.orientation.angle) ?? window.orientation ?? 0;
  let v;
  if (ang === 90) v = e.beta; else if (ang === -90 || ang === 270) v = -e.beta; else if (ang === 180) v = -e.gamma; else v = e.gamma;
  let s = v / 28;
  if (Math.abs(s) < 0.08) s = 0;
  steer = Math.max(-1, Math.min(1, s));
  const w = document.getElementById('wheel');
  if (w) w.style.transform = `rotate(${currentSteer() * 70}deg)`;
}
const currentSteer = () => (btnSteer !== 0 ? btnSteer : steer);

let wl = null;
async function wakeLock() {
  try { wl = await navigator.wakeLock?.request('screen'); } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeLock(); });

// ------------------------------------------------------------- render
function meBar(st) {
  return `<div class="me-bar">${avatarHTML(st.me.avatar, 38)}<span class="nm">${esc(st.me.name)}</span><span class="sc">${st.me.score} pts</span></div>`;
}
function waitScreen(msg = "You're in!", sub = 'Look at the big screen') {
  app.innerHTML = `<div class="center">${avatarHTML(profile.avatar, 140)}<div class="big">${esc(msg)}</div><div class="group-name">${esc(profile.name || '')}</div><div class="sub">${esc(sub)}</div></div>
    ${S?.phase === 'lobby' ? '<button class="ghost" id="edit">Change group name or avatar</button>' : ''}`;
  const e = document.getElementById('edit'); if (e) e.onclick = () => { joined = false; joinScreen(); };
}

function stopSending() { clearInterval(sendTimer); sendTimer = null; }

function render(st, changed) {
  if (st.phase !== 'mg_play') { stopSending(); if (catchGame) { catchGame.destroy(); catchGame = null; } }
  const P = st.phase;
  if (P === 'lobby') return changed && waitScreen();
  if (P === 'intro' || P === 'showcase') {
    if (!changed) return;
    app.innerHTML = `${meBar(st)}<div class="center"><div style="font-size:90px;animation:floaty 2s infinite">👀</div><div class="big">Eyes on the big screen!</div><div class="sub">${esc(st.question?.text || '')}</div></div>`;
    return;
  }
  if (P === 'answering') {
    if (changed) picks = [];
    if (st.answer != null && app.dataset.v !== 'editing') {
      const k = 'locked:' + JSON.stringify(st.answer);
      if (!changed && app.dataset.v === k) return;
      app.dataset.v = k;
      const typed = st.question.type === 'text';
      app.innerHTML = `${meBar(st)}<div class="center"><div style="font-size:90px;animation:spin 2s linear infinite">⭐</div><div class="big">Answer locked in!</div>
        ${typed ? `<div class="my-answer">“${esc(st.answer)}”</div>` : ''}<div class="sub">Waiting for everyone…</div>
        ${typed ? '<button class="ghost" id="change">Change our answer</button>' : ''}</div>`;
      const c = document.getElementById('change');
      if (c) c.onclick = () => { app.dataset.v = 'editing'; answerPad(S, S.answer); };
      return;
    }
    if (app.dataset.v === 'editing') return;
    if (!changed && app.dataset.v === 'pad') return;
    app.dataset.v = 'pad';
    return answerPad(st);
  }
  if (P === 'grading') {
    if (!changed) return;
    app.dataset.v = '';
    app.innerHTML = `${meBar(st)}<div class="center"><div style="font-size:90px;animation:floaty 2s infinite">🧑‍⚖️</div><div class="big">The judges are checking!</div>
      ${typeof st.answer === 'string' ? `<div class="my-answer">“${esc(st.answer)}”</div>` : '<div class="sub">No answer this time</div>'}<div class="sub">Look at the big screen</div></div>`;
    return;
  }
  if (P === 'reveal' && !changed && app.dataset.v !== 'reveal:' + st.wasCorrect + (st.why || '')) changed = true;   // the host changed our verdict
  app.dataset.v = '';
  if (P === 'reveal') {
    if (!changed) return;
    app.dataset.v = 'reveal:' + st.wasCorrect + (st.why || '');
    const ok = st.wasCorrect;
    Sound.play(ok ? 'correct' : 'wrong');
    navigator.vibrate?.(ok ? [60, 40, 60] : 200);
    const streak = st.me.streak || 0;
    app.innerHTML = `${meBar(st)}<div class="center"><div class="result ${ok ? 'ok' : 'no'} pop">
      <div class="tick">${ok ? '✓' : st.answer == null ? (st.timed === false ? '🙈' : '⏰') : '✕'}</div>
      <div class="big">${ok ? 'Correct' : st.answer == null ? (st.timed === false ? 'No answer' : "Time's up!") : 'Not this time'}</div>
      ${ok && streak >= 2 ? `<div class="streak-pill">Answer streak 🔥 ${streak}</div>` : ''}
      <div class="gain">${ok ? '+ ' + st.me.lastGain : 'Answer: ' + esc(rightAnswer(st))}</div>
      ${st.why ? `<div class="why">${typeof st.answer === 'string' ? `<div class="mine">“${esc(st.answer)}”</div>` : ''}${st.why === 'The host checked this one' ? '👤' : '🤖'} ${esc(st.why)}</div>` : ''}</div>
      ${st.showRanks ? `<div class="rank-line">${st.me.rank <= 3 ? "You're on the podium! 🏆" : `You're ${ordinal(st.me.rank)} of ${st.me.of}`}</div>` : ''}</div>`;
    return;
  }
  if (P === 'mg_intro') { if (changed) mgIntro(st); return; }
  if (P === 'mg_play') {
    if (!changed) return;
    if (st.mg.type === 'catch') { catchGame = startCatch(st); return; }
    return steering(st);
  }
  if (P === 'mg_results') {
    if (!changed) return;
    app.innerHTML = `${meBar(st)}<div class="center"><div class="place pop">${st.mg.myPlace ? ordinal(st.mg.myPlace) : '—'}</div><div class="big">${st.mg.myPlace === 1 ? 'You won!' : 'Nice job!'}</div><div class="sub">Bonus +${st.mg.myBonus ?? 0} points</div></div>`;
    if (st.mg.myPlace && st.mg.myPlace <= 3) confetti();
    return;
  }
  if (P === 'scoreboard') {
    if (!changed) return;
    app.innerHTML = `${meBar(st)}<div class="center"><div class="bounce-in">${avatarHTML(st.me.avatar, 120)}</div><div class="sub">You are</div><div class="place pop">${ordinal(st.me.rank)}</div><div class="big">${st.me.score} points</div>
      ${st.me.streak >= 2 ? `<div class="streak-pill">🔥 ${st.me.streak} in a row!</div>` : ''}<div class="sub">Next question coming up!</div></div>`;
    return;
  }
  if (P === 'final') {
    if (!changed) return;
    const r = st.me.rank;
    app.innerHTML = `<div class="center">${avatarHTML(st.me.avatar, 130)}<div class="place pop">${ordinal(r)}</div><div class="big">${r === 1 ? 'CHAMPION! 🏆' : r <= 3 ? 'On the podium! 🎉' : 'Thanks for playing!'}</div><div class="sub">${st.me.score} points · ${esc(gameTitle)}</div></div>`;
    confetti();
  }
}

function rightAnswer(st) {
  const q = st.question;
  if (q.type === 'text') return (st.accepted || []).map((a) => a.split('/')[0].trim()).join(', ');
  return (Array.isArray(st.correct) ? st.correct : [st.correct]).map((i) => q.options[i]?.label || '').join(', ');
}

// typed answer: a text box and a send button (the group can change it until time is up)
function textPad(st, current = '') {
  const q = st.question;
  app.innerHTML = `<div class="qtxt">${esc(q.text)}</div>${q.hint ? `<div class="sub">${esc(q.hint)}</div>` : ''}
    <textarea class="txt-answer" id="ta" maxlength="200" rows="4" placeholder="Type your answer here">${esc(current)}</textarea>
    <button class="cta" id="send">Send answer ✍️</button>${meBar(st)}`;
  const ta = document.getElementById('ta');
  const send = () => {
    const v = ta.value.trim();
    if (!v) { ta.focus(); return; }
    Sound.play('tap'); navigator.vibrate?.(30);
    app.dataset.v = '';
    socket.emit('answer', v);
  };
  document.getElementById('send').onclick = send;
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
}

function answerPad(st, current) {
  const q = st.question;
  if (q.type === 'text') return textPad(st, current);
  const multi = q.type === 'choice' && q.pick > 1;
  let pad;
  if (q.type === 'pokemon') {
    pad = `<div class="pad pk">${q.options.map((o, i) => `<button data-i="${i}">${imgOrTile(o.img, o.label, '', '?')}<span>${esc(o.label)}</span></button>`).join('')}</div>`;
  } else {
    pad = `<div class="pad ${q.options.length > 4 ? 'six' : ''}">${q.options.map((o, i) => {
      let mid = '';
      if ((q.type === 'hero' || q.type === 'photo') && o.img) mid = imgOrTile(o.img, o.label, 'ph');
      else if (o.emoji) mid = `<span class="em">${esc(o.emoji)}</span>`;
      else if (o.colors) mid = `<span class="swatch" style="background:linear-gradient(90deg,${o.colors[0]} 50%,${o.colors[1]} 50%)"></span>`;
      return `<button data-i="${i}" class="${o.label.length > 22 ? 'long' : ''}" style="background:${OPT_COLORS[i]}"><span class="shape">${OPT_SHAPES[i]}</span>${mid}<span>${esc(o.label)}</span></button>`;
    }).join('')}</div>`;
  }
  app.innerHTML = `<div class="qtxt">${esc(q.text)}</div>${q.hint ? `<div class="sub">${esc(q.hint)}</div>` : ''}${pad}
    ${multi ? `<button class="cta" id="send" disabled>Pick ${q.pick} answers</button>` : ''}${meBar(st)}`;
  const send = document.getElementById('send');
  app.querySelectorAll('.pad button').forEach((b) => b.onclick = () => {
    Sound.play('tap'); navigator.vibrate?.(30);
    const i = Number(b.dataset.i);
    if (!multi) return socket.emit('answer', i);
    // multiple answers: tap to pick / unpick, then send
    if (picks.includes(i)) picks = picks.filter((x) => x !== i);
    else if (picks.length < q.pick) picks.push(i);
    else { picks.shift(); picks.push(i); }
    app.querySelectorAll('.pad button').forEach((x) => x.classList.toggle('picked', picks.includes(Number(x.dataset.i))));
    send.disabled = picks.length !== q.pick;
    send.textContent = picks.length === q.pick ? 'Send answers ✓' : `Pick ${q.pick - picks.length} more`;
  });
  if (send) send.onclick = () => { if (picks.length === q.pick) { Sound.play('tap'); socket.emit('answer', picks.slice()); } };
}

// ------------------------------------------------------------- mini games: steering
function mgIntro(st) {
  const t = st.mg.type;
  const txt = { climb: ['Hero Tower Escape!', 'Tilt your phone left and right to run. Ladders climb by themselves!'], race: ['Grand Prix!', 'Hold your phone flat-ish and tilt left and right to steer.'], catch: ['Catch the Mystery!', 'Circle the ball to spin it for a curveball, then swipe up when the ring is small and green!'] }[t];
  app.innerHTML = `${meBar(st)}<div class="center"><div class="big">${txt[0]}</div><div class="sub">${txt[1]}</div>
    ${t !== 'catch' ? `<div class="wheel" id="wheel"></div><div class="sub">${motionOK ? 'Try it now: the wheel follows your tilt' : 'Tilt not available. Use the big ◀ ▶ buttons in the game.'}</div>
      ${!motionOK ? '<button class="cta" id="perm">Turn on tilt</button>' : ''}` : '<div style="font-size:110px">📱⬆️</div>'}
    <div class="sub">Waiting for the host to start…</div></div>`;
  const p = document.getElementById('perm'); if (p) p.onclick = async () => { await requestMotion(); mgIntro(S); };
}

function steering(st) {
  const t = st.mg.type;
  app.innerHTML = `<div class="center" style="gap:20px">
    <div class="sub">${t === 'race' ? 'Tilt to steer!' : 'Tilt to run!'}</div>
    <div class="place" id="rplace">–</div><div class="sub" id="rsub"></div>
    <div class="wheel" id="wheel"></div>
    <div class="steer-btns"><button id="bl">◀</button><button id="br">▶</button></div></div>`;
  const hold = (el, v) => {
    const on = (e) => { e.preventDefault(); btnSteer = v; el.classList.add('on'); };
    const off = (e) => { e.preventDefault(); if (btnSteer === v) btnSteer = 0; el.classList.remove('on'); };
    el.addEventListener('touchstart', on, { passive: false }); el.addEventListener('touchend', off); el.addEventListener('touchcancel', off);
    el.addEventListener('mousedown', on); el.addEventListener('mouseup', off); el.addEventListener('mouseleave', off);
  };
  hold(document.getElementById('bl'), -1); hold(document.getElementById('br'), 1);
  stopSending();
  sendTimer = setInterval(() => {
    socket.volatile.emit('input', currentSteer());
    const w = document.getElementById('wheel'); if (w) w.style.transform = `rotate(${currentSteer() * 70}deg)`;
  }, 66);
  updateRacePlace();
}
function updateRacePlace() {
  const el = document.getElementById('rplace'); if (!el || !mgStatus) return;
  el.textContent = mgStatus.done ? '🏁' : ordinal(mgStatus.place);
  document.getElementById('rsub').textContent = mgStatus.done ? `Finished ${ordinal(mgStatus.place)}!` : mgStatus.lap ? `Lap ${mgStatus.lap} / ${mgStatus.laps}` : `Floor ${mgStatus.floor} / ${mgStatus.floors}`;
}

// ------------------------------------------------------------- mini game: catch
// The ball is two layers: the body (red top, white bottom, black band, round button) spins,
// while the lighting on top (shading, rim, gloss) stays put, so it reads as a lit 3D sphere.
const BALL_BODY = `<svg viewBox="0 0 100 100" width="100%" height="100%"><defs>
    <clipPath id="bclip"><circle cx="50" cy="50" r="47"/></clipPath>
    <linearGradient id="bred" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff4b4b"/><stop offset="1" stop-color="#d81e24"/></linearGradient>
    <linearGradient id="bwht" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#dfe5ec"/></linearGradient>
  </defs>
  <g clip-path="url(#bclip)">
    <rect x="0" y="0" width="100" height="50" fill="url(#bred)"/>
    <rect x="0" y="50" width="100" height="50" fill="url(#bwht)"/>
    <rect x="0" y="45" width="100" height="10" fill="#1b1b22"/>
  </g>
  <circle cx="50" cy="50" r="15" fill="#1b1b22"/>
  <circle cx="50" cy="50" r="10.5" fill="#f4f6f9"/>
  <circle cx="50" cy="50" r="6.5" fill="none" stroke="#c9d0d8" stroke-width="1.6"/>
  <circle cx="47" cy="47" r="2.4" fill="#fff"/>
</svg>`;
const BALL_LIGHT = `<svg viewBox="0 0 100 100" width="100%" height="100%"><defs>
    <radialGradient id="bshade" cx="36%" cy="30%" r="72%"><stop offset=".45" stop-color="#000" stop-opacity="0"/><stop offset=".85" stop-color="#000" stop-opacity=".28"/><stop offset="1" stop-color="#000" stop-opacity=".5"/></radialGradient>
    <radialGradient id="bgloss" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <radialGradient id="bbounce" cx="60%" cy="95%" r="40%"><stop offset="0" stop-color="#fff" stop-opacity=".35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  </defs>
  <circle cx="50" cy="50" r="47" fill="url(#bshade)"/>
  <circle cx="50" cy="50" r="47" fill="url(#bbounce)"/>
  <ellipse cx="33" cy="25" rx="17" ry="10" transform="rotate(-30 33 25)" fill="url(#bgloss)"/>
  <circle cx="22" cy="40" r="3" fill="#fff" opacity=".7"/>
  <circle cx="50" cy="50" r="47" fill="none" stroke="#111" stroke-width="2.5" opacity=".85"/>
</svg>`;

function startCatch(st) {
  const img = st.question?.mysteryImg || st.mysteryImg || '/assets/pokemon/pikachu.png';
  let balls = 3, busy = false, done = false;
  app.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'catch';
  root.innerHTML = `
    <div class="cloud" style="left:8%;top:9%;width:40%;height:5%"></div><div class="cloud" style="left:55%;top:17%;width:32%;height:4%"></div>
    <svg class="trees" viewBox="0 0 390 100" preserveAspectRatio="none"><path d="M0 100 V50 L14 20 L28 50 L40 12 L54 50 L66 24 L80 50 L94 8 L108 50 L120 26 L134 50 L148 14 L162 50 L176 22 L190 50 L204 10 L218 50 L232 26 L246 50 L260 16 L274 50 L288 24 L302 50 L316 12 L330 50 L344 26 L358 50 L372 18 L390 50 V100 Z" fill="#2F6B6E"/></svg>
    <div class="lake"></div><div class="grass"></div><div class="dirt"></div>
    <div class="bush" style="left:-8%"></div><div class="bush" style="right:-6%"></div>
    <div class="tag">??? · Mystery</div>
    <div class="shadow"></div>
    <div class="mon" id="mon">${shadowMonHTML(img)}</div>
    <div class="outer"></div><div class="inner" id="ring"></div>
    <div class="chance" id="chance">Get ready…</div>
    <div class="sparkle" style="left:16%;bottom:22%"></div><div class="sparkle" style="right:20%;bottom:28%;animation-delay:.6s"></div>
    <div class="ball-shadow"></div>
    <div class="ball" id="ball"><div class="ball-body" id="ballBody">${BALL_BODY}</div><div class="ball-light">${BALL_LIGHT}</div><div class="spin-ring" id="spinRing"></div></div>
    <div class="spin-tag" id="spinTag">Curveball ready!</div>
    <div class="msg" id="msg"></div>
    <div class="help">Circle to spin · swipe up</div>
    <div class="balls" id="balls"></div>`;
  document.body.appendChild(root);
  const ring = root.querySelector('#ring'), ball = root.querySelector('#ball'), mon = root.querySelector('#mon');
  const msg = root.querySelector('#msg'), chance = root.querySelector('#chance'), ballsEl = root.querySelector('#balls');
  const drawBalls = () => { ballsEl.innerHTML = [0, 1, 2].map((i) => `<i class="${i < 3 - balls ? 'used' : ''}"></i>`).join(''); };
  drawBalls();

  const body = root.querySelector('#ballBody'), spinTag = root.querySelector('#spinTag');
  // spin: circling a finger around the ball winds it up; it keeps spinning until thrown
  let spinAngle = 0, spinVel = 0, spinDir = 0, curve = false, lastT = performance.now();
  const setCurve = (on) => { curve = on; root.classList.toggle('curve', on); };

  // shrinking ring: scale 1 -> 0.3 every 1.6s
  let scale = 1, raf;
  const t0 = performance.now();
  (function loop(now) {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
    if (!curve && !busy) spinVel *= Math.pow(0.04, dt);            // loose spins die out, a wound-up curveball keeps going
    spinAngle += spinVel * dt;
    body.style.transform = `rotate(${spinAngle}deg)`;
    if (busy) return;
    const ph = ((now - t0) % 1600) / 1600;
    scale = 1 - 0.7 * ph;
    const good = scale < 0.55;
    ring.style.transform = `translate(-50%,-50%) scale(${scale})`;
    ring.style.borderColor = scale < 0.45 ? '#8EF0A8' : scale < 0.7 ? '#FFC93C' : '#FF6B6B';
    chance.textContent = scale < 0.45 ? 'Great chance!' : scale < 0.7 ? 'Good chance' : 'Hard!';
    chance.style.color = good ? '#8EF0A8' : '#fff';
  })(performance.now());

  const send = (state, caught = false) => socket.emit('catch', { balls, state, caught });

  // gestures: circle around the ball to spin it, swipe up (or tap low down) to throw
  let sy = null, st0 = 0, prevA = null, wound = 0, trail = [];
  const ballCentre = () => { const r = ball.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width]; };
  const start = (x, y) => { if (busy || done) return; sy = y; st0 = performance.now(); prevA = null; wound = 0; trail = [[x, y, st0]]; };
  const move = (x, y) => {
    if (sy == null || busy || done) return;
    const now = performance.now();
    trail.push([x, y, now]); if (trail.length > 8) trail.shift();
    const [cx, cy, w] = ballCentre();
    const d = Math.hypot(x - cx, y - cy);
    if (d < w * 0.25 || d > w * 1.6) { prevA = null; return; }      // only count circles drawn around the ball
    const a = Math.atan2(y - cy, x - cx);
    if (prevA != null) {
      let da = a - prevA; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
      wound += da;
      spinVel += (da * 180 / Math.PI) * 6;                             // the ball follows the finger
      spinVel = Math.max(-1600, Math.min(1600, spinVel));
      if (!curve && Math.abs(wound) > Math.PI * 1.5) {                  // about three quarters of a circle
        spinDir = Math.sign(wound); setCurve(true);
        spinVel = spinDir * 900;
        Sound.play('sparkle'); navigator.vibrate?.(25);
      }
    }
    prevA = a;
  };
  const finish = (x, y) => {
    if (sy == null || busy || done) return;
    const now = performance.now(), dy = sy - y, dt = now - st0;
    const old = trail.find((p) => now - p[2] < 140) || trail[0];
    const flick = old[1] - y > 40;                                       // fast upward flick at the end of a spin gesture
    const tap = Math.abs(dy) < 12 && dt < 350 && y > window.innerHeight * 0.65;
    if ((dy > 50 && Math.abs(wound) < Math.PI) || flick || tap) throwBall();
    sy = null;
  };
  root.addEventListener('touchstart', (e) => { const t = e.touches[0]; start(t.clientX, t.clientY); }, { passive: true });
  root.addEventListener('touchmove', (e) => { const t = e.touches[0]; move(t.clientX, t.clientY); }, { passive: true });
  root.addEventListener('touchend', (e) => { const t = e.changedTouches[0]; finish(t.clientX, t.clientY); });
  let mouseDown = false;
  root.addEventListener('mousedown', (e) => { mouseDown = true; start(e.clientX, e.clientY); });
  root.addEventListener('mousemove', (e) => { if (mouseDown) move(e.clientX, e.clientY); });
  root.addEventListener('mouseup', (e) => { mouseDown = false; finish(e.clientX, e.clientY); });

  async function throwBall() {
    busy = true;
    const s = scale, spun = curve;
    root.classList.add('flying');
    let p = s < 0.45 ? 0.75 : s < 0.7 ? 0.45 : 0.2;
    if (spun) p = Math.min(0.9, p + 0.12);                             // curveball bonus
    Sound.play('whoosh');
    send('throwing');
    if (spun) { msg.textContent = 'Curveball!'; setTimeout(() => { if (msg.textContent === 'Curveball!') msg.textContent = ''; }, 700); }
    else spinVel = 520;                                                 // a plain throw still tumbles
    // arc to the target; a curveball swings out to the side and hooks back in
    const rect = ball.getBoundingClientRect(), mrect = mon.getBoundingClientRect();
    const dy = (mrect.top + mrect.height * 0.55) - (rect.top + rect.height / 2);
    const side = spun ? spinDir * Math.min(110, window.innerWidth * 0.26) : 0;
    ball.animate([
      { transform: 'translate(-50%,0) scale(1)' },
      { transform: `translate(calc(-50% + ${side}px),${dy * 0.45}px) scale(.62)`, offset: 0.4 },
      { transform: `translate(calc(-50% + ${side * 0.6}px),${dy * 0.8}px) scale(.42)`, offset: 0.75 },
      { transform: `translate(-50%,${dy}px) scale(.32)` },
    ], { duration: spun ? 680 : 520, easing: 'cubic-bezier(.3,.6,.4,1)', fill: 'forwards' });
    await wait(spun ? 680 : 520);
    setCurve(false); spinVel = 0; root.classList.remove('flying');
    mon.style.transform = 'translate(-50%,-100%) scale(0)'; mon.style.opacity = 0;
    Sound.play('pop');
    send('wobble');
    let caught = true;
    for (let i = 0; i < 3; i++) {
      await wait(650);
      ball.classList.remove('shake'); void ball.offsetWidth; ball.classList.add('shake');
      Sound.play('shake'); navigator.vibrate?.(40);
      if (Math.random() > Math.pow(p, 1 / 3)) { caught = false; break; }
    }
    await wait(600);
    balls--;
    if (caught) {
      done = true;
      Sound.play('sparkle'); Sound.play('correct'); navigator.vibrate?.([80, 50, 80]);
      msg.textContent = 'Gotcha! ⭐';
      mon.querySelector('.shadowmon')?.classList.add('purified');
      mon.style.transform = 'translate(-50%,-100%) scale(1)'; mon.style.opacity = 1;
      ball.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: 'forwards' });
      root.querySelector('.tag').textContent = 'Caught it!';
      drawBalls(); send('caught', true); confetti();
      return;
    }
    // broke free
    Sound.play('boing');
    mon.style.transform = 'translate(-50%,-100%) scale(1)'; mon.style.opacity = 1;
    ball.getAnimations().forEach((a) => a.cancel());
    drawBalls();
    if (balls <= 0) {
      done = true; msg.textContent = 'It got away! 💨'; ball.style.opacity = 0;
      send('escaped');
      setTimeout(() => { mon.style.opacity = 0; }, 900);
      return;
    }
    msg.textContent = 'Oh no! It broke free!';
    send('aiming');
    setTimeout(() => { msg.textContent = ''; }, 1200);
    busy = false;
  }

  return { destroy() { cancelAnimationFrame(raf); root.remove(); } };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- boot
if (playerId && profile.name) { joined = true; waitScreen('Reconnecting…', ''); }
else joinScreen();
