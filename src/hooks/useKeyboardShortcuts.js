import { useEffect } from 'react';
import { audioPlayer } from '../services/audioPlayer';

const SEEK_STEP_SMALL = 5;
const SEEK_STEP_LARGE = 10;
const VOLUME_STEP = 0.05;

// Typing in a field, or having a modal open, means the keystroke belongs to
// that context. Space and the arrow keys are also the browser's page and
// range-input defaults, so they are only claimed when neither is the case.
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

const isTypingTarget = (target) => {
  if (!target) return false;
  if (target.isContentEditable) return true;
  return EDITABLE_TAGS.has(target.tagName);
};

// A focused button consumes Space itself - that is how it is activated. Claiming
// Space as well would play/pause on the way to choosing a playlist row or an
// add-menu entry, so both actions would run from one keystroke.
const isButtonTarget = (target) => target?.tagName === 'BUTTON' || target?.tagName === 'A';

/**
 * Global transport shortcuts. Returns nothing; it only binds a single document
 * listener for as long as the component is mounted and shortcuts are enabled.
 *
 * Space and '/' call preventDefault so the browser does not scroll the view or
 * re-activate the focused button behind the player's back.
 */
export function useKeyboardShortcuts({ enabled, searchInputRef }) {
  useEffect(() => {
    if (!enabled) return undefined;

    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;

      const transportKeyIsTaken = isButtonTarget(event.target);

      switch (event.key) {
        case ' ':
        case 'k':
          if (transportKeyIsTaken) return;
          event.preventDefault();
          audioPlayer.togglePlay();
          break;
        case 'ArrowLeft':
          event.preventDefault();
          audioPlayer.seek(audioPlayer.getCurrentTime() - SEEK_STEP_SMALL);
          break;
        case 'ArrowRight':
          event.preventDefault();
          audioPlayer.seek(audioPlayer.getCurrentTime() + SEEK_STEP_SMALL);
          break;
        case 'j':
          audioPlayer.seek(audioPlayer.getCurrentTime() - SEEK_STEP_LARGE);
          break;
        case 'l':
          audioPlayer.seek(audioPlayer.getCurrentTime() + SEEK_STEP_LARGE);
          break;
        case 'ArrowUp':
          event.preventDefault();
          audioPlayer.setVolume(audioPlayer.volume + VOLUME_STEP);
          break;
        case 'ArrowDown':
          event.preventDefault();
          audioPlayer.setVolume(audioPlayer.volume - VOLUME_STEP);
          break;
        case 'm':
          audioPlayer.toggleMute();
          break;
        case 's':
          audioPlayer.toggleShuffle();
          break;
        case 'r':
          audioPlayer.toggleRepeat();
          break;
        case '/':
          if (typeof window !== 'undefined' && typeof window.__siddtifyCloseNowPlaying === 'function') break;
          event.preventDefault();
          searchInputRef?.current?.focus();
          break;
        default:
          break;
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled, searchInputRef]);
}