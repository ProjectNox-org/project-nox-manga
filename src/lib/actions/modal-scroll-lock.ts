import type { Action } from 'svelte/action';

export interface ModalScrollLockOptions {
  /** Whether the lock/portal is active (defaults to true). */
  enabled?: boolean;
  /** Optional Escape-key close handler (omit for mandatory modals like AgeGateModal). */
  onClose?: () => void;
  /** Portal node to document.body while active (defaults to true). */
  portal?: boolean;
  /** Sync visualViewport height/offsetTop onto node for mobile keyboard clearance (defaults to true). */
  syncViewport?: boolean;
  /** Move focus into dialog on open without scrolling (defaults to true). */
  autoFocus?: boolean;
}

interface EscapeEntry {
  id: symbol;
  getHandler: () => (() => void) | undefined;
}

let activeLockCount = 0;
let savedHtmlOverflow = '';
let savedBodyOverflow = '';
let savedHtmlOverscroll = '';
let savedBodyOverscroll = '';

const escapeStack: EscapeEntry[] = [];
let keyListenerAttached = false;

function handleGlobalKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || escapeStack.length === 0) return;
  for (let i = escapeStack.length - 1; i >= 0; i--) {
    const handler = escapeStack[i].getHandler();
    if (handler) {
      e.preventDefault();
      e.stopPropagation();
      handler();
      return;
    }
  }
}

function retainScrollLock() {
  if (typeof document === 'undefined') return;
  if (activeLockCount === 0) {
    savedHtmlOverflow = document.documentElement.style.overflow;
    savedBodyOverflow = document.body.style.overflow;
    savedHtmlOverscroll = document.documentElement.style.overscrollBehavior;
    savedBodyOverscroll = document.body.style.overscrollBehavior;

    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overscrollBehavior = 'contain';
    document.body.style.overscrollBehavior = 'contain';
  }
  activeLockCount += 1;
}

function releaseScrollLock() {
  if (typeof document === 'undefined' || activeLockCount === 0) return;
  activeLockCount -= 1;
  if (activeLockCount === 0) {
    document.documentElement.style.overflow = savedHtmlOverflow;
    document.body.style.overflow = savedBodyOverflow;
    document.documentElement.style.overscrollBehavior = savedHtmlOverscroll;
    document.body.style.overscrollBehavior = savedBodyOverscroll;
  }
}

function pushEscapeEntry(entry: EscapeEntry) {
  escapeStack.push(entry);
  if (!keyListenerAttached && typeof window !== 'undefined') {
    window.addEventListener('keydown', handleGlobalKeydown, true);
    keyListenerAttached = true;
  }
}

function removeEscapeEntry(id: symbol) {
  const idx = escapeStack.findIndex((item) => item.id === id);
  if (idx !== -1) {
    escapeStack.splice(idx, 1);
  }
  if (escapeStack.length === 0 && keyListenerAttached && typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleGlobalKeydown, true);
    keyListenerAttached = false;
  }
}

export const modalScrollLock: Action<HTMLElement, ModalScrollLockOptions | undefined> = (
  node,
  initialOptions
) => {
  let options: ModalScrollLockOptions = initialOptions ?? {};
  let isActive = false;
  let didPortal = false;
  let prevNodeOverscroll = '';
  let prevNodeHeight = '';
  let prevNodeTop = '';
  let prevNodeBottom = '';
  let prevActiveElement: HTMLElement | null = null;
  let vvCleanup: (() => void) | null = null;
  const entryId = Symbol('modal-scroll-lock');

  const engage = () => {
    if (isActive || typeof window === 'undefined' || typeof document === 'undefined') return;
    isActive = true;

    prevActiveElement =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (options.portal !== false && node.parentElement !== document.body) {
      document.body.appendChild(node);
      didPortal = true;
    }

    prevNodeOverscroll = node.style.overscrollBehavior;
    node.style.overscrollBehavior = 'contain';

    retainScrollLock();
    pushEscapeEntry({
      id: entryId,
      getHandler: () => options.onClose
    });

    if (options.syncViewport !== false) {
      prevNodeHeight = node.style.height;
      prevNodeTop = node.style.top;
      prevNodeBottom = node.style.bottom;

      const syncViewport = () => {
        const vv = window.visualViewport;
        if (!vv) return;
        node.style.height = `${Math.round(vv.height)}px`;
        node.style.top = `${Math.round(vv.offsetTop)}px`;
        node.style.bottom = 'auto';
      };

      syncViewport();
      const vv = window.visualViewport;
      vv?.addEventListener('resize', syncViewport);
      vv?.addEventListener('scroll', syncViewport);
      vvCleanup = () => {
        vv?.removeEventListener('resize', syncViewport);
        vv?.removeEventListener('scroll', syncViewport);
        node.style.height = prevNodeHeight;
        node.style.top = prevNodeTop;
        node.style.bottom = prevNodeBottom;
      };
    }

    if (options.autoFocus !== false && !node.contains(document.activeElement)) {
      const dialogEl =
        (node.matches('[role="dialog"], dialog')
          ? node
          : node.querySelector<HTMLElement>('[role="dialog"], dialog')) ?? node;
      if (!dialogEl.hasAttribute('tabindex')) {
        dialogEl.setAttribute('tabindex', '-1');
      }
      queueMicrotask(() => {
        if (isActive && typeof dialogEl.focus === 'function') {
          try {
            dialogEl.focus({ preventScroll: true });
          } catch {
            // Ignore focus failures on detached elements
          }
        }
      });
    }
  };

  const disengage = (restoreDom = false) => {
    if (!isActive) return;
    isActive = false;

    vvCleanup?.();
    vvCleanup = null;

    removeEscapeEntry(entryId);
    releaseScrollLock();

    node.style.overscrollBehavior = prevNodeOverscroll;

    if (didPortal) {
      if (restoreDom) {
        // When disabled while mounted, leave cleanup to Svelte if unmounting,
        // or remove if still attached directly to body on destroy.
      }
      if (node.parentElement === document.body) {
        node.remove();
      }
      didPortal = false;
    }

    if (prevActiveElement && prevActiveElement.isConnected) {
      try {
        prevActiveElement.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
    prevActiveElement = null;
  };

  if (options.enabled !== false) {
    engage();
  }

  return {
    update(nextOptions) {
      options = nextOptions ?? {};
      const shouldBeActive = options.enabled !== false;
      if (shouldBeActive && !isActive) {
        engage();
      } else if (!shouldBeActive && isActive) {
        disengage(true);
      }
    },
    destroy() {
      disengage(false);
    }
  };
};
