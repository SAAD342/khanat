// يقرأ كل ملفات التصنيفات في هذا المجلد.
// كل ملف: { id, n: اسم التصنيف, i: أيقونة, q: نص فيه سطر لكل سؤال }
// صيغة السطر:  المستوى | السؤال | الجواب     (المستوى ١ = ٢٠٠، ٢ = ٤٠٠، ٣ = ٦٠٠)
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const cats = [], byId = {}, byQ = {};
let total = 0;
for (const f of fs.readdirSync(__dirname).sort()) {
  if (f === "index.js" || !f.endsWith(".js")) continue;
  const m = require(path.join(__dirname, f));
  const cat = { id: m.id, n: m.n, i: m.i, lv: { 1: [], 2: [], 3: [] } };
  const dup = new Set();
  for (const line of m.q.split("\n")) {
    const parts = line.split("|").map(s => s.trim());
    if (parts.length < 3 || !parts[1]) continue;
    const lv = parseInt(parts[0], 10);
    if (!cat.lv[lv] || dup.has(parts[1])) continue;
    dup.add(parts[1]);
    // رقم السؤال ثابت حسب نصه، عشان "الأسئلة اللي شفتها" تبقى صحيحة لو انضاف أو انشال سؤال
    const id = m.id + "-" + crypto.createHash("md5").update(parts[1]).digest("hex").slice(0, 8);
    const q = { id, q: parts[1], a: parts.slice(2).join(" | ") };
    cat.lv[lv].push(q); byQ[id] = q; total++;
  }
  cats.push(cat); byId[cat.id] = cat;
}
module.exports = { cats, byId, byQ, total };
