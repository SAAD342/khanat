// خانات: لعبة مسابقات بين فريقين. كل فريق يختار تصنيفات، وكل تصنيف فيه أسئلة بدرجات ٢٠٠ و٤٠٠ و٦٠٠.
// وضعين: شاشة وحدة (المقدم يتحكم بكل شي) أو أونلاين (كل فريق من جواله والمقدم يحكم).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const BANK = require("./questions");

const PORT = process.env.PORT || 3000;
const SEEN_MAX = 6000;
const SEC = +process.env.SEC_MS || 1000;   // طول الثانية (للاختبار فقط نقدر نقصّرها)
const STEAL_MS = 20 * SEC;
const rooms = new Map();

// ---------- صفحات ثابتة ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
const PUB = path.join(__dirname, "public");
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/health") { res.writeHead(200); return res.end("ok"); }
  const file = path.normalize(path.join(PUB, url === "/" ? "index.html" : url));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) return fs.readFile(path.join(PUB, "index.html"), (e2, d2) => {
      if (e2) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "Content-Type": TYPES[".html"] }); res.end(d2);
    });
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
});

// ---------- أدوات ----------
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => { let c; do { c = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(""); } while (rooms.has(c)); return c; };
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, n);
const other = t => (t === "a" ? "b" : "a");

// طول اللعبة: عدد أسئلة كل فريق في التصنيف الواحد
// كل لعبة ٦ تصنيفات: ٣ يختارها الفريق الأول و٣ الفريق الثاني
const LENGTHS = {
  normal: { n: "عادية", cats: 6, per: 3 },
  long: { n: "طويلة", cats: 6, per: 6 },
};
// الدرجات لكل فريق في التصنيف: ٣ أسئلة = ٢٠٠/٤٠٠/٦٠٠، و٦ أسئلة = كل درجة مرتين
const POINTS = { 3: [200, 400, 600], 6: [200, 200, 400, 400, 600, 600] };
const LEVEL = { 200: 1, 400: 2, 600: 3 };
const TIMES = [30, 60, 90];

// وسائل كل فريق (كل وحدة مرة باللعبة):
// double: يضاعف درجة السؤال لأي فريق يجاوب صح
// pit (الحفرة): لو صاحب الدور جاوب صح، تنخصم نفس النقاط من الفريق الثاني
// lock (قفل السرقة): لو صاحب الدور غلط، الفريق الثاني ما ياخذ السؤال
// swap: تبديل السؤال بسؤال ثاني من نفس التصنيف والدرجة
const ARMABLE = { double: "الدبل", pit: "الحفرة", lock: "قفل السرقة" };
const freshHelps = () => ({ double: true, pit: true, lock: true, swap: true });

function makeRoom(mode) {
  const code = newCode();
  const room = {
    code, mode: mode === "online" ? "online" : "single", players: new Map(), host: null, phase: "lobby",
    teams: { a: { name: "الفريق الأول", score: 0 }, b: { name: "الفريق الثاني", score: 0 } },
    len: "normal", time: 60, picks: [], pickTurn: "a", cells: [], turn: "a", cur: null,
    helps: { a: freshHelps(), b: freshHelps() }, armed: null,
    used: new Set(), deadline: 0, timer: null, log: [], touched: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

const needPerLevel = len => (LENGTHS[len].per / 3) * 2; // كم سؤال نحتاج من كل مستوى في التصنيف الواحد
const catOk = (id, len) => { const c = BANK.byId[id]; return c && [1, 2, 3].every(l => c.lv[l].length >= needPerLevel(len)); };

function seenBy(room) {
  const s = new Set(room.used);
  for (const p of room.players.values()) for (const id of p.seen || []) s.add(id);
  return s;
}

// نختار سؤال من التصنيف والمستوى: أول شي اللي ما شافه أحد، بعدين اللي ما انسأل في هذي الغرفة، بعدين أي سؤال
function pickQuestion(room, cat, level, taken) {
  const all = BANK.byId[cat].lv[level].filter(q => !taken.has(q.id));
  const seen = seenBy(room);
  let pool = all.filter(q => !seen.has(q.id));
  if (!pool.length) pool = all.filter(q => !room.used.has(q.id));
  if (!pool.length) pool = all;
  return pool.length ? pool[crypto.randomInt(pool.length)] : null;
}

function buildBoard(room) {
  const taken = new Set();
  room.cells = [];
  for (const { cat } of room.picks) {
    for (const team of ["a", "b"]) {
      for (const pts of POINTS[LENGTHS[room.len].per]) {
        const q = pickQuestion(room, cat, LEVEL[pts], taken);
        taken.add(q.id);
        room.cells.push({ cat, team, pts, q: q.id, st: "open" });
      }
    }
  }
}

function setTimer(room, ms, fn) {
  clearTimeout(room.timer);
  if (!ms) { room.deadline = 0; room.timer = null; return; }
  room.deadline = Date.now() + ms;
  room.timer = setTimeout(() => { fn(); broadcast(room); }, ms);
}

// ---------- مراحل السؤال ----------
function openCell(room, i, by) {
  const c = room.cells[i];
  if (!c || c.st !== "open" || c.team !== room.turn) return;
  const a = room.armed && room.armed.team === room.turn ? room.armed : {};
  const dbl = !!a.double;
  room.armed = null;
  room.cur = { i, stage: "answer", dbl, pit: !!a.pit, lock: !!a.lock, shown: false, swapped: false, timeUp: false };
  room.used.add(c.q);
  room.log.push(`${room.teams[room.turn].name} اختار ${BANK.byId[c.cat].n} بـ ${c.pts}${Object.keys(ARMABLE).filter(k => a[k]).map(k => " (" + ARMABLE[k] + ")").join("")}${by ? ` (${by})` : ""}.`);
  startClock(room, room.time * SEC);
}

// خلوص الوقت ما ينقل السؤال تلقائيًا: يطلع «خلص الوقت» والمقدم هو اللي يقرر
function startClock(room, ms) {
  room.cur.timeUp = false;
  setTimer(room, ms, () => { if (room.cur) { room.cur.timeUp = true; room.log.push("خلص الوقت."); } });
}

function toSteal(room, note) {
  if (!room.cur || room.cur.stage !== "answer") return;
  room.cur.stage = "steal";
  room.log.push(`${note} الفرصة لـ ${room.teams[other(room.turn)].name}.`);
  startClock(room, STEAL_MS);
}

function finish(room, winner, note) {
  const cur = room.cur;
  if (!cur || cur.stage === "done") return;
  const c = room.cells[cur.i];
  let pts = 0;
  if (winner) {
    // الدبل يتحسب لأي فريق يجاوب صح: صاحب الدور أو الفريق الثاني لو سرقها
    pts = c.pts * (cur.dbl ? 2 : 1);
    room.teams[winner].score += pts;
    if (cur.pit && winner === room.turn) { room.teams[other(winner)].score -= pts; cur.pitLoss = pts; }
  }
  c.st = winner || "none";
  cur.stage = "done"; cur.shown = true; cur.winner = winner; cur.pts = pts;
  room.log.push(winner ? `${room.teams[winner].name} جاوب صح وأخذ ${pts}.${cur.pitLoss ? ` الحفرة خصمت ${pts} من ${room.teams[other(winner)].name}.` : ""}` : note || "ما أحد أخذ النقاط.");
  setTimer(room, 0);
}

function next(room) {
  if (!room.cur || room.cur.stage !== "done") return;
  room.cur = null;
  room.turn = other(room.turn);
  // لو الفريق اللي عليه الدور خلصت خاناته، الدور يروح للثاني
  if (!room.cells.some(c => c.st === "open" && c.team === room.turn)) room.turn = other(room.turn);
  if (!room.cells.some(c => c.st === "open")) { room.phase = "end"; room.log.push("انتهت اللعبة."); }
}

// ---------- الحالة لكل لاعب ----------
function viewFor(room, me) {
  const host = me.id === room.host;
  const cur = room.cur;
  let q = null;
  if (cur) {
    const c = room.cells[cur.i], full = BANK.byQ[c.q];
    // الجواب يشوفه المقدم في الأونلاين دايم، وفي الشاشة الوحدة بس لما يضغط "اظهر الجواب" أو ينتهي السؤال
    const showA = cur.stage === "done" || cur.shown || (host && room.mode === "online");
    q = { ...cur, id: c.q, cat: c.cat, pts: c.pts, team: c.team, text: full.q, a: showA ? full.a : null };
  }
  return {
    t: "state", code: room.code, mode: room.mode, phase: room.phase, me: me.id, host: room.host, isHost: host,
    myTeam: me.team || null, role: me.role || null,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, role: p.role, online: p.sockets.size > 0 })),
    teams: room.teams, len: room.len, lengths: LENGTHS, time: room.time, times: TIMES,
    cats: BANK.cats.map(c => ({ id: c.id, n: c.n, i: c.i, ok: catOk(c.id, room.len) })),
    picks: room.picks, pickTurn: room.pickTurn, need: LENGTHS[room.len].cats,
    cells: room.cells.map(c => ({ cat: c.cat, team: c.team, pts: c.pts, st: c.st })),
    turn: room.turn, cur: q, helps: room.helps, armed: room.armed,
    deadline: room.deadline, now: Date.now(), log: room.log.slice(-30),
  };
}

function broadcast(room) {
  room.touched = Date.now();
  for (const p of room.players.values()) {
    const msg = JSON.stringify(viewFor(room, p));
    for (const ws of p.sockets) if (ws.readyState === 1) ws.send(msg);
  }
}

// ---------- الرسائل ----------
function handle(ws, msg) {
  const t = msg.t;
  if (t === "create" || t === "join") {
    const name = clean(msg.name, 20) || (t === "create" ? "المقدم" : "");
    if (!name) return err(ws, "اكتب اسمك أولًا.");
    let room;
    if (t === "create") room = makeRoom(msg.mode);
    else {
      room = rooms.get(clean(msg.code, 6).toUpperCase());
      if (!room) return err(ws, "ما لقينا لعبة بهذا الرمز.");
      if (room.mode === "single" && !room.players.has(clean(msg.pid, 40))) return err(ws, "هذي اللعبة على شاشة وحدة، ما تقبل لاعبين من جوالاتهم.");
    }
    const pid = clean(msg.pid, 40) || crypto.randomUUID();
    let p = room.players.get(pid);
    if (!p) {
      if (room.players.size >= 30) return err(ws, "اللعبة ممتلئة.");
      p = { id: pid, name, team: null, role: null, sockets: new Set() };
      room.players.set(pid, p);
    } else p.name = name;
    if (Array.isArray(msg.seen)) p.seen = msg.seen.slice(-SEEN_MAX).filter(x => typeof x === "string" && x.length <= 24);
    if (!room.host || !room.players.has(room.host)) room.host = pid;
    leave(ws);
    ws.room = room; ws.player = p; p.sockets.add(ws);
    ws.send(JSON.stringify({ t: "joined", code: room.code, pid }));
    return broadcast(room);
  }

  const room = ws.room, p = ws.player;
  if (!room || !p) return err(ws, "لست داخل لعبة.");
  const host = p.id === room.host;
  // في الأونلاين: لاعب الفريق اللي عليه الدور يقدر يختار، والمقدم يقدر يسوي كل شي
  const actsFor = team => host || (room.mode === "online" && p.team === team && p.role === "player");

  if (t === "seat") { // الأونلاين: اختيار الفريق أو شاشة العرض
    if (host) return;
    if (msg.team === "a" || msg.team === "b") { p.team = msg.team; p.role = "player"; }
    else if (msg.role === "screen") { p.team = null; p.role = "screen"; }
    return broadcast(room);
  }

  if (t === "setup") { // اسم الفريقين والإعدادات: المقدم بس وقبل البداية
    if (!host || room.phase !== "lobby") return;
    for (const k of ["a", "b"]) { const n = clean(msg[k], 24); if (n) room.teams[k].name = n; }
    if (LENGTHS[msg.len]) room.len = msg.len;
    if (TIMES.includes(+msg.time)) room.time = +msg.time;
    return broadcast(room);
  }

  if (t === "start") { // نروح لاختيار التصنيفات
    if (!host || room.phase !== "lobby") return;
    room.phase = "pick"; room.picks = []; room.pickTurn = crypto.randomInt(2) ? "a" : "b";
    room.log = [`بدأت اللعبة. يبدأ الاختيار ${room.teams[room.pickTurn].name}.`];
    return broadcast(room);
  }

  if (t === "pick") {
    if (room.phase !== "pick" || !actsFor(room.pickTurn)) return;
    const id = clean(msg.cat, 30);
    if (!catOk(id, room.len) || room.picks.some(x => x.cat === id)) return;
    room.picks.push({ cat: id, team: room.pickTurn });
    room.log.push(`${room.teams[room.pickTurn].name} اختار ${BANK.byId[id].n}.`);
    room.pickTurn = other(room.pickTurn);
    if (room.picks.length >= LENGTHS[room.len].cats) {
      buildBoard(room);
      room.phase = "board"; room.turn = room.picks[0].team; room.cur = null;
      room.teams.a.score = 0; room.teams.b.score = 0;
      room.helps = { a: freshHelps(), b: freshHelps() }; room.armed = null;
      room.log.push(`اكتملت التصنيفات. يبدأ ${room.teams[room.turn].name}.`);
    }
    return broadcast(room);
  }

  if (t === "unpick") { // المقدم يرجّع آخر اختيار لو انضغط بالغلط
    if (!host || room.phase !== "pick" || !room.picks.length) return;
    const last = room.picks.pop(); room.pickTurn = last.team;
    return broadcast(room);
  }

  if (t === "arm" || t === "double") { // الدبل والحفرة وقفل السرقة: تتفعل قبل اختيار السؤال، وتقدر تجمعها
    const h = t === "double" ? "double" : msg.h;
    if (!ARMABLE[h] || room.phase !== "board" || room.cur || !actsFor(room.turn) || !room.helps[room.turn][h]) return;
    if (!room.armed || room.armed.team !== room.turn) room.armed = { team: room.turn };
    room.helps[room.turn][h] = false; room.armed[h] = true;
    room.log.push(`${room.teams[room.turn].name} فعّل ${ARMABLE[h]} على السؤال الجاي.`);
    return broadcast(room);
  }

  if (t === "open") {
    if (room.phase !== "board" || room.cur || !actsFor(room.turn)) return;
    openCell(room, parseInt(msg.i, 10), host ? null : p.name);
    return broadcast(room);
  }

  if (t === "swap") { // وسيلة تبديل السؤال: سؤال ثاني من نفس التصنيف والدرجة
    const cur = room.cur;
    if (!cur || cur.stage !== "answer" || !actsFor(room.turn) || !room.helps[room.turn].swap) return;
    const c = room.cells[cur.i];
    const taken = new Set(room.cells.map(x => x.q));
    const q = pickQuestion(room, c.cat, LEVEL[c.pts], taken);
    if (!q) return err(ws, "ما فيه سؤال ثاني بهذا التصنيف.");
    room.helps[room.turn].swap = false; c.q = q.id; room.used.add(q.id); cur.swapped = true; cur.shown = false;
    room.log.push(`${room.teams[room.turn].name} بدّل السؤال.`);
    startClock(room, room.time * SEC);
    return broadcast(room);
  }

  // باقي التحكم للمقدم بس
  if (!host) return;

  if (t === "show") { if (room.cur) room.cur.shown = true; return broadcast(room); }

  // المقدم يحدد بنفسه مين ياخذ النقاط بعد ما يظهر الجواب: team = "a" أو "b" أو null (ولا أحد)
  if (t === "award") {
    const cur = room.cur; if (!cur || cur.stage === "done" || !cur.shown) return;
    const team = msg.team === "a" || msg.team === "b" ? msg.team : null;
    if (team && cur.lock && team !== room.turn) return; // قفل السرقة: الفريق الثاني ما ياخذ السؤال
    finish(room, team, "ما أحد أخذ النقاط.");
    return broadcast(room);
  }

  if (t === "right") { // جواب صح: في مرحلة الجواب للفريق صاحب الدور، وفي السرقة للفريق الثاني
    const cur = room.cur; if (!cur) return;
    if (cur.stage === "answer") finish(room, room.turn);
    else if (cur.stage === "steal") finish(room, other(room.turn));
    return broadcast(room);
  }

  if (t === "wrong") {
    const cur = room.cur; if (!cur) return;
    if (cur.stage === "answer" && cur.lock) finish(room, null, `${room.teams[room.turn].name} جاوب غلط، وقفل السرقة منع الفريق الثاني.`);
    else if (cur.stage === "answer") toSteal(room, `${room.teams[room.turn].name} جاوب غلط.`);
    else if (cur.stage === "steal") finish(room, null, "ولا فريق جاوب صح.");
    return broadcast(room);
  }

  if (t === "next") { next(room); return broadcast(room); }

  if (t === "adjust") { // تعديل يدوي للنقاط لو صار خطأ
    const k = msg.team, d = parseInt(msg.d, 10);
    if ((k === "a" || k === "b") && [-100, 100].includes(d) && room.phase !== "lobby") room.teams[k].score += d;
    return broadcast(room);
  }

  if (t === "end") { setTimer(room, 0); room.cur = null; room.phase = "end"; return broadcast(room); }

  if (t === "lobby") { // لعبة جديدة بنفس الغرفة والفرق
    setTimer(room, 0);
    Object.assign(room, { phase: "lobby", picks: [], cells: [], cur: null, armed: null, log: [] });
    room.teams.a.score = 0; room.teams.b.score = 0;
    return broadcast(room);
  }
}

function err(ws, text) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: "error", text })); }

function leave(ws) {
  const room = ws.room, p = ws.player;
  if (!room || !p) return;
  p.sockets.delete(ws);
  ws.room = null; ws.player = null;
  broadcast(room);
}

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 256 * 1024 });
wss.on("connection", ws => {
  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
  ws.on("message", data => {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg && typeof msg === "object") { try { handle(ws, msg); } catch (e) { console.error(e); err(ws, "صار خطأ في السيرفر."); } }
  });
  ws.on("close", () => leave(ws));
});

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  const now = Date.now();
  for (const [code, room] of rooms) {
    const online = [...room.players.values()].some(p => p.sockets.size);
    if (!online && now - room.touched > 2 * 60 * 60 * 1000) { clearTimeout(room.timer); rooms.delete(code); }
  }
}, 30000);

server.listen(PORT, () => console.log(`خانات شغّال على http://localhost:${PORT}  (${BANK.total} سؤال في ${BANK.cats.length} تصنيف)`));
