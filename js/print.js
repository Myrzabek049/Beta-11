// Оценка 3D-печати по объёму и площади модели. Это приблизительный расчёт, а не слайсер.

export const MATERIALS = {
  PLA: { density: 1.24, price: 1800 },
  PETG: { density: 1.27, price: 1900 },
  ABS: { density: 1.04, price: 1800 },
  TPU: { density: 1.21, price: 3000 },
  ASA: { density: 1.07, price: 2300 },
  'Nylon': { density: 1.14, price: 4000 },
};

// Рабочая область популярных принтеров, мм (X × Y × Z).
export const PRINTERS = [
  ['Bambu Lab A1 mini', 180, 180, 180],
  ['Bambu Lab A1', 256, 256, 256],
  ['Bambu Lab P1S / X1C', 256, 256, 256],
  ['Bambu Lab H2D', 350, 320, 325],
  ['Prusa MINI+', 180, 180, 180],
  ['Prusa MK4S', 250, 210, 220],
  ['Prusa CORE One', 250, 220, 270],
  ['Creality Ender-3 V3', 220, 220, 250],
  ['Creality K1C', 220, 220, 250],
  ['Creality K1 Max', 300, 300, 300],
  ['Elegoo Neptune 4 Pro', 225, 225, 265],
  ['Anycubic Kobra 3', 250, 250, 260],
  ['Qidi Q1 Pro', 245, 245, 240],
  ['Voron 2.4 (350)', 350, 350, 340],
];

/**
 * @param {{volume:number, area:number}} m объём (мм³) и площадь (мм²)
 * @param {{material:string, infill:number, layer:number, walls:number, nozzle:number, diameter:number, pricePerKg:number, speed:number}} o
 */
export function estimatePrint(m, o) {
  const mat = MATERIALS[o.material] || MATERIALS.PLA;
  const shellThick = o.walls * o.nozzle * 1.05;               // стенки, мм
  const shell = Math.min(m.volume, m.area * shellThick);       // объём оболочки
  const inner = Math.max(0, m.volume - shell);
  const used = shell + inner * (o.infill / 100);               // мм³ пластика
  const grams = (used / 1000) * mat.density;
  const r = o.diameter / 2;
  const lengthM = used / (Math.PI * r * r) / 1000;
  // Объёмная подача: ширина линии × слой × скорость (мм³/с), с поправкой на разгоны и перемещения.
  const flow = o.nozzle * 1.1 * o.layer * o.speed * 0.55;
  const seconds = used / Math.max(flow, 0.1) + (m.height || 0) / o.layer * 1.5;
  const cost = (grams / 1000) * o.pricePerKg;
  return { used, grams, lengthM, seconds, cost };
}

/** Влезает ли модель (размеры в мм), с учётом поворота вокруг вертикальной оси. */
export function fitPrinters(dims) {
  const [x, y, z] = dims; // ширина, глубина, высота
  return PRINTERS.map(([name, px, py, pz]) => {
    const s1 = Math.min(px / x, py / y, pz / z);
    const s2 = Math.min(px / y, py / x, pz / z);
    const maxScale = Math.max(s1, s2);
    return { name, size: `${px}×${py}×${pz}`, fits: maxScale >= 1, maxScale };
  });
}

export function formatDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h === 0) return `${m} мин`;
  return `${h} ч ${m} мин`;
}
