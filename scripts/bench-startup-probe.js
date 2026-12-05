// Embedded only in the disposable benchmark bundle, before the production modules.
(() => {
  const htmlMs = performance.now();
  const report = payload => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
    event: 'orbit-bench-result', payload,
  });
  let acceptedMs;
  let attempted = false;
  const character = 'x';
  const probe = new MutationObserver(() => {
    const field = document.querySelector('[data-workspace-surface][aria-hidden="false"] textarea.composer-field');
    if (!field || field.disabled || field.readOnly || !field.checkVisibility()) return;
    if (!attempted) {
      const box = field.getBoundingClientRect();
      if (!box.width || !box.height || document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== field) return;
      attempted = true;
      field.addEventListener('input', event => {
        if (event.inputType === 'insertText' && event.data === character && field.value === character) acceptedMs = performance.now();
      }, { once: true });
      field.focus({ preventScroll: true });
      // Exercise Chromium's text-editing path. No OS-level key or prompt is sent.
      if (document.activeElement !== field || field.value || !document.execCommand('insertText', false, character)) {
        probe.disconnect();
        void report({ error: 'Could not edit the empty chat composer' });
        return;
      }
    }
    const highlight = field.parentElement.querySelector('.composer-highlight');
    if (acceptedMs === undefined || field.value !== character || highlight?.textContent !== character) return;
    probe.disconnect();
    const commitMs = performance.now();
    const bootMs = performance.getEntriesByName('boot', 'mark')[0]?.startTime;
    void report({ originMs: performance.timeOrigin, htmlMs, bootMs, acceptedMs, commitMs });
  });
  probe.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
})();
