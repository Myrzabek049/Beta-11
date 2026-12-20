// Copies the three.js build and the add-ons the app uses into vendor/three,
// following relative imports so every dependency comes along.
// Usage: node tools/vendor.mjs <path-to-node_modules/three>
import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve(process.argv[2] || 'node_modules/three');
const out = path.resolve('vendor/three');
const entries = [
  'loaders/GLTFLoader.js', 'loaders/OBJLoader.js', 'loaders/MTLLoader.js', 'loaders/STLLoader.js',
  'loaders/FBXLoader.js', 'loaders/ColladaLoader.js', 'loaders/PLYLoader.js', 'loaders/PCDLoader.js',
  'loaders/XYZLoader.js', 'loaders/3MFLoader.js', 'loaders/DRACOLoader.js', 'loaders/KTX2Loader.js',
  'loaders/SPLATLoader.js', 'loaders/SPZLoader.js', 'loaders/GaussianSplatPLYLoader.js',
  'libs/meshopt_decoder.module.js',
  'controls/OrbitControls.js', 'controls/TransformControls.js', 'environments/RoomEnvironment.js',
  'effects/AnaglyphEffect.js', 'effects/StereoEffect.js',
  'exporters/GLTFExporter.js', 'exporters/STLExporter.js', 'exporters/OBJExporter.js',
  'utils/BufferGeometryUtils.js', 'utils/SkeletonUtils.js',
];
const seen = new Set();
function copy(rel) {
  if (seen.has(rel)) return;
  seen.add(rel);
  const from = path.join(src, 'examples/jsm', rel);
  const to = path.join(out, 'addons', rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const code = fs.readFileSync(from, 'utf8');
  fs.writeFileSync(to, code);
  for (const m of code.matchAll(/(?:import|export)[^'"]*?from\s*['"](\.[^'"]+)['"]/g)) {
    copy(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
  }
  for (const m of code.matchAll(/from\s*['"](three\/[^'"]+)['"]/g)) {
    console.warn('needs', m[1], 'in', rel);
  }
}
entries.forEach(copy);
fs.mkdirSync(path.join(out, 'build'), { recursive: true });
for (const f of ['three.module.js', 'three.core.js']) fs.copyFileSync(path.join(src, 'build', f), path.join(out, 'build', f));
// Draco and Basis decoders are loaded at runtime from these folders.
for (const d of ['libs/draco/gltf', 'libs/basis']) {
  fs.cpSync(path.join(src, 'examples/jsm', d), path.join(out, 'addons', d), { recursive: true });
}
fs.copyFileSync(path.join(src, 'LICENSE'), path.join(out, 'LICENSE'));
console.log('copied', seen.size, 'modules');
