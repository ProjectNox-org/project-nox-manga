export const offlineReaderState = $state({ active: false });

export function setOfflineReaderActive(active = false) {
  offlineReaderState.active = Boolean(active);
}
