import asar from '@electron/asar';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const asarPath = path.join(rootDir, 'release/win-unpacked/resources/app.asar');
const tempDir = path.join(rootDir, 'scratch/asar_temp');
const distBundle = path.join(rootDir, 'dist/bundle.js');
const distHtml = path.join(rootDir, 'dist/index.html');

if (!fs.existsSync(asarPath)) {
  console.log('[sync-app] No release/win-unpacked/resources/app.asar found. Skipping asar update.');
  process.exit(0);
}

if (!fs.existsSync(distBundle)) {
  console.error('[sync-app] Error: dist/bundle.js not found. Run npm run build:renderer first.');
  process.exit(1);
}

try {
  console.log('[sync-app] Extracting app.asar...');
  asar.extractAll(asarPath, tempDir);

  console.log('[sync-app] Copying updated bundle...');
  fs.copyFileSync(distBundle, path.join(tempDir, 'dist/bundle.js'));
  if (fs.existsSync(distHtml)) {
    fs.copyFileSync(distHtml, path.join(tempDir, 'dist/index.html'));
  }

  const cssPath = path.join(tempDir, 'src/styles/glassmorphism.css');
  if (fs.existsSync(cssPath)) {
    fs.copyFileSync(path.join(rootDir, 'src/styles/glassmorphism.css'), cssPath);
  }

  console.log('[sync-app] Repacking app.asar...');
  await asar.createPackage(tempDir, asarPath);

  // Ensure all Electron runtime DLLs and files are intact in win-unpacked
  const electronDist = path.join(rootDir, 'node_modules/electron/dist');
  const winUnpacked = path.join(rootDir, 'release/win-unpacked');
  if (fs.existsSync(electronDist) && fs.existsSync(winUnpacked)) {
    const binFiles = fs.readdirSync(electronDist);
    for (const f of binFiles) {
      if (f === 'electron.exe' || f === 'version' || f === 'resources' || f === 'locales') continue;
      const destF = path.join(winUnpacked, f);
      if (!fs.existsSync(destF)) {
        console.log(`[sync-app] Restoring missing runtime file: ${f}`);
        fs.copyFileSync(path.join(electronDist, f), destF);
      }
    }
  }

  console.log('[sync-app] SiddTify.exe package updated successfully!');
} finally {
  if (fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
