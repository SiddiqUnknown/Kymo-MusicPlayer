import { BUILD_NUMBER } from './buildNumber.js';

const LATEST_RELEASE_URL = 'https://api.github.com/repos/SiddiqUnknown/Kymo-MusicPlayer/releases/latest';
export function canCheckForUpdate() {
  return BUILD_NUMBER > 0 && typeof window !== 'undefined'
    && (Boolean(window.SiddtifyAndroidMedia) || /Android/i.test(navigator.userAgent));
}

/**
 * Looks for a newer APK on GitHub Releases (tag `build-<run number>`).
 * Resolves to { build, url } when one exists, otherwise null. Never throws:
 * being offline or rate-limited must not look like an app error.
 */
export async function checkForUpdate(signal) {
  if (!canCheckForUpdate()) return null;
  try {
    const res = await fetch(LATEST_RELEASE_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
      signal
    });
    if (!res.ok) return null;
    const release = await res.json();
    const build = Number(/^build-(\d+)$/.exec(release.tag_name || '')?.[1]);
    const apk = (release.assets || []).find((a) => /\.apk$/i.test(a.name));
    if (!build || build <= BUILD_NUMBER || !apk?.browser_download_url) return null;
    return { build, url: apk.browser_download_url };
  } catch {
    return null;
  }
}
