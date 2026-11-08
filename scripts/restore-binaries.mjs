import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const srcDir = path.join(rootDir, 'node_modules/electron/dist');
const destDir = path.join(rootDir, 'release/win-unpacked');

console.log('Restoring missing Electron binaries to', destDir);

const files = fs.readdirSync(srcDir);
for (const file of files) {
  if (file === 'electron.exe' || file === 'version' || file === 'resources' || file === 'locales') {
    continue;
  }
  const srcPath = path.join(srcDir, file);
  const destPath = path.join(destDir, file);
  
  if (fs.statSync(srcPath).isFile()) {
    if (!fs.existsSync(destPath)) {
      console.log('Restoring:', file);
      fs.copyFileSync(srcPath, destPath);
    } else {
      console.log('Already exists:', file);
    }
  }
}

console.log('Binary restoration complete!');
