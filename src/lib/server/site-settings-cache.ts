// Cache do layout para as configurações públicas (TTL de 5 min em +layout.server.ts).
export const siteSettingsCache = { timestamp: 0, config: {} as Record<string, string> };

// shortcut: invalida só esta instância; outras instâncias seguem o TTL de 5 min
export function invalidateSiteSettings() {
  siteSettingsCache.timestamp = 0;
}
