// Copy buttons. They stay hidden without JS; the commands remain selectable text.
(() => {
  const status = document.getElementById('copy-status');

  const fallback = (text) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  };

  const copy = async (text) => {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return true; } catch {}
    }
    return fallback(text);
  };

  for (const btn of document.querySelectorAll('button[data-copy]')) {
    const label = btn.textContent;
    btn.hidden = false;
    btn.addEventListener('click', async () => {
      const ok = await copy(btn.dataset.copy);
      btn.textContent = ok ? 'Copied' : 'Select and copy';
      if (ok) btn.dataset.done = '';
      if (status) status.textContent = ok ? 'Copied to clipboard' : 'Copy failed. Select the text and copy it.';
      clearTimeout(btn._t);
      btn._t = setTimeout(() => { btn.textContent = label; delete btn.dataset.done; }, 1800);
    });
  }
})();
