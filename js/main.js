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
import { PartsEditor } from './editor.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const viewer = new Viewer($('#canvas'));
const pano = new PanoViewer(viewer);
const editor = new PartsEditor(viewer);
window.orbitaEditor = editor; // для отладки в консоли
window.orbita = { viewer, THREE }; // для отладки в консоли

const android = window.OrbitaAndroid || null;
let installEvt = null;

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
function setTitle(t) { $('#v-title').innerHTML = `<span>${esc(t || 'Модель')}</span>`; document.title = t ? `${t} — Орбита 3D` : 'Орбита 3D'; }

// ---------- Открытие файлов ----------
const fileInput = $('#file-input');
fileInput.addEventListener('change', () => { if (fileInput.files.length) openFiles([...fileInput.files]); fileInput.value = ''; });
/** Открывает системный выбор файлов. accept — подсказка для фильтра (необязательно). */
function pickFiles(accept = '') { fileInput.accept = accept; fileInput.click(); }
['dragenter', 'dragover'].forEach((e) => document.addEventListener(e, (ev) => { ev.preventDefault(); $('.import-card')?.classList.add('over'); }));
['dragleave', 'drop'].forEach((e) => document.addEventListener(e, (ev) => { ev.preventDefault(); $('.import-card')?.classList.remove('over'); }));
document.addEventListener('drop', (e) => { const f = [...(e.dataTransfer?.files || [])]; if (f.length) openFiles(f); });

async function openFiles(files, { save = true, libraryId = null } = {}) {
  const primary = pickPrimary(files);
  if (!primary) {
    const media = files.find((f) => IMAGE_EXT.includes(ext(f.name)) || VIDEO_EXT.includes(ext(f.name)));
    if (media) return openMedia(media, files);
    toast('Не узнал формат файла. Список форматов — в «Настройки → Форматы».');
    return;
  }
  busy(true, `Открываю ${primary.name}…`);
  try {
    const res = await loadModel(files, viewer.renderer);
    showModel(res, primary.name.replace(/\.[^.]+$/, ''));
    state.files = files;
    state.libraryId = libraryId;
    state.sampleId = null;
    updateFav();
    if (save && !libraryId) saveToLibrary(files, primary.name, res.kind).then(updateFav);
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
  editor.detach();
  viewer.setObject(res.object, { animations: res.animations, upAxis: res.upAxis });
  viewer.modelUpdate = res.update || null;
  state.vrm = res.vrm || null;
  state.partSel = null; state.edMode = 'parts'; state.partGizmo = 'off';
  viewer.modelScale = 1;
  viewer.autoRotate = localStorage.getItem('orbita-spin') === '1';
  applyGridPref();
  state.kind = res.kind;
  state.name = name;
  state.note = res.note || '';
  state.splat = !!res.splat;
  state.stats = computeStats(viewer.root, viewer.stand);
  setTitle(name);
  setScreen('viewer');
  updateHud();
  selectTab(null);
  setLightButton();
  if (res.note) toast(res.note, 4500);
  if (state.openToEdit) {
    state.openToEdit = false;
    if (res.kind === 'model') setTimeout(() => selectTab('parts'), 0);
  }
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
  if (state.tab === 'parts' && editor.object) {
    lastTap = now;
    if (editor.busyDragging()) return;
    if (editor.mode === 'pose') {
      const b = editor.pickBone(e.clientX, e.clientY);
      if (b) { editor.selectBone(b); renderTab(); }
      return;
    }
    if (editor.mode === 'parts') {
      const p = editor.pick(e.clientX, e.clientY);
      if (p) { state.partSel = p.key; editor.select(p); renderTab(); scrollToPart(p.key); }
    }
    return;
  }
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
const SHEET_TITLES = { parts: 'Редактор', view: 'Внешний вид', measure: 'Размеры', print: '3D-печать', ar: 'Дополненная реальность', export: 'Экспорт', pano: 'Панорама 360°' };
$('#sheet-grip').onclick = () => selectTab(null);
$('#sheet-close').onclick = () => selectTab(null);
document.querySelectorAll('[data-tool]').forEach((b) => b.onclick = () => selectTab(state.tab === b.dataset.tool && sheet.classList.contains('open') ? null : b.dataset.tool));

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
  if (state.tab === 'parts' && tab !== 'parts') { editor.select(null); editor.gizmo(null); editor.setMode('parts'); state.edMode = 'parts'; }
  state.tab = tab;
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tab));
  $('#sheet-title').textContent = SHEET_TITLES[tab] || '';
  openSheet(!!tab);
  if (tab) renderTab();
}

function renderTab() {
  const body = $('#sheet-body');
  const fn = { parts: tabParts, view: tabView, measure: tabMeasure, print: tabPrint, ar: tabAR, export: tabExport, pano: tabPano }[state.tab];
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
    <div class="row" style="margin-top:12px"><button class="btn" data-act="reframe">Сбросить вид</button></div>`;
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
  if (state.tab === 'parts') bindParts(el);
  if (state.tab === 'ar') ARSession.supported().then((ok) => { const n = $('#ar-support'); if (n) n.textContent = ok ? (android ? 'AR работает прямо в приложении.' : 'AR доступен на этом устройстве.') : android ? 'Этот телефон не поддерживает ARCore — модель откроется во внешнем AR от Google, если он установлен.' : 'AR недоступен здесь. Нужен Chrome на Android с ARCore и открытие по HTTPS.'; });
}

function onSeg(key, v) {
  switch (key) {
    case 'mode': viewer.setMode(v); break;
    case 'edmode': state.edMode = v; break;
    case 'pgizmo': state.partGizmo = v; break;
    case 'bgizmo': state.boneGizmo = v; break;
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
    case 'library': state.libTab = 'files'; showHub('library'); break;
    case 'hologram': showHologramPicker(); break;
    case 'cards': showCardEditor(); break;
    case 'ar-start': startAR(); break;
    case 'home': showHub(state.hub); break;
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
      try { const blob = await editor.withVisibleGeometry(() => exportModel(viewer, f)); savedToast(await shareOrDownload(blob, `${fileBase()}.${f}`)); }
      catch (e) { toast(`Ошибка экспорта: ${e.message}`); }
      finally { busy(false); }
      break;
    }
  }
}

// ---------- Редактор частей ----------
const EYE = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
const setsKey = () => `orbita-sets:${state.libraryId || (state.sampleId ? `sample:${state.sampleId}` : state.name)}`;
const loadSets = () => { try { return JSON.parse(localStorage.getItem(setsKey()) || '[]'); } catch { return []; } };
const saveSets = (list) => localStorage.setItem(setsKey(), JSON.stringify(list));

const ED_ICON = {
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/></svg>',
};
const posesKey = () => `orbita-poses:${state.libraryId || (state.sampleId ? `sample:${state.sampleId}` : state.name)}`;
const loadPoses = () => { try { return JSON.parse(localStorage.getItem(posesKey()) || '[]'); } catch { return []; } };
const savePoses = (list) => localStorage.setItem(posesKey(), JSON.stringify(list));
const deg = (r) => Math.round(THREE.MathUtils.radToDeg(r));

function tabParts() {
  if (state.kind !== 'model' || !viewer.object) return '<p class="note">Редактор работает с 3D-моделями: GLB, glTF, VRM, FBX, OBJ, DAE, 3MF.</p>';
  editor.attach(viewer.object, { vrm: state.vrm });
  const modes = [['parts', 'Части'], ['pose', 'Поза'], ['face', 'Лицо']];
  const mode = state.edMode || 'parts';
  editor.setMode(mode);
  const top = `
    <div class="ed-top">
      ${seg('edmode', modes, mode)}
      <button class="round sm" data-p-undo ${editor.canUndo() ? '' : 'disabled'} aria-label="Отменить">${ED_ICON.undo}</button>
      <button class="round sm" data-p-redo ${editor.canRedo() ? '' : 'disabled'} aria-label="Повторить">${ED_ICON.redo}</button>
    </div>`;
  if (mode === 'pose') return top + poseHTML();
  if (mode === 'face') return top + faceHTML();
  return top + partsHTML();
}

function partsHTML() {
  const parts = editor.parts;
  if (!parts.length) return '<p class="note">В этой модели одна цельная сетка — отдельных частей нет. Такое бывает у STL и сканов.</p>';
  const sel = parts.find((p) => p.key === state.partSel) || null;
  if (editor.selected !== sel) editor.select(sel);
  const gm = sel && sel.slot == null ? (state.partGizmo || 'off') : 'off';
  if (sel && sel.slot == null && gm !== 'off') { if (editor.tc?.object !== sel.obj || editor.gizmoMode !== gm) editor.gizmo(sel.obj, gm); }
  else editor.gizmo(null);
  const m = editor.materialOf(sel);
  const hidden = editor.hiddenCount();
  const sets = loadSets();
  const selCard = sel ? `
    <div class="part-card">
      <div class="part-card-head"><b>${esc(sel.name)}</b><button class="round sm" data-p-unsel aria-label="Снять выбор">✕</button></div>
      <div class="row">
        <button class="btn" data-p-toggle="${esc(sel.key)}">${editor.isVisible(sel) ? 'Скрыть' : 'Показать'}</button>
        <button class="btn" data-p-iso="${esc(sel.key)}">Только эта</button>
      </div>
      ${sel.slot == null ? `
        <div class="sub">Положение на модели</div>
        ${seg('pgizmo', [['off', 'Нет'], ['translate', '✥ Двигать'], ['rotate', '⟳ Вращать'], ['scale', '⤢ Размер']], gm)}
        ${gm !== 'off' ? '<p class="note">Тяните стрелки, кольца или кубики прямо на модели.</p>' : ''}
        <button class="btn" data-p-xreset>Вернуть на место</button>` : ''}
      ${m ? `
        <div class="sub">Материал</div>
        ${m.color ? `<label class="field color-field">Цвет <input type="color" data-p-color value="#${m.color.getHexString()}"></label>` : ''}
        <label class="field">Прозрачность: <span data-p-opout>${Math.round((1 - m.opacity) * 100)}%</span><input type="range" min="0" max="0.95" step="0.05" value="${(1 - m.opacity).toFixed(2)}" data-p-opacity></label>
        <button class="btn" data-p-reset>Вернуть исходный цвет</button>` : ''}
    </div>` : '<p class="note">Коснитесь части на модели или выберите её в списке.</p>';
  return `
    ${selCard}
    <h3>Наборы</h3>
    <div class="chips">
      ${sets.map((x, i) => `<span class="set-chip"><button data-p-set="${i}">${esc(x.name)}</button><button class="x" data-p-setdel="${i}" aria-label="Удалить набор">✕</button></span>`).join('')}
      <button class="set-chip add" data-p-setsave>+ Сохранить текущий</button>
    </div>
    <div class="parts-head">
      <h3>Части · ${parts.length}${hidden ? ` · скрыто ${hidden}` : ''}</h3>
      <button class="btn sm" data-p-all="1">Показать всё</button>
      <button class="btn sm" data-p-all="0">Скрыть всё</button>
    </div>
    <div class="parts-list">${parts.map((p) => {
      const vis = editor.isVisible(p);
      const shown = editor.shown(p);
      return `<div class="part-row${p === sel ? ' on' : ''}${shown ? '' : ' off'}" style="--d:${Math.min(p.depth, 6)}" data-p-key="${esc(p.key)}">
        <button class="eye" data-p-toggle="${esc(p.key)}" aria-label="${vis ? 'Скрыть' : 'Показать'}">${vis ? EYE : EYE_OFF}</button>
        <button class="pname" data-p-sel="${esc(p.key)}">${p.group ? '▸ ' : p.slot != null ? '◦ ' : ''}${esc(p.name)}</button>
      </div>`;
    }).join('')}</div>
    ${saveHTML()}`;
}

function saveHTML() {
  return `
    <h3>Сохранить</h3>
    <button class="btn primary wide" data-p-savecopy>Сохранить как новую модель</button>
    <button class="btn wide" style="margin-top:8px" data-p-export>Экспорт GLB (как видно сейчас)</button>
    <p class="note">Исходный файл не меняется. Скрытые части не попадают в копию, поза и выражение лица сохраняются.</p>`;
}

function poseHTML() {
  const bones = editor.bones;
  if (!bones.length) return '<p class="note">У этой модели нет скелета, поэтому позу менять нельзя. Части можно двигать и вращать во вкладке «Части».</p>';
  const b = editor.boneSel && bones.includes(editor.boneSel) ? editor.boneSel : null;
  const poses = loadPoses();
  const gm = b ? (b.canMove && state.boneGizmo === 'translate' ? 'translate' : 'rotate') : null;
  if (b && (editor.tc?.object !== b.node || editor.gizmoMode !== gm)) editor.gizmo(b.node, gm);
  if (!b) editor.gizmo(null);
  const groups = [];
  for (const x of bones) { let g = groups.find((y) => y.name === x.group); if (!g) groups.push(g = { name: x.group, list: [] }); g.list.push(x); }
  const showFine = !!state.showFineBones;
  return `
    ${b ? `
      <div class="part-card">
        <div class="part-card-head"><b>${esc(b.name)}</b><button class="round sm" data-b-unsel aria-label="Снять выбор">✕</button></div>
        ${b.canMove ? seg('bgizmo', [['rotate', '⟳ Вращать'], ['translate', '✥ Двигать']], gm) : ''}
        ${['x', 'y', 'z'].map((ax) => `<label class="field">Поворот ${ax.toUpperCase()}: <span data-b-out="${ax}">${deg(b.node.rotation[ax])}°</span><input type="range" min="-180" max="180" step="1" value="${deg(b.node.rotation[ax])}" data-b-rot="${ax}"></label>`).join('')}
        <button class="btn" data-b-reset>Сбросить эту кость</button>
      </div>` : '<p class="note">Коснитесь сустава на модели или выберите кость ниже. Крутите кольца на модели или ползунки.</p>'}
    <h3>Позы</h3>
    <div class="chips">
      <button class="set-chip add" data-b-rest>Исходная поза</button>
      ${poses.map((x, i) => `<span class="set-chip"><button data-b-pose="${i}">${esc(x.name)}</button><button class="x" data-b-posedel="${i}" aria-label="Удалить позу">✕</button></span>`).join('')}
      <button class="set-chip add" data-b-posesave>+ Сохранить позу</button>
    </div>
    ${viewer.actions.length ? '<button class="btn wide" style="margin-top:8px" data-b-anim>▶ Включить анимацию снова</button>' : ''}
    ${groups.filter((g) => showFine || !g.list.every((x) => x.fine)).map((g) => `
      <div class="sub">${esc(g.name)}</div>
      <div class="bone-grid">${g.list.filter((x) => showFine || !x.fine || g.list.every((y) => y.fine)).map((x) => `<button class="bone${x === b ? ' on' : ''}" data-b-sel="${esc(x.key)}">${esc(x.name)}</button>`).join('')}</div>`).join('')}
    ${bones.some((x) => x.fine) ? `<label class="switch">Показать пальцы и мелкие кости <input type="checkbox" data-b-fine ${showFine ? 'checked' : ''}></label>` : ''}
    ${saveHTML()}`;
}

function faceHTML() {
  const ex = editor.exprs;
  if (!ex.length) return '<p class="note">В этой модели нет выражений лица (blend shapes). Они есть у большинства VRM-моделей и у персонажей из VRoid.</p>';
  return `
    <p class="note">${state.vrm ? 'Эмоции и движения рта персонажа.' : 'Морфы модели (blend shapes).'}</p>
    ${ex.map((e, i) => `<label class="field">${esc(e.name)}: <span data-f-out="${i}">${Math.round(e.get() * 100)}%</span><input type="range" min="0" max="1" step="0.01" value="${e.get()}" data-f="${i}"></label>`).join('')}
    <button class="btn wide" data-f-reset>Сбросить лицо</button>
    ${saveHTML()}`;
}

function bindParts(el) {
  const byKey = (k) => editor.parts.find((p) => p.key === k);
  const rerender = () => { const sb = $('#sheet-body'); const top = sb.scrollTop; renderTab(); sb.scrollTop = top; };
  editor.onChange = () => { if (state.tab === 'parts') rerender(); };
  const on = (sel, fn) => el.querySelectorAll(sel).forEach((b) => b.addEventListener('click', () => fn(b)));
  const syncUndo = () => { const u = el.querySelector('[data-p-undo]'); const r = el.querySelector('[data-p-redo]'); if (u) u.disabled = !editor.canUndo(); if (r) r.disabled = !editor.canRedo(); };
  el.addEventListener('input', syncUndo);
  on('[data-p-undo]', () => { if (editor.undo()) rerender(); });
  on('[data-p-redo]', () => { if (editor.redo()) rerender(); });
  on('[data-p-toggle]', (b) => { const p = byKey(b.dataset.pToggle); editor.setVisible(p, !editor.isVisible(p)); rerender(); });
  on('[data-p-sel]', (b) => { state.partSel = state.partSel === b.dataset.pSel ? null : b.dataset.pSel; rerender(); });
  on('[data-p-iso]', (b) => { editor.isolate(byKey(b.dataset.pIso)); rerender(); });
  on('[data-p-all]', (b) => { editor.setAll(b.dataset.pAll === '1'); rerender(); });
  on('[data-p-unsel]', () => { state.partSel = null; rerender(); });
  const sel = () => byKey(state.partSel);
  on('[data-p-xreset]', () => { editor.resetTransform(sel()); rerender(); });
  const color = el.querySelector('[data-p-color]');
  if (color) color.oninput = () => editor.setColor(sel(), color.value);
  const op = el.querySelector('[data-p-opacity]');
  if (op) op.oninput = () => { editor.setOpacity(sel(), 1 - +op.value); el.querySelector('[data-p-opout]').textContent = `${Math.round(+op.value * 100)}%`; };
  on('[data-p-reset]', () => { editor.resetMaterial(sel()); rerender(); });
  on('[data-p-set]', (b) => { const x = loadSets()[+b.dataset.pSet]; if (x) { editor.apply(x.state); toast(`Набор «${x.name}»`, 1500); rerender(); } });
  on('[data-p-setdel]', (b) => { const l = loadSets(); l.splice(+b.dataset.pSetdel, 1); saveSets(l); rerender(); });
  const askName = (title, text, def, onOk) => modal(`<div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close>✕</button></div>
      <p class="note">${esc(text)}</p>
      <label class="field">Название<input data-name value="${esc(def)}"></label>
      <button class="btn primary wide" style="margin-top:12px" data-ok>Сохранить</button>`, (m, close) => {
    const inp = m.querySelector('[data-name]');
    inp.focus(); inp.select();
    m.querySelector('[data-ok]').onclick = () => { onOk(inp.value.trim() || def); close(); rerender(); };
  });
  on('[data-p-setsave]', () => {
    const list = loadSets();
    askName('Новый набор', 'Запомнится, какие части сейчас показаны и какие скрыты.', `Набор ${list.length + 1}`, (name) => { list.push({ name, state: editor.snapshot() }); saveSets(list); });
  });
  // Поза
  const bone = (k) => editor.bones.find((x) => x.key === k);
  on('[data-b-sel]', (b) => { const x = bone(b.dataset.bSel); editor.selectBone(editor.boneSel === x ? null : x); rerender(); });
  on('[data-b-unsel]', () => { editor.selectBone(null); rerender(); });
  el.querySelectorAll('[data-b-rot]').forEach((r) => r.oninput = () => {
    if (!editor.boneSel) return;
    editor.setBoneRot(editor.boneSel, r.dataset.bRot, +r.value);
    el.querySelector(`[data-b-out="${r.dataset.bRot}"]`).textContent = `${r.value}°`;
  });
  on('[data-b-reset]', () => { if (editor.boneSel) editor.resetBone(editor.boneSel); rerender(); });
  on('[data-b-rest]', () => { editor.resetPose(); rerender(); });
  on('[data-b-anim]', () => { state.edMode = 'parts'; editor.setMode('parts'); viewer.playAnimation(0); rerender(); toast('Анимация снова играет', 1500); });
  on('[data-b-pose]', (b) => { const x = loadPoses()[+b.dataset.bPose]; if (x) { editor.applyPose(x.pose); toast(`Поза «${x.name}»`, 1500); rerender(); } });
  on('[data-b-posedel]', (b) => { const l = loadPoses(); l.splice(+b.dataset.bPosedel, 1); savePoses(l); rerender(); });
  on('[data-b-posesave]', () => {
    const list = loadPoses();
    askName('Новая поза', 'Запомнятся положение костей и выражение лица.', `Поза ${list.length + 1}`, (name) => { list.push({ name, pose: editor.poseSnapshot() }); savePoses(list); });
  });
  const fine = el.querySelector('[data-b-fine]');
  if (fine) fine.onchange = () => { state.showFineBones = fine.checked; rerender(); };
  // Лицо
  el.querySelectorAll('[data-f]').forEach((r) => r.oninput = () => {
    editor.setExpr(editor.exprs[+r.dataset.f], +r.value);
    el.querySelector(`[data-f-out="${r.dataset.f}"]`).textContent = `${Math.round(+r.value * 100)}%`;
  });
  on('[data-f-reset]', () => { editor.resetFace(); rerender(); });
  // Сохранение
  on('[data-p-export]', () => { editor.gizmo(null); editor.select(null); onAct('exp-glb').finally(rerender); });
  on('[data-p-savecopy]', async () => {
    busy(true, 'Сохраняю копию…');
    try {
      editor.select(null);
      editor.gizmo(null);
      if (editor.skel) editor.skel.visible = false;
      const blob = await editor.withVisibleGeometry(() => exportModel(viewer, 'glb'));
      const name = `${fileBase()} (ред.).glb`;
      const sets = loadSets();
      const poses = loadPoses();
      await saveToLibrary([new File([blob], name, { type: 'model/gltf-binary' })], name, 'model');
      state.sampleId = null;
      state.name = name.replace(/\.glb$/, '');
      setTitle(state.name);
      if (sets.length) saveSets(sets);
      if (poses.length) savePoses(poses);
      toast('Копия сохранена в «Мои файлы»');
    } catch (e) { toast(`Не удалось сохранить: ${e.message}`); }
    finally { if (editor.skel) editor.skel.visible = true; busy(false); rerender(); }
  });
}

function scrollToPart(key) {
  requestAnimationFrame(() => {
    const row = [...document.querySelectorAll('[data-p-key]')].find((r) => r.dataset.pKey === key);
    row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

async function renderEditorHub() {
  const entries = (await lib.listEntries().catch(() => [])).filter((e) => e.kind === 'model').sort((a, b) => b.opened - a.opened).slice(0, 20);
  const current = viewer.object && state.kind === 'model' ? state.name : '';
  return `
    <div class="hub-top"><h1>Редактор</h1></div>
    <p class="note">Показывайте и скрывайте отдельные части модели, меняйте цвет и прозрачность, сохраняйте наборы и копии. Работает с GLB, glTF, VRM, FBX, OBJ, DAE и 3MF.</p>
    <div class="group">
      ${current ? rowBtn('ed-current', 'cube', 'amber', `Продолжить: ${esc(current)}`, 'Открыть части текущей модели') : ''}
      ${rowBtn('ed-pick', 'folder', 'blue', 'Открыть файл для редактирования', 'Модель из памяти телефона')}
      ${rowBtn('ed-sample', 'grid', 'violet', 'Попробовать на примере', 'Робот из каталога')}
    </div>
    ${entries.length ? `<div class="section-head"><h2>Мои модели</h2></div>
    <div class="lib-list">${entries.map((e) => `
      <div class="lib-item"><div class="pic">${e.thumb ? `<img src="${thumbURL(e.thumb)}" alt="">` : '◆'}</div>
        <button class="open" data-edit="${e.id}"><div class="t">${esc(e.name.replace(/\.[^.]+$/, ''))}</div><div class="s">${extOf(e.name)} · ${lib.formatBytes(e.size)}</div></button>
      </div>`).join('')}</div>` : ''}`;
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
  deselect: $('#ar-deselect'), exit: $('#ar-exit'), photo: $('#ar-photo'), toast: (t) => toast(t, 3500),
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
    if (android) {
      modal(`<div class="modal-head"><h2>${e.install ? 'Нужны сервисы AR' : 'AR не запустился'}</h2><button class="icon-btn" data-close>✕</button></div>
        <p>${esc(e.message)}</p>
        ${e.install ? '' : '<p class="note">Можно открыть модель во внешнем просмотрщике AR от Google.</p><button class="btn wide" data-act="ar-external">Открыть во внешнем AR</button>'}`);
      $('#modal [data-act="ar-external"]')?.addEventListener('click', () => { $('#modal').hidden = true; startSceneViewer(); });
      return;
    }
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

function openSample(id) {
  const res = buildSample(id);
  showModel(res, res.name);
  state.unit = 'mm'; measure.setUnit(UNITS.mm);
  state.files = null;
  state.libraryId = null;
  state.sampleId = id;
  updateFav();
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

// Ctrl+Z / Ctrl+Y в редакторе (на компьютере).
document.addEventListener('keydown', (e) => {
  if (state.tab !== 'parts' || !(e.ctrlKey || e.metaKey) || /INPUT|TEXTAREA/.test(document.activeElement?.tagName) && document.activeElement.type !== 'range') return;
  const k = e.key.toLowerCase();
  const redo = k === 'y' || (k === 'z' && e.shiftKey);
  if (k !== 'z' && k !== 'y') return;
  e.preventDefault();
  if (redo ? editor.redo() : editor.undo()) renderTab();
});

// ---------- Разделы: главная, библиотека, AR, настройки ----------
const ICON = {
  cube: '<svg viewBox="0 0 24 24"><path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M12 22V12M3 7l9 5 9-5"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
  dots: '<svg viewBox="0 0 24 24"><path d="M5 12h.01M12 12h.01M19 12h.01"/></svg>',
  scan: '<svg viewBox="0 0 24 24"><circle cx="7" cy="8" r="1.2"/><circle cx="12" cy="6" r="1.2"/><circle cx="17" cy="9" r="1.2"/><circle cx="9" cy="13" r="1.2"/><circle cx="15" cy="14" r="1.2"/><circle cx="12" cy="18" r="1.2"/></svg>',
  pano: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  holo: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="13" height="14" rx="2"/><path d="M16 10l5-3v10l-5-3"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 6h14M12 6v13M9 19h6"/></svg>',
  ar: '<svg viewBox="0 0 24 24"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M12 7l4.5 2.5v5L12 17l-4.5-2.5v-5z"/></svg>',
  grid: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
  ruler: '<svg viewBox="0 0 24 24"><path d="M3 17L17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/></svg>',
  chev: '<svg viewBox="0 0 24 24" class="chev"><path d="M9 6l6 6-6 6"/></svg>',
};
const KIND_NAME = { model: 'Модель', points: 'Облако точек', pano: 'Фото 360°', video360: 'Видео 360°' };
const sampleFavs = () => new Set(JSON.parse(localStorage.getItem('orbita-fav-samples') || '[]'));
const saveSampleFavs = (set) => localStorage.setItem('orbita-fav-samples', JSON.stringify([...set]));
const hub = $('#hub');
let thumbURLs = [];
function thumbURL(blob) { const u = URL.createObjectURL(blob); thumbURLs.push(u); return u; }
function freeThumbs() { thumbURLs.forEach((u) => URL.revokeObjectURL(u)); thumbURLs = []; }
const extOf = (name) => (name.split('.').pop() || '').toUpperCase();
const rowBtn = (act, ic, color, t, s, extra = '') => `<button class="row-btn" data-h="${act}" ${extra}><span class="ic ${color}">${ICON[ic]}</span><span class="grow"><div class="t">${t}</div>${s ? `<div class="s">${s}</div>` : ''}</span>${ICON.chev}</button>`;

state.hub = 'home';
state.libTab = 'files';
state.libQuery = '';

async function showHub(name = state.hub) {
  state.hub = name;
  state.openToEdit = false;
  viewer.setLightDrag(false);
  pano.close();
  measure.setEnabled(false);
  selectTab(null);
  setScreen(name);
  document.title = 'Орбита 3D';
  document.querySelectorAll('[data-nav]').forEach((b) => b.classList.toggle('on', b.dataset.nav === name));
  freeThumbs();
  const render = { home: renderHome, library: renderLibrary, editor: renderEditorHub, arhub: renderARHub, settings: renderSettings }[name];
  hub.innerHTML = await render();
  bindHub();
}
document.querySelectorAll('[data-nav]').forEach((b) => b.onclick = () => { hub.scrollTop = 0; showHub(b.dataset.nav); });
$('#fab').onclick = showImportSheet;

async function renderHome() {
  const entries = await lib.listEntries().catch(() => []);
  const recent = [...entries].sort((a, b) => b.opened - a.opened).slice(0, 12);
  const favCount = entries.filter((e) => e.fav).length + sampleFavs().size;
  return `
    <div class="hub-top"><img class="logo" src="icons/icon.svg" alt=""><h1>Орбита 3D</h1></div>
    <div class="import-card">
      <div class="fmt-icons">
        <div class="fmt">${ICON.file}OBJ</div>
        <div class="fmt main">${ICON.cube}GLB</div>
        <div class="fmt">${ICON.file}STL</div>
      </div>
      <button class="btn-pill" data-h="pick">${ICON.folder}Выбрать файл</button>
      <p>GLB, glTF, FBX, OBJ, STL, DAE, 3MF, сканы и фото 360° — из памяти телефона, облака или любого приложения. Можно перетащить файл сюда.</p>
    </div>
    ${recent.length ? `
      <div class="section-head"><h2>Недавние</h2><button class="link" data-h="go-library">Все</button></div>
      <div class="carousel">${recent.map((e) => `
        <button class="card" data-open="${e.id}">
          <div class="pic">${e.thumb ? `<img src="${thumbURL(e.thumb)}" alt="">` : '◆'}</div>
          <div class="t">${esc(e.name.replace(/\.[^.]+$/, ''))}</div><div class="s">${extOf(e.name)}</div>
        </button>`).join('')}</div>` : ''}
    <div class="section-head"><h2>Коллекция</h2></div>
    <div class="grid2">
      <button class="big-tile" data-h="lib-files"><span class="ic blue">${ICON.folder}</span><span class="t">Мои файлы</span><span class="s">${entries.length ? `${entries.length} шт. · хранятся на устройстве` : 'Всё, что вы открывали'}</span></button>
      <button class="big-tile" data-h="lib-fav"><span class="ic amber">${ICON.star}</span><span class="t">Избранное</span><span class="s">${favCount ? `${favCount} шт.` : 'Отмечайте модели звёздочкой'}</span></button>
    </div>
    <div class="section-head"><h2>Каталог</h2><button class="link" data-h="lib-catalog">Показать все</button></div>
    <div class="carousel">${SAMPLES.map((x) => `
      <button class="card" data-sample="${x.id}"><div class="pic">${x.icon}</div><div class="t">${esc(x.name)}</div><div class="s">${esc(x.cat)}</div></button>`).join('')}</div>
    <div class="section-head"><h2>Попробуйте</h2></div>
    <div class="group">
      ${rowBtn('pano-demo', 'pano', 'teal', 'Пример панорамы 360°', 'Осмотритесь пальцем или поворотом телефона')}
      ${rowBtn('hologram', 'holo', 'rose', 'Голограмма', 'Видео на зелёном фоне — в вашей комнате')}
    </div>`;
}

async function renderLibrary() {
  const q = state.libQuery.toLowerCase();
  const tab = state.libTab;
  const info = tab === 'files' ? await lib.storageInfo() : null;
  let items = '';
  if (tab === 'catalog' || tab === 'fav') {
    const favs = sampleFavs();
    const samples = SAMPLES.filter((x) => (tab === 'catalog' || favs.has(x.id)) && x.name.toLowerCase().includes(q));
    items += samples.map((x) => `
      <div class="lib-item"><div class="pic">${x.icon}</div>
        <button class="open" data-sample="${x.id}"><div class="t">${esc(x.name)}</div><div class="s">${esc(x.cat)}${x.animated ? ' · анимация' : ''} · встроенная</div></button>
        <button class="dots" data-smenu="${x.id}" aria-label="Действия">${ICON.dots}</button></div>`).join('');
  }
  if (tab === 'files' || tab === 'fav') {
    const entries = (await lib.listEntries().catch(() => [])).filter((e) => (tab === 'files' || e.fav) && e.name.toLowerCase().includes(q));
    items = entries.map((e) => `
      <div class="lib-item"><div class="pic">${e.thumb ? `<img src="${thumbURL(e.thumb)}" alt="">` : '◆'}</div>
        <button class="open" data-open="${e.id}"><div class="t">${e.fav ? '★ ' : ''}${esc(e.name.replace(/\.[^.]+$/, ''))}</div>
          <div class="s">${extOf(e.name)}, ${lib.formatBytes(e.size)} · ${new Date(e.added).toLocaleDateString('ru', { day: 'numeric', month: 'short', year: 'numeric' })}</div></button>
        <button class="dots" data-emenu="${e.id}" aria-label="Действия">${ICON.dots}</button></div>`).join('') + items;
  }
  const empty = { files: 'Здесь появятся файлы, которые вы открывали. Они хранятся только на этом устройстве.', fav: 'Пока пусто. Отметьте модель сердечком в просмотре или через «⋯».', catalog: 'Ничего не найдено.' }[tab];
  return `
    <div class="hub-top"><h1>Библиотека</h1><button class="round" data-h="pick" aria-label="Открыть файл"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button></div>
    <div class="segtabs">${[['files', 'Мои файлы'], ['catalog', 'Каталог'], ['fav', 'Избранное']].map(([k, l]) => `<button data-libtab="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div>
    <label class="search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg><input data-libq placeholder="${tab === 'catalog' ? 'Поиск в каталоге' : 'Поиск по названию'}" value="${esc(state.libQuery)}"></label>
    ${info ? `<div class="storage">Занято ${lib.formatBytes(info.usage)} из ${lib.formatBytes(info.quota)} · ограничений по количеству нет</div>` : ''}
    <div class="lib-list">${items || `<div class="empty">${empty}</div>`}</div>`;
}

async function renderARHub() {
  const supported = await ARSession.supported();
  const status = android ? (supported ? 'AR работает прямо в приложении: модели, голограммы и карточки ставятся в комнате, есть AR-фото.'
    : 'Этот телефон не поддерживает ARCore — модели можно открыть во внешнем AR от Google, если он установлен.')
    : supported ? 'AR доступен на этом устройстве.' : 'Для AR в браузере нужен Chrome на Android с поддержкой ARCore.';
  return `
    <div class="hub-top"><h1>AR</h1></div>
    <p class="note">${status}</p>
    <div class="group-title">Модели</div>
    <div class="group">
      ${rowBtn('ar-model', 'cube', 'amber', 'Поставить модель в комнате', 'Откройте файл или модель из библиотеки, затем — AR')}
      ${rowBtn('lib-catalog', 'grid', 'blue', 'Модель из каталога', '12 встроенных моделей — без интернета')}
    </div>
    <div class="group-title">Видео и надписи</div>
    <div class="group">
      ${rowBtn('hologram', 'holo', 'rose', 'Голограмма', 'Своё видео на зелёном фоне или встроенный пример')}
      ${rowBtn('cards', 'text', 'violet', 'AR-карточки', 'Текст, фото или видео на стене или столе')}
    </div>
    <div class="group-title">Фото</div>
    <div class="group">
      ${rowBtn('pick-media', 'pano', 'teal', 'Фото и видео 360°', 'Осмотритесь внутри панорамы')}
    </div>`;
}

async function renderSettings() {
  const theme = localStorage.getItem('orbita-theme') || 'system';
  const info = await lib.storageInfo();
  const prev = (bg, bar, dot) => `<div class="prev" style="background:${bg}"><i style="top:12px;background:${bar}"></i><i style="top:26px;right:30px;background:${dot}"></i><i style="top:62px;background:${bar}"></i><i style="top:74px;right:24px;background:${bar}"></i></div>`;
  const version = android?.version?.();
  return `
    <div class="hub-top"><h1>Настройки</h1></div>
    <div class="group-title">Оформление</div>
    <div class="group"><div class="themes">
      ${[['system', 'Как в системе', `<div class="prev" style="background:linear-gradient(90deg,#f3f4f7 50%,#0e1116 50%)"><i style="top:12px;background:#ffb547"></i><i style="top:62px;background:#888"></i></div>`],
         ['light', 'Светлая', prev('#f3f4f7', '#cfd4db', '#e8901a')],
         ['dark', 'Тёмная', prev('#0e1116', '#2b323d', '#ffb547')]].map(([k, l, p]) => `
        <button class="theme-opt ${k === theme ? 'on' : ''}" data-theme-opt="${k}">${p}<span>${l}</span><span class="dot"></span></button>`).join('')}
    </div></div>
    <div class="group-title">Просмотр</div>
    <div class="group" style="padding:4px 14px">
      <label class="switch">Сетка на полу по умолчанию <input type="checkbox" data-set="grid" ${localStorage.getItem('orbita-grid') !== '0' ? 'checked' : ''}></label>
      <label class="switch">Автоповорот при открытии <input type="checkbox" data-set="spin" ${localStorage.getItem('orbita-spin') === '1' ? 'checked' : ''}></label>
    </div>
    ${android?.getPicker ? `
    <div class="group-title">Файлы и проводник</div>
    <div class="group" style="padding:10px 14px">
      <div class="note" style="margin:0 0 8px">Чем выбирать файлы по кнопке «Выбрать файл»</div>
      <div class="seg" data-picker>
        ${[...(android.hasCX?.() ? [['cx', 'CX Проводник']] : []), ['ask', 'Спрашивать каждый раз'], ['system', 'Системный выбор']]
          .map(([k, l]) => `<button data-v="${k}" class="${android.getPicker() === k ? 'on' : ''}">${l}</button>`).join('')}
      </div>
      ${android.hasCX?.() ? '' : '<p class="note" style="margin:8px 0 0">CX Проводник не найден на телефоне — пункт «CX Проводник» появится, когда он установлен.</p>'}
      <p class="note" style="margin:8px 0 0">В CX Проводнике нажмите на 3D-файл → «Открыть с помощью» → «Орбита 3D». Сохранённое приложением лежит в папке «Download / Орбита 3D».</p>
    </div>
    <div class="group">${rowBtn('saved-folder', 'folder', 'amber', 'Открыть папку с сохранёнными', 'Download / Орбита 3D — в проводнике')}</div>` : ''}
    <div class="group-title">Хранилище</div>
    <div class="group">
      ${rowBtn('lib-files', 'folder', 'blue', 'Мои файлы', info ? `Занято ${lib.formatBytes(info.usage)}` : '')}
      ${rowBtn('clear-lib', 'trash', 'slate', 'Очистить «Мои файлы»', 'Удалить все сохранённые копии с устройства')}
    </div>
    <div class="group-title">О приложении</div>
    <div class="group">
      ${rowBtn('formats', 'info', 'teal', 'Поддерживаемые форматы', '14 форматов моделей, сканов и 360°')}
      ${rowBtn('update', 'download', 'green', 'Скачать последнюю версию', version ? `Установлена ${version}` : 'APK для Android на GitHub')}
    </div>
    <p class="note" style="text-align:center;margin-top:18px">Орбита 3D${version ? ` ${version}` : ''} · бесплатно, без рекламы и лимитов</p>
    <p class="note" style="text-align:center" id="install-note" ${installEvt ? '' : 'hidden'}><button class="link" data-h="install">Установить как приложение</button></p>`;
}

function bindHub() {
  hub.querySelectorAll('[data-h]').forEach((b) => b.onclick = () => hubAction(b.dataset.h));
  hub.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => openEntry(b.dataset.open));
  hub.querySelectorAll('[data-sample]').forEach((b) => b.onclick = () => openSample(b.dataset.sample));
  hub.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => { state.openToEdit = true; openEntry(b.dataset.edit).finally(() => { state.openToEdit = false; }); });
  hub.querySelectorAll('[data-libtab]').forEach((b) => b.onclick = () => { state.libTab = b.dataset.libtab; showHub('library'); });
  hub.querySelectorAll('[data-emenu]').forEach((b) => b.onclick = () => entryMenu(b.dataset.emenu));
  hub.querySelectorAll('[data-smenu]').forEach((b) => b.onclick = () => sampleMenu(b.dataset.smenu));
  hub.querySelectorAll('[data-picker] button').forEach((b) => b.onclick = () => {
    android?.setPicker?.(b.dataset.v);
    toast({ cx: 'Файлы будут выбираться в CX Проводнике', system: 'Файлы — через системный выбор', ask: 'При выборе файла появится список приложений' }[b.dataset.v], 3500);
    showHub('settings');
  });
  hub.querySelectorAll('[data-theme-opt]').forEach((b) => b.onclick = () => { setTheme(b.dataset.themeOpt); showHub('settings'); });
  hub.querySelectorAll('[data-set]').forEach((c) => c.onchange = () => {
    if (c.dataset.set === 'grid') { localStorage.setItem('orbita-grid', c.checked ? '1' : '0'); applyGridPref(); }
    if (c.dataset.set === 'spin') localStorage.setItem('orbita-spin', c.checked ? '1' : '0');
  });
  const q = hub.querySelector('[data-libq]');
  if (q) q.oninput = () => {
    state.libQuery = q.value;
    clearTimeout(q.t);
    q.t = setTimeout(async () => {
      const pos = q.selectionStart;
      await showHub('library');
      const n = hub.querySelector('[data-libq]'); n.focus(); n.setSelectionRange(pos, pos);
    }, 250);
  };
}

async function hubAction(a) {
  switch (a) {
    case 'pick': pickFiles(); break;
    case 'saved-folder': if (!android?.openSavedFolder?.()) toast('Папка: Download / Орбита 3D'); break;
    case 'ed-pick': state.openToEdit = true; pickFiles(); break;
    case 'ed-current': setScreen('viewer'); selectTab('parts'); break;
    case 'ed-sample': state.openToEdit = true; openSample('robot'); break;
    case 'pick-media': pickFiles('image/*,video/*'); break;
    case 'go-library': state.libTab = 'files'; showHub('library'); break;
    case 'lib-files': state.libTab = 'files'; showHub('library'); break;
    case 'lib-fav': state.libTab = 'fav'; showHub('library'); break;
    case 'lib-catalog': state.libTab = 'catalog'; showHub('library'); break;
    case 'pano-demo': openPano(demoPanorama(), 'Пример панорамы'); break;
    case 'hologram': showHologramPicker(); break;
    case 'cards': showCardEditor(); break;
    case 'formats': showFormats(); break;
    case 'install': if (installEvt) { installEvt.prompt(); await installEvt.userChoice; installEvt = null; showHub('settings'); } break;
    case 'update': window.open('https://github.com/Myrzabek049/Beta-11/releases/latest', '_blank'); break;
    case 'ar-model': {
      if (viewer.object && (state.kind === 'model' || state.kind === 'points')) { setScreen('viewer'); startAR(); break; }
      const recent = (await lib.listEntries().catch(() => [])).find((e) => e.kind === 'model');
      if (recent) { await openEntry(recent.id); selectTab('ar'); } else { toast('Сначала откройте 3D-модель'); pickFiles(); }
      break;
    }
    case 'clear-lib': confirmBox('Очистить «Мои файлы»?', 'Сохранённые копии удалятся с этого устройства. Сами исходные файлы останутся на месте.', 'Очистить', async () => {
      for (const e of await lib.listEntries()) await lib.deleteEntry(e.id);
      toast('«Мои файлы» очищены'); showHub('settings');
    }); break;
  }
}

async function openEntry(id) {
  const e = await lib.getEntry(id);
  if (!e) return;
  const files = lib.entryFiles(e);
  if (e.kind === 'pano' || e.kind === 'video360') await openPano(files[0], e.name, e.kind === 'video360');
  else await openFiles(files, { libraryId: e.id });
}

function actionSheet(title, rows) {
  modal(`<div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close>✕</button></div>
    <div class="group">${rows.map(([k, ic, color, t]) => `<button class="row-btn" data-row="${k}"><span class="ic ${color}">${ICON[ic]}</span><span class="grow"><div class="t">${t}</div></span></button>`).join('')}</div>`,
  (el, close) => el.querySelectorAll('[data-row]').forEach((b) => b.onclick = () => { close(); rows.find((r) => r[0] === b.dataset.row)[4](); }));
}

function confirmBox(title, text, okLabel, onOk) {
  modal(`<div class="modal-head"><h2>${esc(title)}</h2></div><p class="note">${esc(text)}</p>
    <div class="row" style="margin-top:12px"><button class="btn" data-close>Отмена</button><button class="btn primary" data-ok>${esc(okLabel)}</button></div>`,
  (el, close) => { el.querySelector('[data-ok]').onclick = () => { close(); onOk(); }; });
}

async function entryMenu(id) {
  const e = await lib.getEntry(id);
  if (!e) return;
  actionSheet(e.name, [
    ['open', 'cube', 'amber', 'Открыть', () => openEntry(id)],
    ['fav', 'star', 'amber', e.fav ? 'Убрать из избранного' : 'В избранное', async () => { await lib.updateEntry(id, { fav: !e.fav }); showHub(state.hub); }],
    ['rename', 'text', 'violet', 'Переименовать', () => renameEntry(e)],
    ['share', 'download', 'green', 'Сохранить копию файла', async () => { const f = lib.entryFiles(e)[0]; savedToast(await shareOrDownload(f, f.name)); }],
    ['del', 'trash', 'slate', 'Удалить с устройства', () => confirmBox('Удалить?', `«${e.name}» удалится из «Моих файлов».`, 'Удалить', async () => { await lib.deleteEntry(id); showHub(state.hub); })],
  ]);
}

function renameEntry(e) {
  modal(`<div class="modal-head"><h2>Переименовать</h2><button class="icon-btn" data-close>✕</button></div>
    <label class="field">Название<input data-name value="${esc(e.name)}"></label>
    <button class="btn primary wide" style="margin-top:12px" data-ok>Сохранить</button>`, (el, close) => {
    const inp = el.querySelector('[data-name]');
    inp.focus(); inp.select();
    el.querySelector('[data-ok]').onclick = async () => { const n = inp.value.trim(); if (!n) return; await lib.updateEntry(e.id, { name: n }); close(); showHub(state.hub); };
  });
}

function sampleMenu(id) {
  const x = SAMPLES.find((s) => s.id === id);
  const favs = sampleFavs();
  actionSheet(x.name, [
    ['open', 'cube', 'amber', 'Открыть', () => openSample(id)],
    ['fav', 'star', 'amber', favs.has(id) ? 'Убрать из избранного' : 'В избранное', () => { favs.has(id) ? favs.delete(id) : favs.add(id); saveSampleFavs(favs); showHub(state.hub); }],
  ]);
}

function showImportSheet() {
  modal(`<div class="modal-head"><h2>Открыть</h2><button class="icon-btn" data-close>✕</button></div>
    <div class="group-title">Модели</div>
    <div class="group">
      ${rowBtn('model', 'cube', 'blue', 'Открыть 3D-модель', 'GLB, glTF, FBX, OBJ + MTL, STL, DAE, 3MF')}
      ${rowBtn('scan', 'scan', 'violet', 'Открыть 3D-скан', 'Сплаты и облака точек: PLY, SPZ, SPLAT, PCD, LAS, XYZ, PTS')}
      ${rowBtn('catalog', 'grid', 'amber', 'Модель из каталога', 'Встроенные модели — без интернета')}
    </div>
    <div class="group-title">Фото</div>
    <div class="group">${rowBtn('media', 'pano', 'green', 'Фото и видео 360°', 'Осмотритесь внутри панорамы')}</div>
    <div class="group-title">Дополненная реальность</div>
    <div class="group">
      ${rowBtn('holo', 'holo', 'rose', 'Голограмма', 'Видео с телефона на зелёном фоне')}
      ${rowBtn('cards', 'text', 'violet', 'AR-карточки', 'Свой текст, фото или видео в комнате')}
    </div>
    <p class="note">Для OBJ выберите сразу .obj, .mtl и текстуры. Файлы открываются на устройстве и никуда не отправляются.</p>`,
  (el, close) => el.querySelectorAll('[data-h]').forEach((b) => b.onclick = () => {
    close();
    ({ model: () => pickFiles(), scan: () => pickFiles(), media: () => pickFiles('image/*,video/*'),
      catalog: () => { state.libTab = 'catalog'; showHub('library'); }, holo: showHologramPicker, cards: showCardEditor })[b.dataset.h]();
  }));
}

function setTheme(t) {
  localStorage.setItem('orbita-theme', t);
  document.documentElement.dataset.theme = t;
  const dark = t === 'dark' || (t === 'system' && !matchMedia('(prefers-color-scheme: light)').matches);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#0e1116' : '#f3f4f7';
}
setTheme(localStorage.getItem('orbita-theme') || 'system');

function applyGridPref() {
  viewer.gridForced = false;
  if (localStorage.getItem('orbita-grid') === '0' && viewer.lighting === 'gridstudio') viewer.setGrid(false);
}

// ---------- Панели над моделью ----------
function updateFav() {
  const b = $('[data-v="fav"]');
  const on = state.sampleId ? sampleFavs().has(state.sampleId) : false;
  b.classList.toggle('on', on);
  if (state.libraryId) lib.getEntry(state.libraryId).then((e) => b.classList.toggle('on', !!e?.fav));
}
function setLightButton() { $('[data-v="light"]').classList.toggle('on', viewer.lightDrag); }

document.querySelectorAll('[data-v]').forEach((b) => b.onclick = async () => {
  switch (b.dataset.v) {
    case 'back': showHub(state.hub); break;
    case 'reset': viewer.stand.rotation.y = 0; viewer.frame(); break;
    case 'fit': viewer.frame(); break;
    case 'light':
      viewer.setLightDrag(!viewer.lightDrag); setLightButton();
      hint(viewer.lightDrag ? 'Ведите пальцем — свет двигается за ним' : 'Снова вращается модель');
      if (state.tab === 'view') renderTab();
      break;
    case 'fav':
      if (state.sampleId) { const f = sampleFavs(); f.has(state.sampleId) ? f.delete(state.sampleId) : f.add(state.sampleId); saveSampleFavs(f); }
      else if (state.libraryId) { const e = await lib.getEntry(state.libraryId); await lib.updateEntry(state.libraryId, { fav: !e?.fav }); }
      else { toast('Эту модель нельзя добавить в избранное'); return; }
      updateFav();
      toast(b.classList.contains('on') ? 'Убрано из избранного' : 'Добавлено в избранное', 1500);
      break;
    case 'more': {
      const rows = [
        ['parts', 'cube', 'rose', 'Редактор: части, поза, лицо', () => selectTab('parts')],
        ['view', 'grid', 'amber', 'Внешний вид', () => selectTab('view')],
        ['measure', 'ruler', 'teal', 'Размеры и линейка', () => selectTab('measure')],
        ['print', 'cube', 'blue', '3D-печать', () => selectTab('print')],
        ['export', 'download', 'green', 'Снимок, видео, экспорт', () => selectTab('export')],
        ['ar', 'ar', 'violet', 'Открыть в AR', () => selectTab('ar')],
      ];
      if (state.kind === 'pano') rows.splice(0, rows.length, ['pano', 'pano', 'teal', 'Настройки панорамы', () => selectTab('pano')]);
      rows.push(['close', 'trash', 'slate', 'Закрыть', () => showHub(state.hub)]);
      actionSheet(state.name || 'Модель', rows);
      break;
    }
  }
});

// ---------- Установка, «Открыть с помощью», «Поделиться» ----------
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; const n = $('#install-note'); if (n) n.hidden = false; });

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
  if (app.dataset.screen === 'viewer' || app.dataset.screen === 'pano') { showHub(state.hub); return true; }
  if (app.dataset.screen !== 'home') { showHub('home'); return true; }
  return false;
};

if (!android && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
receiveShared();

showHub('home');
