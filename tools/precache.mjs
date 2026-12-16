// Создаёт precache.js — список файлов, которые сервис-воркер скачивает при установке.
// Запуск: node tools/precache.mjs (после изменения файлов) и поменять VERSION в sw.js.
import fs from 'node:fs';
import path from 'node:path';
const roots = ['index.html', 'manifest.webmanifest', 'css', 'js', 'icons', 'vendor'];
const out = ['./'];
const walk = (p) => {
  const st = fs.statSync(p);
  if (st.isDirectory()) fs.readdirSync(p).sort().forEach((f) => walk(path.join(p, f)));
  else if (!/LICENSE|\.md$|\.map$/.test(p)) out.push('./' + p.split(path.sep).join('/'));
};
roots.forEach(walk);
fs.writeFileSync('precache.js', `self.PRECACHE = ${JSON.stringify(out, null, 1)};\n`);
console.log(out.length, 'files');
