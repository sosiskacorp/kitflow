import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outDir = path.join(root, 'public', 'ocr');
const langDir = path.join(outDir, 'lang');
const coreDir = path.join(outDir, 'core');

fs.mkdirSync(langDir, { recursive: true });
fs.mkdirSync(coreDir, { recursive: true });

function copyIfExists(src, dst) {
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dst);
    return true;
  }
  return false;
}

// 1. Copy Tesseract.js worker script
const workerSrc = path.join(root, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js');
const workerOk = copyIfExists(workerSrc, path.join(outDir, 'worker.min.js'));

// 2. Copy Tesseract WASM core files (no CDN calls at runtime)
const coreSrcDir = path.join(root, 'node_modules', 'tesseract.js-core');
let coreCount = 0;
if (fs.existsSync(coreSrcDir)) {
  for (const name of fs.readdirSync(coreSrcDir)) {
    if (name.startsWith('tesseract-core') && (name.endsWith('.wasm') || name.endsWith('.js'))) {
      copyIfExists(path.join(coreSrcDir, name), path.join(coreDir, name));
      coreCount += 1;
    }
  }
}

// 3. Copy local rus + eng traineddata.gz language packs (best/fast)
const langPackages = [
  { pkg: '@tesseract.js-data/rus', file: 'rus.traineddata.gz' },
  { pkg: '@tesseract.js-data/eng', file: 'eng.traineddata.gz' },
];
let langCount = 0;
for (const { pkg, file } of langPackages) {
  const pkgRoot = path.join(root, 'node_modules', ...pkg.split('/'));
  const candidates = [
    path.join(pkgRoot, '4.0.0_fast', file),
    path.join(pkgRoot, '4.0.0_best_int', file),
    path.join(pkgRoot, '4.0.0', file),
    path.join(pkgRoot, file),
  ];
  for (const c of candidates) {
    if (copyIfExists(c, path.join(langDir, file))) {
      langCount += 1;
      break;
    }
  }
}

console.log(`[ocr:assets] worker=${workerOk ? 'ok' : 'missing'}, coreFiles=${coreCount}, langPacks=${langCount}`);
