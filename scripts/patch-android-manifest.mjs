import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_MANIFEST_PATH = path.join(
  'src-tauri',
  'gen',
  'android',
  'app',
  'src',
  'main',
  'AndroidManifest.xml'
);

const REQUIRED_PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_WIFI_STATE',
  'android.permission.WAKE_LOCK',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.POST_NOTIFICATIONS'
];

const MEDIA_SERVICE_TAG =
  '<service android:name=".MediaPlaybackService" android:exported="false" android:stopWithTask="false" android:foregroundServiceType="mediaPlayback" />';

export function patchAndroidManifestXml(xml) {
  if (typeof xml !== 'string' || !xml.includes('<application') || !xml.includes('</application>')) {
    throw new Error('Invalid AndroidManifest.xml: missing <application> element');
  }

  let patched = xml;

  const missingPermissions = REQUIRED_PERMISSIONS.filter(
    (perm) => !patched.includes(`android:name="${perm}"`)
  );

  if (missingPermissions.length > 0) {
    const lines = missingPermissions
      .map((perm) => `    <uses-permission android:name="${perm}" />`)
      .join('\n');
    patched = patched.replace(/([ \t]*)<application\b/, `${lines}\n$1<application`);
  }

  patched = patched.replace(/<application\b([^>]*)>/, (fullTag, attrs) => {
    if (/android:usesCleartextTraffic\s*=/.test(attrs)) {
      return fullTag.replace(
        /android:usesCleartextTraffic\s*=\s*"[^"]*"/,
        'android:usesCleartextTraffic="true"'
      );
    }
    return `<application${attrs} android:usesCleartextTraffic="true">`;
  });

  if (!patched.includes('android:name=".MediaPlaybackService"')) {
    patched = patched.replace(
      /([ \t]*)<\/application>/,
      `$1    ${MEDIA_SERVICE_TAG}\n$1</application>`
    );
  }

  return patched;
}

function parseArgs(argv) {
  let manifestPath = DEFAULT_MANIFEST_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--manifest' && argv[i + 1]) {
      manifestPath = argv[i + 1];
      i += 1;
    }
  }
  return { manifestPath };
}

function main() {
  const { manifestPath } = parseArgs(process.argv.slice(2));
  const resolved = path.resolve(manifestPath);

  if (!fs.existsSync(resolved)) {
    console.error(`AndroidManifest.xml not found at: ${resolved}`);
    process.exit(1);
  }

  const original = fs.readFileSync(resolved, 'utf8');
  const updated = patchAndroidManifestXml(original);

  if (updated !== original) {
    fs.writeFileSync(resolved, updated, 'utf8');
    console.log(`Patched AndroidManifest.xml: ${resolved}`);
  } else {
    console.log(`AndroidManifest.xml already up to date: ${resolved}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
