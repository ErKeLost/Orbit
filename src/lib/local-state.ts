// Keep this window usable when WebView storage is full or disabled.
const unwritten = new Map<string, string | null>()

export function readLocalState(key: string): string | null {
  if (unwritten.has(key)) return unwritten.get(key) ?? null
  try { return localStorage.getItem(key) } catch { return null }
}

export function writeLocalState(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    unwritten.delete(key)
  } catch {
    unwritten.set(key, value)
  }
}
