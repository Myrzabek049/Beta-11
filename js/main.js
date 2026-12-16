import * as THREE from 'three';
import { Viewer, computeStats } from './viewer.js';
import { loadModel, ext, pickPrimary, IMAGE_EXT, VIDEO_EXT } from './loaders.js';
import { MeasureTool, formatNum } from './measure.js';
import { MATERIALS, estimatePrint, fitPrinters, formatDuration } from './print.js';
import { PanoViewer, demoPanorama } from './pano.js';
import { createHologram, createCard, HOLOGRAM_SAMPLES, sampleCanvas } from './hologram.js';
import { ARSession, arCopyOfModel } from './ar.js';
import * as lib from './library.js';
import { SAMPLES, buildSample } from './samples.js';
import { screenshot, recordTurntable, recordGif, exportModel, shareOrDownload, blobToBase64, ASPECTS } from './export.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const viewer = new Viewer($('#canvas'));
const pano = new PanoViewer(viewer);
window.orbita = { viewer, THREE }; // для отладки в консоли

const android = window.OrbitaAndroid || null;

const state = {
  name: '',
  kind: null,         // model | points | pano | hologram
  files: null,
  stats: null,
  unit: 'mm',
  tab: null,
  libraryId: null,
  note: '',
  arItems: [],        // голограммы и карточки, добавленные для AR
  print: { material: 'PLA', infill: 15, layer: 0.2, walls: 2, nozzle: 0.4, diameter: 1.75, pricePerKg: MATERIALS.PLA.price, speed: 120, scalePct: 100 },
};

const UNITS = {
  mm: { name: 'мм', factor: 1, toMm: 1 },
  cm: { name: 'см', factor: 10, toMm: 10 },
  m: { name: 'м', factor: 1000, toMm: 1000 },
  in: { name: 'дюйм', factor: 25.4, toMm: 25.4 },
};

viewer.onLightChange = (l) => {
  if (state.tab !== 'view') return;
  const set = (k, v) => { const e = document.querySelector(`[data-out="${k}"]`); if (e) e.textContent = v; };
  set('az', `${Math.round(l.azimuth)}°`); set('el', `${Math.round(l.elevation)}°`); set('pw', `${Math.round(l.power * 100)}%`);
  const az = document.querySelector('[data-input="laz"]'); if (az && document.activeElement !== az) az.value = l.azimuth;
  const el = document.querySelector('[data-input="lel"]'); if (el && document.activeElement !== el) el.value = l.elevation;
};

const measure = new MeasureTool(viewer, $('#labels'), (res, need) => {
  state.measureResult = res;
  state.measureNeed = need;
  if (state.tab === 'measure') renderTab();
});

// ---------- Общие элементы интерфейса ----------
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function busy(on, text = 'Загрузка…') { $('#busy').hidden = !on; $('#busy-text').textContent = text; }
function hint(msg, ms = 2500) {
  const h = $('#hint'); h.textContent = msg; h.classList.add('show');
  clearTimeout(hint.t); hint.t = setTimeout(() => h.classList.remove('show'), ms);
}
function modal(html, onMount) {
  const m = $('#modal');
  $('#modal-card').innerHTML = html;
  m.hidden = false;
  const close = () => { m.hidden = true; $('#modal-card').innerHTML = ''; };
  m.onclick = (e) => { if (e.target === m || e.target.closest('[data-close]')) close(); };
  onMount?.($('#modal-card'), close);
  return close;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function setScreen(s) { app.dataset.screen = s; requestAnimationFrame(() => viewer.resize()); }
function setTitle(t) { $('#doc-title').textContent = t || 'Орбита 3D'; document.title = t ? `${t} — Орбита 3D` : 'Орбита 3D'; }

// ---------- Открытие файлов ----------
const fileInput = $('#file-input');
fileInput.addEventListener('change', () => { if (fileInput.files.length) openFiles([...fileInput.files]); fileInput.value = ''; });
$('#btn-open-top').onclick = () => fileInput.click();
const dz = $('#dropzone');
['dragenter', 'dragover'].forEach((e) => document.addEventListener(e, (ev) => { ev.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((e) => document.addEventListener(e, (ev) => { ev.preventDefault(); if (e === 'drop' || ev.target === dz) dz.classList.remove('over'); }));
document.addEventListener('drop', (e) => { const f = [...(e.dataTransfer?.files || [])]; if (f.length) openFiles(f); });

async function openFiles(files, { save = true, libraryId = null } = {}) {
  const primary = pickPrimary(files);
  if (!primary) {
    const media = files.find((f) => IMAGE_EXT.includes(ext(f.name)) || VIDEO_EXT.includes(ext(f.name)));
    if (media) return openMedia(media, files);
    toast('Не узнал формат файла. Откройте «О форматах», чтобы увидеть список.');
    return;
  }
  busy(true, `Открываю ${primary.name}…`);
  try {
    const res = await loadModel(files, viewer.renderer);
    showModel(res, primary.name.replace(/\.[^.]+$/, ''));
    state.files = files;
    state.libraryId = libraryId;
    if (save && !libraryId) saveToLibrary(files, primary.name, res.kind);
    if (libraryId) lib.updateEntry(libraryId, { opened: Date.now() });
  } catch (e) {
    console.error(e);
    toast(`Не удалось открыть: ${e.message || e}`, 5000);
  } finally { busy(false); }
}

async function openMedia(file, files) {
  const isVideo = VIDEO_EXT.includes(ext(file.name));
  const isImg = IMAGE_EXT.includes(ext(file.name));
  // Картинка 2:1 — скорее всего панорама; иначе спросим.
  if (isImg) {
    const bmp = await createImageBitmap(file).catch(() => null);
    const ratio = bmp ? bmp.width / bmp.height : 2;
    if (Math.abs(ratio - 2) < 0.05) return openPano(file, file.name, false, files);
  }
  modal(`
    <div class="modal-head"><h2>${esc(file.name)}</h2><button class="icon-btn" data-close>✕</button></div>
    <p class="note">Как открыть этот файл?</p>
    <div class="list">
      <button class="btn wide" data-a="pano">${isVideo ? 'Видео 360°' : 'Фото 360°'}</button>
      ${isVideo ? '<button class="btn wide" data-a="holo">Голограмма (вырезать зелёный фон)</button>' : ''}
      <button class="btn wide" data-a="card">AR-карточка</button>
    </div>`, (el, close) => {
    el.querySelectorAll('[data-a]').forEach((b) => b.onclick = async () => {
      close();
      if (b.dataset.a === 'pano') openPano(file, file.name, isVideo, files);
      else if (b.dataset.a === 'holo') showHologram(file, file.name);
      else { const card = await createCard(isVideo ? { video: file } : { image: file }); showCard(card); }
    });
  });
}

async function openPano(source, name, video = false, files = null) {
  busy(true, 'Открываю панораму…');
  try {
    viewer.clear();
    measure.reset();
    await pano.open(source, { video });
    state.kind = 'pano'; state.name = name;
    setTitle(name);
    setScreen('pano');
    $('#hud').innerHTML = '';
    state.tab = 'pano';
    openSheet(true);
    renderTab();
    if (files && !(source instanceof HTMLCanvasElement)) saveToLibrary(files.slice(0, 1), name, video ? 'video360' : 'pano');
    hint('Тяните, чтобы осмотреться');
  } catch (e) { toast(`Не удалось открыть: ${e.message}`); }
  finally { busy(false); }
}

function showModel(res, name) {
  pano.close();
  measure.setEnabled(false);
  viewer.setObject(res.object, { animations: res.animations, upAxis: res.upAxis });
  viewer.modelScale = 1;
  state.kind = res.kind;
  state.name = name;
  state.note = res.note || '';
  state.splat = !!res.splat;
  state.stats = computeStats(viewer.root, viewer.stand);
  setTitle(name);
  setScreen('viewer');
  updateHud();
  selectTab(state.tab && state.tab !== 'pano' ? state.tab : null);
  if (res.note) toast(res.note, 4500);
}

function updateHud() {
  const s = state.stats;
  if (!s) return;
  const chips = [];
  if (s.tris) chips.push(`${s.tris.toLocaleString('ru')} треуг.`);
  if (s.points) chips.push(`${s.points.toLocaleString('ru')} точек`);
  if (viewer.actions.length) chips.push(`анимаций: ${viewer.actions.length}`);
  $('#hud').innerHTML = chips.map((c) => `<span class="chip">${c}</span>`).join('');
}

async function saveToLibrary(files, name, kind) {
  try {
    const thumb = await thumbnail();
    state.libraryId = await lib.saveEntry({ name, kind, files, thumb });
    lib.requestPersist();
  } catch (e) { console.warn('library', e); }
}

async function thumbnail() {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const blob = await viewer.snapshot({ width: 160, height: 160, type: 'image/jpeg' });
  return blob;
}

// ---------- Нажатия по сцене: измерение и двойное касание ----------
let downAt = null;
let lastTap = 0;
const canvas = $('#canvas');
canvas.addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', (e) => {
  if (!downAt || state.kind === 'pano') return;
  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  downAt = null;
  if (moved > 8) return;
  const now = performance.now();
  if (measure.enabled) {
    const p = measure.pick(e.clientX, e.clientY);
    if (p) measure.add(p);
    return;
  }
  if (now - lastTap < 320) {
    const p = measure.pick(e.clientX, e.clientY);
    if (p) viewer.focusOn(p);
  }
  lastTap = now;
});

// ---------- Вкладки и нижняя панель ----------
const sheet = $('#sheet');
$('#sheet-grip').onclick = () => openSheet(!sheet.classList.contains('open'));
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => selectTab(state.tab === b.dataset.tab && sheet.classList.contains('open') ? null : b.dataset.tab));

function openSheet(on) {
  sheet.classList.toggle('open', on);
  // На узком экране панель закрывает низ сцены — сдвигаем модель вверх.
  requestAnimationFrame(() => {
    const narrow = window.innerWidth < 900;
    viewer.setInset(on && narrow ? Math.round(sheet.getBoundingClientRect().height * 0.9) : 0);
  });
}
function selectTab(tab) {
  if (state.tab === 'measure' && tab !== 'measure') measure.setEnabled(false);
  state.tab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  openSheet(!!tab);
  if (tab) renderTab();
}

function renderTab() {
  const body = $('#sheet-body');
  const fn = { view: tabView, measure: tabMeasure, print: tabPrint, ar: tabAR, export: tabExport, pano: tabPano }[state.tab];
  if (!fn) { body.innerHTML = ''; return; }
  body.innerHTML = fn();
  bindTab(body);
}

const seg = (key, options, current) => `<div class="seg" data-seg="${key}">${options.map(([v, l]) => `<button data-v="${v}" class="${String(v) === String(current) ? 'on' : ''}">${l}</button>`).join('')}</div>`;

function tabView() {
  const v = viewer;
  const isPts = state.kind === 'points';
  const anim = v.actions.length ? `
    <h3>Анимация</h3>
    <div class="row">
      <select class="field" data-input="anim">${v.actions.map((a, i) => `<option value="${i}">${esc(a.getClip().name || `Клип ${i + 1}`)}</option>`).join('')}</select>
      <button class="btn" data-act="anim-toggle">${v.mixer?.timeScale === 0 ? '▶ Играть' : '❚❚ Пауза'}</button>
    </div>
    <label class="field">Скорость: <span data-out="speed">${v.animSpeed}×</span><input type="range" min="0.1" max="3" step="0.1" value="${v.animSpeed}" data-input="speed"></label>` : '';
  return `
    ${state.note ? `<p class="warn">${esc(state.note)}</p>` : ''}
    ${isPts ? '' : `<h3>Режим</h3>${seg('mode', [['standard', 'Обычный'], ['clay', 'Глина'], ['xray', 'Рентген'], ['wireframe', 'Сетка'], ['points', 'Вершины'], ['normals', 'Нормали'], ['textureless', 'Без текстур']], v.mode)}`}
    ${isPts ? `
      <h3>Облако точек</h3>
      <label class="field">Размер точек<input type="range" min="0.2" max="6" step="0.1" value="${v.pointScale}" data-input="psize"></label>
      <label class="switch">Раскрасить по высоте <input type="checkbox" data-check="height" ${v.heightColors ? 'checked' : ''}></label>` : ''}
    <h3>Освещение</h3>
    ${seg('light', [['gridstudio', 'Студия с сеткой'], ['studio', 'Студия'], ['daylight', 'День'], ['dramatic', 'Драма'], ['night', 'Ночь'], ['flat', 'Ровный']], v.lighting)}
    ${isPts ? '' : `<label class="switch">Сетка на полу <input type="checkbox" data-check="grid" ${v.grid.visible ? 'checked' : ''}></label>`}
    ${v.lighting === 'flat' ? '' : `
    <h3>Источник света</h3>
    <label class="switch">Двигать свет пальцем <input type="checkbox" data-check="lightdrag" ${v.lightDrag ? 'checked' : ''}></label>
    <label class="field">Направление: <span data-out="az">${Math.round(v.light.azimuth)}°</span><input type="range" min="0" max="360" step="1" value="${v.light.azimuth}" data-input="laz"></label>
    <label class="field">Высота: <span data-out="el">${Math.round(v.light.elevation)}°</span><input type="range" min="3" max="89" step="1" value="${v.light.elevation}" data-input="lel"></label>
    <label class="field">Яркость: <span data-out="pw">${Math.round(v.light.power * 100)}%</span><input type="range" min="0" max="3" step="0.05" value="${v.light.power}" data-input="lpw"></label>
    <button class="btn" data-act="light-reset">Свет по умолчанию</button>`}
    <h3>Фон</h3>
    ${seg('bg', [['dark', 'Тёмный'], ['gradient', 'Градиент'], ['light', 'Светлый'], ['grey', 'Серый'], ['black', 'Чёрный'], ['env', 'Студия'], ['transparent', 'Прозрачный']], v.background)}
    <h3>Просмотр</h3>
    ${seg('display', [['normal', 'Обычный'], ['anaglyph', '3D-очки'], ['stereo', 'Cardboard']], v.display)}
    <label class="switch">Автоповорот <input type="checkbox" data-check="autorotate" ${v.autoRotate ? 'checked' : ''}></label>
    <div class="row"><span class="note">Ось «вверх»</span>${seg('up', [['y', 'Y'], ['z', 'Z']], v.upAxis)}</div>
    ${anim}
    ${isPts ? '' : `
    <h3>Сечение</h3>
    <label class="switch">Разрезать модель <input type="checkbox" data-check="clip" ${v.clip.enabled ? 'checked' : ''}></label>
    ${v.clip.enabled ? `
      ${seg('clipaxis', [['x', 'X'], ['y', 'Y'], ['z', 'Z']], v.clip.axis)}
      <label class="field">Положение<input type="range" min="0" max="1" step="0.002" value="${v.clip.value}" data-input="clip"></label>
      <label class="switch">Обратная сторона <input type="checkbox" data-check="clipflip" ${v.clip.flip ? 'checked' : ''}></label>` : ''}`}
    <div class="row" style="margin-top:12px"><button class="btn" data-act="reframe">Сбросить вид</button><button class="btn" data-act="library">Мои файлы</button></div>`;
}

function dims() {
  const u = UNITS[state.unit];
  const s = viewer.size;
  return { u, x: s.x, y: s.y, z: s.z };
}

function tabMeasure() {
  const st = state.stats || {};
  const { u, x, y, z } = dims();
  const f = (mm) => `${formatNum(mm * u.toMm / u.factor)}`;
  const area = st.area * u.toMm * u.toMm;
  const vol = st.volume * u.toMm ** 3;
  const isPts = state.kind === 'points';
  const r = state.measureResult;
  return `
    <h3>Единицы файла</h3>
    ${seg('unit', Object.entries(UNITS).map(([k, v]) => [k, v.name]), state.unit)}
    <p class="note">В файлах 3D нет единиц измерения. Обычно STL и 3MF в миллиметрах, glTF — в метрах.</p>
    <h3>Габариты</h3>
    <dl class="stats">
      <dt>Ширина (X)</dt><dd>${f(x)} ${u.name}</dd>
      <dt>Высота (Y)</dt><dd>${f(y)} ${u.name}</dd>
      <dt>Глубина (Z)</dt><dd>${f(z)} ${u.name}</dd>
      ${isPts ? `<dt>Точек</dt><dd>${(st.points || 0).toLocaleString('ru')}</dd>` : `
      <dt>Площадь поверхности</dt><dd>${formatNum(area / 100)} см²</dd>
      <dt>Объём</dt><dd>${formatNum(vol / 1000)} см³</dd>
      <dt>Треугольников</dt><dd>${(st.tris || 0).toLocaleString('ru')}</dd>
      <dt>Вершин</dt><dd>${(st.verts || 0).toLocaleString('ru')}</dd>`}
    </dl>
    ${!isPts ? '<p class="note">Объём точен для замкнутых (водонепроницаемых) моделей.</p>' : ''}
    <h3>Линейка</h3>
    <label class="switch">Ставить точки касанием <input type="checkbox" data-check="measure" ${measure.enabled ? 'checked' : ''}></label>
    ${measure.enabled ? `
      ${seg('mmode', [['distance', 'Расстояние'], ['angle', 'Угол']], measure.mode)}
      <p>${r ? `<strong>${esc(r.text)}</strong>${r.sub ? `<br><span class="note">${esc(r.sub)}</span>` : ''}` : `<span class="note">Коснитесь модели: нужно ещё ${state.measureNeed ?? (measure.mode === 'angle' ? 3 : 2)} т.</span>`}</p>
      <button class="btn" data-act="mreset">Сбросить точки</button>` : ''}`;
}

function tabPrint() {
  if (state.kind === 'points') return '<p class="note">Для облака точек расчёт печати недоступен: нужна сетка из треугольников.</p>';
  const p = state.print;
  const u = UNITS[state.unit];
  const k = p.scalePct / 100;
  const st = state.stats;
  const mm = u.toMm * k;
  const dimsMm = [viewer.size.x * mm, viewer.size.z * mm, viewer.size.y * mm];
  const est = estimatePrint({ volume: st.volume * mm ** 3, area: st.area * mm * mm, height: dimsMm[2] }, p);
  const fits = fitPrinters(dimsMm);
  return `
    <p class="note">Единицы файла: <strong>${u.name}</strong> (меняются во вкладке «Размеры»). Размер печати: ${dimsMm.map((d) => formatNum(d)).join(' × ')} мм.</p>
    <div class="row">
      <label class="field">Материал<select data-input="pmat">${Object.keys(MATERIALS).map((m) => `<option ${m === p.material ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
      <label class="field">Масштаб, %<input type="number" min="1" max="10000" value="${p.scalePct}" data-input="pscale"></label>
    </div>
    <label class="field">Заполнение: <span>${p.infill}%</span><input type="range" min="0" max="100" step="5" value="${p.infill}" data-input="pinfill"></label>
    <div class="row">
      <label class="field">Слой, мм<select data-input="player">${[0.08, 0.12, 0.16, 0.2, 0.24, 0.28, 0.32].map((l) => `<option ${l === p.layer ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Стенок<input type="number" min="1" max="10" value="${p.walls}" data-input="pwalls"></label>
    </div>
    <div class="row">
      <label class="field">Сопло, мм<select data-input="pnozzle">${[0.2, 0.4, 0.6, 0.8].map((l) => `<option ${l === p.nozzle ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Скорость, мм/с<input type="number" min="10" max="600" value="${p.speed}" data-input="pspeed"></label>
    </div>
    <div class="row">
      <label class="field">Пруток, мм<select data-input="pdiam">${[1.75, 2.85].map((l) => `<option ${l === p.diameter ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Цена за кг<input type="number" min="0" value="${p.pricePerKg}" data-input="pprice"></label>
    </div>
    <h3>Оценка</h3>
    <dl class="stats">
      <dt>Вес</dt><dd>${formatNum(est.grams)} г</dd>
      <dt>Длина прутка</dt><dd>${formatNum(est.lengthM)} м</dd>
      <dt>Время печати</dt><dd>≈ ${formatDuration(est.seconds)}</dd>
      <dt>Стоимость пластика</dt><dd>${formatNum(est.cost)}</dd>
    </dl>
    <p class="note">Приблизительно, без поддержек и юбки. Точное время покажет слайсер.</p>
    <h3>Влезет ли в принтер</h3>
    <table class="fit">${fits.map((f) => `<tr><td>${esc(f.name)}<br><span class="note">${f.size} мм</span></td><td class="${f.fits ? 'fit-ok' : 'fit-no'}">${f.fits ? '✓ влезает' : '✕ не влезает'}<br><span class="note">макс. ${formatNum(f.maxScale * p.scalePct)}%</span></td></tr>`).join('')}</table>`;
}

function tabAR() {
  const items = state.arItems;
  return `
    <p class="note">Поставьте модель в комнате через камеру. Объектов — сколько угодно.</p>
    <h3>Размер модели в AR</h3>
    ${seg('arsize', [['fit', 'Вписать в 40 см'], ['real', 'Реальный размер']], state.arSizing || 'fit')}
    ${state.arSizing === 'real' ? `<p class="note">Реальный размер считается по единицам файла: сейчас <strong>${UNITS[state.unit].name}</strong> (вкладка «Размеры»).</p>` : ''}
    <h3>Ещё в AR</h3>
    <div class="list">
      ${items.map((it, i) => `<div class="item"><div class="thumb">${it.icon}</div><div class="grow"><div class="name">${esc(it.name)}</div></div><button class="btn" data-del-ar="${i}">✕</button></div>`).join('')}
      <div class="row"><button class="btn" data-act="hologram">+ Голограмма</button><button class="btn" data-act="cards">+ Карточка</button></div>
    </div>
    <button class="btn primary wide" style="margin-top:14px" data-act="ar-start">Открыть в AR</button>
    <p class="note" id="ar-support"></p>`;
}

function tabExport() {
  const hasMesh = state.kind === 'model' || state.kind === 'hologram' || state.kind === 'card';
  return `
    <h3>Снимок</h3>
    ${seg('shotsize', [['1', 'Экран'], ['2', '2×'], ['3840', '4K']], state.shotSize || '2')}
    <label class="switch">Прозрачный фон <input type="checkbox" data-check="shotalpha" ${state.shotAlpha ? 'checked' : ''}></label>
    <button class="btn primary wide" data-act="shot">Сохранить PNG</button>
    <h3>Видео с вращением</h3>
    ${seg('aspect', Object.keys(ASPECTS).map((a) => [a, a]), state.aspect || '1:1')}
    <div class="row" style="margin-top:8px">
      <button class="btn" data-act="video">Видео</button>
      <button class="btn" data-act="gif">GIF</button>
    </div>
    <p class="note" data-out="rec"></p>
    ${hasMesh || state.kind === 'points' ? `
    <h3>Модель</h3>
    <div class="row">
      <button class="btn" data-act="exp-glb">GLB</button>
      ${state.kind === 'model' ? '<button class="btn" data-act="exp-stl">STL</button><button class="btn" data-act="exp-obj">OBJ</button>' : ''}
    </div>
    <p class="note">GLB сохраняет материалы и анимации. STL — для печати (ось Z вверх).</p>` : ''}`;
}

function tabPano() {
  return `
    <h3>Панорама 360°</h3>
    <label class="switch">Осматриваться поворотом телефона <input type="checkbox" data-check="gyro" ${pano.gyro ? 'checked' : ''}></label>
    ${seg('display', [['normal', 'Обычный'], ['stereo', 'VR (Cardboard)']], viewer.display)}
    <p class="note">Масштаб — щипком или колесом мыши. Для VR вставьте телефон в Cardboard горизонтально.</p>
    <div class="row"><button class="btn" data-act="shot-pano">Снимок вида</button><button class="btn" data-act="home">Закрыть</button></div>`;
}

function bindTab(el) {
  el.querySelectorAll('[data-seg]').forEach((s) => s.querySelectorAll('button').forEach((b) => b.onclick = () => onSeg(s.dataset.seg, b.dataset.v)));
  el.querySelectorAll('[data-check]').forEach((c) => c.onchange = () => onCheck(c.dataset.check, c.checked));
  el.querySelectorAll('[data-input]').forEach((i) => i.oninput = () => onInput(i.dataset.input, i.value, i));
  el.querySelectorAll('[data-act]').forEach((b) => b.onclick = () => onAct(b.dataset.act, b));
  el.querySelectorAll('[data-del-ar]').forEach((b) => b.onclick = () => { state.arItems.splice(+b.dataset.delAr, 1); renderTab(); });
  if (state.tab === 'ar' && state.kind === 'hologram' && viewer.object?.material?.uniforms) holoControls(viewer.object);
  if (state.tab === 'ar') ARSession.supported().then((ok) => { const n = $('#ar-support'); if (n) n.textContent = ok ? 'AR доступен на этом устройстве.' : 'AR недоступен здесь. Нужен Chrome на Android с ARCore и открытие по HTTPS.'; });
}

function onSeg(key, v) {
  switch (key) {
    case 'mode': viewer.setMode(v); break;
    case 'light': viewer.setLighting(v); break;
    case 'bg': viewer.setBackground(v); break;
    case 'display': viewer.display = v; viewer.camera.clearViewOffset(); if (v !== 'normal') toast(v === 'anaglyph' ? 'Нужны красно-голубые очки' : 'Поверните телефон горизонтально'); viewer.resize(); break;
    case 'up': viewer.setUpAxis(v); state.stats = computeStats(viewer.root, viewer.stand); break;
    case 'clipaxis': viewer.setClip({ axis: v }); break;
    case 'unit': state.unit = v; measure.setUnit(UNITS[v]); break;
    case 'mmode': measure.setMode(v); break;
    case 'arsize': state.arSizing = v; break;
    case 'shotsize': state.shotSize = v; break;
    case 'aspect': state.aspect = v; break;
  }
  renderTab();
}

function onCheck(key, on) {
  switch (key) {
    case 'autorotate': viewer.autoRotate = on; break;
    case 'grid': viewer.gridForced = on; viewer.setGrid(on); break;
    case 'lightdrag': viewer.setLightDrag(on); if (on) hint('Ведите пальцем по экрану — свет двигается за ним'); break;
    case 'clip': viewer.setClip({ enabled: on }); renderTab(); break;
    case 'clipflip': viewer.setClip({ flip: on }); break;
    case 'height': viewer.setHeightColors(on); break;
    case 'measure': measure.setEnabled(on); if (on) hint('Касайтесь модели, чтобы ставить точки'); renderTab(); break;
    case 'shotalpha': state.shotAlpha = on; break;
    case 'gyro': pano.setGyro(on).then((ok) => { if (!ok) toast('Нет доступа к датчикам движения'); renderTab(); }); break;
  }
}

function onInput(key, value, el) {
  const p = state.print;
  const num = parseFloat(value);
  switch (key) {
    case 'psize': viewer.setPointScale(num); return;
    case 'laz': viewer.setLight({ azimuth: num }); return;
    case 'lel': viewer.setLight({ elevation: num }); return;
    case 'lpw': viewer.setLight({ power: num }); return;
    case 'clip': viewer.setClip({ value: num }); return;
    case 'anim': viewer.playAnimation(+value); return;
    case 'speed': viewer.animSpeed = num; el.parentElement.querySelector('[data-out=speed]').textContent = `${num}×`; return;
    case 'pmat': p.material = value; p.pricePerKg = MATERIALS[value].price; break;
    case 'pinfill': p.infill = num; break;
    case 'player': p.layer = num; break;
    case 'pwalls': p.walls = Math.max(1, num || 1); break;
    case 'pnozzle': p.nozzle = num; break;
    case 'pspeed': p.speed = Math.max(10, num || 10); break;
    case 'pdiam': p.diameter = num; break;
    case 'pprice': p.pricePerKg = num || 0; break;
    case 'pscale': p.scalePct = Math.max(1, num || 100); break;
  }
  if (el.type === 'number') { clearTimeout(onInput.t); onInput.t = setTimeout(() => { renderTab(); focusField(key); }, 600); }
  else { renderTab(); focusField(key); }
}
function focusField(key) { const e = $(`[data-input="${key}"]`); if (e && e.type === 'number') { e.focus(); const v = e.value; e.value = ''; e.value = v; } }

async function onAct(act, btn) {
  switch (act) {
    case 'reframe': viewer.stand.rotation.y = 0; viewer.frame(); break;
    case 'light-reset': viewer.setLight({ azimuth: 25, elevation: 62, power: 1 }); renderTab(); break;
    case 'anim-toggle': viewer.pauseAnimations(viewer.mixer.timeScale !== 0); renderTab(); break;
    case 'mreset': measure.reset(); break;
    case 'library': showLibrary(); break;
    case 'hologram': showHologramPicker(); break;
    case 'cards': showCardEditor(); break;
    case 'ar-start': startAR(); break;
    case 'home': goHome(); break;
    case 'shot': case 'shot-pano': {
      const sz = state.shotSize || '2';
      busy(true, 'Сохраняю снимок…');
      try {
        const blob = await screenshot(viewer, sz === '3840' ? { longSide: 3840, transparent: !!state.shotAlpha && act === 'shot' } : { scale: +sz, transparent: !!state.shotAlpha && act === 'shot' });
        savedToast(await shareOrDownload(blob, `${fileBase()}.png`));
      } finally { busy(false); }
      break;
    }
    case 'video': case 'gif': {
      const out = $('[data-out=rec]');
      btn.disabled = true;
      try {
        const opts = { aspect: state.aspect || '1:1', onProgress: (k) => { out.textContent = `Запись… ${Math.round(k * 100)}%`; } };
        const blob = act === 'video' ? await recordTurntable(viewer, opts) : await recordGif(viewer, { ...opts, transparent: !!state.shotAlpha });
        out.textContent = `Готово: ${lib.formatBytes(blob.size)}`;
        const e = act === 'gif' ? 'gif' : blob.type.includes('mp4') ? 'mp4' : 'webm';
        savedToast(await shareOrDownload(blob, `${fileBase()}-360.${e}`));
      } catch (e) { toast(e.message); out.textContent = ''; }
      finally { btn.disabled = false; viewer.resize(); }
      break;
    }
    case 'exp-glb': case 'exp-stl': case 'exp-obj': {
      const f = act.slice(4);
      busy(true, 'Экспортирую…');
      try { const blob = await exportModel(viewer, f); savedToast(await shareOrDownload(blob, `${fileBase()}.${f}`)); }
      catch (e) { toast(`Ошибка экспорта: ${e.message}`); }
      finally { busy(false); }
      break;
    }
  }
}

function savedToast(r) {
  if (r === 'saved') toast('Сохранено в «Загрузки / Орбита 3D»');
  if (r === 'failed') toast('Не удалось сохранить файл');
}

const fileBase = () => (state.name || 'orbita').replace(/[\\/:*?"<>|]+/g, '_');

// ---------- AR ----------
const ar = new ARSession(viewer, {
  overlay: $('#ar-overlay'), status: $('#ar-status'), chooser: $('#ar-chooser'), place: $('#ar-place'),
  edit: $('#ar-edit'), scale: $('#ar-scale'), rot: $('#ar-rot'), move: $('#ar-move'), del: $('#ar-del'),
  deselect: $('#ar-deselect'), exit: $('#ar-exit'),
});

async function startAR() {
  const catalog = [];
  if (viewer.object && (state.kind === 'model' || state.kind === 'points' || state.kind === 'hologram' || state.kind === 'card')) {
    const sizing = state.arSizing || 'fit';
    const unitToMeters = UNITS[state.unit].toMm / 1000;
    if (state.kind === 'hologram' || state.kind === 'card') {
      catalog.push({ name: state.name, make: () => viewer.object.clone() });
    } else {
      catalog.push({ name: state.name || 'Модель', make: () => arCopyOfModel(viewer, { sizing, unitToMeters }) });
    }
  }
  for (const it of state.arItems) catalog.push({ name: it.name, make: () => it.object.clone() });
  if (!catalog.length) { toast('Откройте модель или добавьте голограмму / карточку'); return; }
  if (android && !(await ARSession.supported())) return startSceneViewer();
  try {
    openSheet(false);
    await ar.start(catalog);
  } catch (e) {
    $('#ar-overlay').hidden = true;
    modal(`<div class="modal-head"><h2>AR недоступен</h2><button class="icon-btn" data-close>✕</button></div>
      <p>${esc(e.message)}</p>
      <p class="note">Что проверить: телефон есть в списке устройств с поддержкой ARCore, установлены «Сервисы Google Play для AR», страница открыта в Chrome по адресу https://. В режиме просмотра все остальные функции работают и без AR.</p>`);
  }
}

// В APK встроенного WebXR нет — модель открывается в Google Scene Viewer (часть «Сервисов Google Play для AR»).
async function startSceneViewer() {
  if (!(state.kind === 'model' || state.kind === 'points') || !viewer.object) {
    toast('В приложении для Android в AR открываются 3D-модели. Голограммы и карточки работают в AR в браузере Chrome.', 5000);
    return;
  }
  if (!android.hasARCore()) {
    modal(`<div class="modal-head"><h2>Нужны сервисы AR</h2><button class="icon-btn" data-close>✕</button></div>
      <p>Установите «Сервисы Google Play для AR» (ARCore) из Google Play, если ваш телефон их поддерживает.</p>
      <a class="btn primary wide" style="display:block;text-align:center;text-decoration:none" href="https://play.google.com/store/apps/details?id=com.google.ar.core">Открыть в Google Play</a>`);
    return;
  }
  busy(true, 'Готовлю модель для AR…');
  try {
    const sizing = state.arSizing || 'fit';
    const copy = arCopyOfModel(viewer, { sizing, unitToMeters: UNITS[state.unit].toMm / 1000 });
    const clips = viewer.actions.map((a) => a.getClip());
    const buf = await new GLTFExporter().parseAsync(copy, { binary: true, animations: clips });
    const b64 = await blobToBase64(new Blob([buf]));
    const r = android.openAR(state.name || 'Модель', b64, sizing !== 'real');
    if (r === 'no-viewer') toast('Не найдено приложение для AR (Scene Viewer)', 4000);
    else if (r !== 'ok') toast(`AR: ${r}`, 4000);
  } catch (e) { toast(`AR: ${e.message}`); }
  finally { busy(false); }
}

// ---------- Голограммы ----------
function showHologramPicker() {
  modal(`
    <div class="modal-head"><h2>Голограмма</h2><button class="icon-btn" data-close>✕</button></div>
    <p class="note">Видео на зелёном (или другом однотонном) фоне превращается в «стоящую» фигуру: фон вырезается.</p>
    <label class="btn primary wide" style="display:block;text-align:center">Выбрать своё видео<input type="file" accept="video/*" hidden data-holo-file></label>
    <h3>Встроенные примеры</h3>
    <div class="list">${HOLOGRAM_SAMPLES.map((s) => `<button class="item" data-holo="${s.id}"><span class="thumb">▣</span><span class="grow name">${esc(s.name)}</span></button>`).join('')}</div>`,
  (el, close) => {
    el.querySelector('[data-holo-file]').onchange = (e) => { const f = e.target.files[0]; if (f) { close(); showHologram(f, f.name.replace(/\.[^.]+$/, '')); } };
    el.querySelectorAll('[data-holo]').forEach((b) => b.onclick = () => {
      close();
      const s = HOLOGRAM_SAMPLES.find((x) => x.id === b.dataset.holo);
      const { canvas: c, animate } = sampleCanvas(s);
      showHologram(c, s.name, { animate, height: 1 });
    });
  });
}

async function showHologram(source, name, opts = {}) {
  busy(true, 'Готовлю голограмму…');
  try {
    const holo = await createHologram(source, { ...opts, name });
    // В режиме просмотра работаем в метрах: голограмма ~1,7 м.
    pano.close();
    viewer.setObject(holo);
    state.kind = 'hologram'; state.name = name; state.note = ''; state.stats = null;
    state.unit = 'm'; measure.setUnit(UNITS.m);
    state.holoKey = holo;
    if (!state.arItems.find((i) => i.object === holo)) state.arItems.push({ name, icon: '▣', object: holo });
    setTitle(name);
    setScreen('viewer');
    $('#hud').innerHTML = '<span class="chip">Голограмма · фон вырезан</span>';
    selectTab('ar');
  } catch (e) { toast(e.message); }
  finally { busy(false); }
}

function holoControls(holo) {
  // Настройки хромакея появляются в начале вкладки AR.
  const body = $('#sheet-body');
  const u = holo.material.uniforms;
  const box = document.createElement('div');
  box.innerHTML = `
    <h3>Хромакей</h3>
    <div class="row"><label class="field">Цвет фона<input type="color" value="#${u.keyColor.value.getHexString()}" data-k="key"></label>
    <label class="switch">Вырезать фон <input type="checkbox" checked data-k="on"></label></div>
    <label class="field">Чувствительность<input type="range" min="0.05" max="0.6" step="0.01" value="${u.similarity.value}" data-k="sim"></label>
    <label class="field">Мягкость края<input type="range" min="0" max="0.3" step="0.01" value="${u.smoothness.value}" data-k="smooth"></label>`;
  box.querySelector('[data-k=key]').oninput = (e) => u.keyColor.value.set(e.target.value);
  box.querySelector('[data-k=on]').onchange = (e) => { u.enabled.value = e.target.checked ? 1 : 0; };
  box.querySelector('[data-k=sim]').oninput = (e) => { u.similarity.value = +e.target.value; };
  box.querySelector('[data-k=smooth]').oninput = (e) => { u.smoothness.value = +e.target.value; };
  body.prepend(box);
}

// ---------- AR-карточки ----------
function showCardEditor() {
  modal(`
    <div class="modal-head"><h2>AR-карточка</h2><button class="icon-btn" data-close>✕</button></div>
    <p class="note">Текст, фото или видео, которые можно повесить в комнате через AR.</p>
    <label class="field">Текст<textarea rows="3" data-card-text placeholder="Например: «Здесь будет диван»"></textarea></label>
    <div class="row" style="margin-top:8px">
      <label class="field">Цвет текста<input type="color" value="#ffb547" data-card-color></label>
      <label class="field">Фон<input type="color" value="#161a21" data-card-bg></label>
    </div>
    <button class="btn primary wide" style="margin-top:10px" data-card-make>Создать из текста</button>
    <div class="row" style="margin-top:10px">
      <label class="btn" style="text-align:center">Из фото<input type="file" accept="image/*" hidden data-card-img></label>
      <label class="btn" style="text-align:center">Из видео<input type="file" accept="video/*" hidden data-card-vid></label>
    </div>`, (el, close) => {
    el.querySelector('[data-card-make]').onclick = async () => {
      const text = el.querySelector('[data-card-text]').value.trim();
      if (!text) { toast('Введите текст'); return; }
      close();
      showCard(await createCard({ text, color: el.querySelector('[data-card-color]').value, bg: el.querySelector('[data-card-bg]').value }));
    };
    el.querySelector('[data-card-img]').onchange = async (e) => { const f = e.target.files[0]; if (f) { close(); showCard(await createCard({ image: f })); } };
    el.querySelector('[data-card-vid]').onchange = async (e) => { const f = e.target.files[0]; if (f) { close(); showCard(await createCard({ video: f })); } };
  });
}

function showCard(card) {
  pano.close();
  viewer.setObject(card);
  state.kind = 'card'; state.name = card.name; state.note = ''; state.stats = null;
  state.unit = 'm'; measure.setUnit(UNITS.m);
  state.arItems.push({ name: card.name, icon: '✎', object: card });
  setTitle(card.name);
  setScreen('viewer');
  $('#hud').innerHTML = '<span class="chip">AR-карточка</span>';
  selectTab('ar');
}

// ---------- Каталог и «Мои файлы» ----------
function showSamples() {
  const cats = [...new Set(SAMPLES.map((s) => s.cat))];
  const favs = new Set(JSON.parse(localStorage.getItem('orbita-fav-samples') || '[]'));
  const render = (q = '', cat = '') => SAMPLES
    .filter((s) => (!cat || (cat === '★' ? favs.has(s.id) : s.cat === cat)) && s.name.toLowerCase().includes(q.toLowerCase()))
    .map((s) => `<div class="item"><button class="thumb" data-sample="${s.id}">${s.icon}</button><button class="grow" style="text-align:left;background:none;border:0" data-sample="${s.id}"><div class="name">${esc(s.name)}</div><div class="sub">${esc(s.cat)}${s.animated ? ' · анимация' : ''}</div></button><button class="star ${favs.has(s.id) ? 'on' : ''}" data-fav="${s.id}">★</button></div>`).join('') || '<p class="note">Ничего не найдено</p>';
  modal(`
    <div class="modal-head"><h2>Каталог моделей</h2><button class="icon-btn" data-close>✕</button></div>
    <p class="note">Все модели бесплатны и строятся прямо на устройстве — интернет не нужен.</p>
    <input class="field" style="width:100%;margin-bottom:8px" placeholder="Поиск" data-q>
    <div class="seg" data-cats style="margin-bottom:10px"><button data-c="" class="on">Все</button><button data-c="★">★ Избранное</button>${cats.map((c) => `<button data-c="${esc(c)}">${esc(c)}</button>`).join('')}</div>
    <div class="list" data-list>${render()}</div>`, (el, close) => {
    let cat = '';
    const list = el.querySelector('[data-list]');
    const q = el.querySelector('[data-q]');
    const bind = () => {
      list.querySelectorAll('[data-sample]').forEach((b) => b.onclick = () => { close(); openSample(b.dataset.sample); });
      list.querySelectorAll('[data-fav]').forEach((b) => b.onclick = () => {
        const id = b.dataset.fav;
        favs.has(id) ? favs.delete(id) : favs.add(id);
        localStorage.setItem('orbita-fav-samples', JSON.stringify([...favs]));
        list.innerHTML = render(q.value, cat); bind();
      });
    };
    q.oninput = () => { list.innerHTML = render(q.value, cat); bind(); };
    el.querySelectorAll('[data-c]').forEach((b) => b.onclick = () => {
      cat = b.dataset.c;
      el.querySelectorAll('[data-c]').forEach((x) => x.classList.toggle('on', x === b));
      list.innerHTML = render(q.value, cat); bind();
    });
    bind();
  });
}

function openSample(id) {
  const res = buildSample(id);
  showModel(res, res.name);
  state.unit = 'mm'; measure.setUnit(UNITS.mm);
  state.files = null;
}

async function showLibrary() {
  const [entries, info] = await Promise.all([lib.listEntries().catch(() => []), lib.storageInfo()]);
  const thumbs = [];
  const kindName = { model: 'Модель', points: 'Облако точек', pano: 'Фото 360°', video360: 'Видео 360°' };
  const render = (q = '') => entries.filter((e) => e.name.toLowerCase().includes(q.toLowerCase())).map((e) => {
    let img = '<span class="thumb">◆</span>';
    if (e.thumb) { const u = URL.createObjectURL(e.thumb); thumbs.push(u); img = `<img class="thumb" src="${u}" alt="">`; }
    return `<div class="item">${img}<button class="grow" style="text-align:left;background:none;border:0" data-open="${e.id}"><div class="name">${esc(e.name)}</div><div class="sub">${kindName[e.kind] || ''} · ${lib.formatBytes(e.size)} · ${new Date(e.added).toLocaleDateString('ru')}</div></button><button class="star ${e.fav ? 'on' : ''}" data-fav="${e.id}">★</button><button class="btn" data-del="${e.id}">✕</button></div>`;
  }).join('') || '<p class="note">Здесь появятся файлы, которые вы открывали. Они хранятся только на этом устройстве.</p>';
  modal(`
    <div class="modal-head"><h2>Мои файлы</h2><button class="icon-btn" data-close>✕</button></div>
    ${info ? `<p class="note">Занято: ${lib.formatBytes(info.usage)} из доступных ${lib.formatBytes(info.quota)}. Ограничений по количеству нет.</p>` : ''}
    <input class="field" style="width:100%;margin-bottom:8px" placeholder="Поиск" data-q>
    <div class="list" data-list>${render()}</div>`, (el, close) => {
    const list = el.querySelector('[data-list]');
    const q = el.querySelector('[data-q]');
    const bind = () => {
      list.querySelectorAll('[data-open]').forEach((b) => b.onclick = async () => {
        close();
        const e = await lib.getEntry(b.dataset.open);
        const files = lib.entryFiles(e);
        if (e.kind === 'pano' || e.kind === 'video360') openPano(files[0], e.name, e.kind === 'video360');
        else openFiles(files, { libraryId: e.id });
      });
      list.querySelectorAll('[data-fav]').forEach((b) => b.onclick = async () => {
        const e = entries.find((x) => x.id === b.dataset.fav);
        e.fav = !e.fav; await lib.updateEntry(e.id, { fav: e.fav });
        b.classList.toggle('on', e.fav);
      });
      list.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
        await lib.deleteEntry(b.dataset.del);
        entries.splice(entries.findIndex((x) => x.id === b.dataset.del), 1);
        list.innerHTML = render(q.value); bind();
      });
    };
    q.oninput = () => { list.innerHTML = render(q.value); bind(); };
    bind();
  });
}

function showFormats() {
  const rows = [
    ['GLB / glTF', 'Современный формат 3D: материалы PBR, анимации, сжатие Draco, Meshopt и KTX2. Для glTF выберите вместе .gltf, .bin и текстуры.'],
    ['FBX', 'Формат Autodesk из игр и анимации. Конвертируется прямо на телефоне.'],
    ['OBJ + MTL', 'Простой обменный формат. Материалы в .mtl, текстуры — отдельными картинками.'],
    ['STL', 'Стандарт 3D-печати: только геометрия, обычно в миллиметрах, ось Z вверх.'],
    ['3MF', 'Современный формат печати с цветами и единицами.'],
    ['DAE (Collada)', 'Обменный формат SketchUp, старых редакторов и игр.'],
    ['PLY', 'Сетка, облако точек или гауссов сплат — определяется автоматически.'],
    ['SPLAT / SPZ', 'Гауссовы сплаты из приложений для 3D-сканирования. Показываются облаком точек.'],
    ['PCD', 'Облака точек из лидаров и робототехники (PCL).'],
    ['LAS', 'Лидарная съёмка и аэросканирование (без сжатия; LAZ — распакуйте в LAS).'],
    ['XYZ / PTS / TXT', 'Текстовые облака точек: «x y z» и при наличии «r g b».'],
    ['JPG / PNG / WebP', 'Фото 360° в равнопромежуточной проекции (соотношение 2:1).'],
    ['MP4 / WebM', 'Видео 360° или голограмма из видео на зелёном фоне.'],
  ];
  modal(`
    <div class="modal-head"><h2>Поддерживаемые форматы</h2><button class="icon-btn" data-close>✕</button></div>
    <div class="list">${rows.map(([n, d]) => `<div class="item"><div class="grow"><div class="name">${n}</div><div class="sub">${d}</div></div></div>`).join('')}</div>
    <p class="note">Все файлы открываются на устройстве и никуда не загружаются.</p>`);
}

// ---------- Главный экран ----------
document.querySelectorAll('[data-action]').forEach((b) => b.onclick = () => {
  const a = b.dataset.action;
  if (a === 'samples') showSamples();
  if (a === 'library') showLibrary();
  if (a === 'pano-demo') openPano(demoPanorama(), 'Пример панорамы');
  if (a === 'hologram') showHologramPicker();
  if (a === 'cards') showCardEditor();
  if (a === 'formats') showFormats();
});
$('#btn-home').onclick = goHome;
function goHome() {
  viewer.setLightDrag(false);
  pano.close();
  measure.setEnabled(false);
  selectTab(null);
  setScreen('home');
  setTitle('');
}

// Версия приложения на главном экране (в APK — номер сборки).
$('#app-version').textContent = android?.version?.() ? `Версия ${android.version()}` : 'Веб-версия';

// ---------- Установка, «Открыть с помощью», «Поделиться» ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#install-note').hidden = false; });
$('#btn-install').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#install-note').hidden = true; };

if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files?.length) return;
    const files = await Promise.all(params.files.map((h) => h.getFile()));
    openFiles(files);
  });
}

async function receiveShared() {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open('orbita-shared');
    const keys = await cache.keys();
    const files = [];
    for (const k of keys) {
      const r = await cache.match(k);
      const name = decodeURIComponent(r.headers.get('x-name') || 'file');
      files.push(new File([await r.blob()], name, { type: r.headers.get('content-type') || '' }));
      await cache.delete(k);
    }
    if (files.length) openFiles(files);
  } catch (e) { console.warn(e); }
}

// Файлы, пришедшие в APK через «Открыть с помощью» или «Поделиться».
window.orbitaIncoming = async () => {
  if (!android) return;
  const list = JSON.parse(android.takeIncoming() || '[]');
  if (!list.length) return;
  busy(true, 'Получаю файлы…');
  try {
    const files = await Promise.all(list.map(async (f) => new File([await (await fetch(f.url)).blob()], f.name)));
    busy(false);
    openFiles(files);
  } catch (e) { busy(false); toast(`Не удалось открыть: ${e.message}`); }
};

// Кнопка «Назад» в APK: закрыть окно, панель, затем вернуться на главный экран.
window.orbitaBack = () => {
  if (!$('#modal').hidden) { $('#modal').hidden = true; return true; }
  if (ar.session) { ar.end(); return true; }
  if (sheet.classList.contains('open')) { selectTab(null); return true; }
  if (app.dataset.screen !== 'home') { goHome(); return true; }
  return false;
};

if (!android && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
receiveShared();

// Версия сборки (в APK берётся из приложения).
{
  const v = android?.version?.();
  const el = $('#app-version');
  if (el) el.textContent = v ? `Версия ${v}` : 'Веб-версия';
}
