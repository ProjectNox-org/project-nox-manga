/**
 * Svelte action that portals an element directly to `document.body`
 * so popovers, toasts, and modals escape ancestor `overflow` / `z-index` stacking contexts.
 */
export function portalToBody(node: HTMLElement, enabled: boolean = true) {
  let placeholder: Comment | null = null;
  let mountedToBody = false;

  function moveToBody() {
    if (mountedToBody || typeof document === 'undefined' || !document.body) return;
    if (node.parentNode) {
      placeholder = document.createComment('nox-portal-anchor');
      node.parentNode.insertBefore(placeholder, node);
    }
    document.body.appendChild(node);
    mountedToBody = true;
  }

  function restoreFromBody() {
    if (!mountedToBody) return;
    if (placeholder?.parentNode) {
      placeholder.parentNode.insertBefore(node, placeholder);
      placeholder.remove();
    } else {
      node.remove();
    }
    placeholder = null;
    mountedToBody = false;
  }

  if (enabled) {
    moveToBody();
  }

  return {
    update(nextEnabled: boolean = true) {
      if (nextEnabled) {
        moveToBody();
      } else {
        restoreFromBody();
      }
    },
    destroy() {
      if (placeholder?.parentNode) {
        placeholder.remove();
      }
      placeholder = null;
      if (mountedToBody || (typeof document !== 'undefined' && node.parentNode === document.body)) {
        node.remove();
      }
      mountedToBody = false;
    }
  };
}
