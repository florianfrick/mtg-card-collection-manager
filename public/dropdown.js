// Lightweight anchored dropdown for <select> elements.
//
// The native <select> stays in the DOM (hidden), so existing code keeps reading
// `.value` and listening for 'change'. Tapping the styled button opens a list
// right under the control instead of the WebView's full-screen dialog picker.
const openDropdowns = new Set();

function closeAll(except) {
  for (const dd of [...openDropdowns]) if (dd !== except) dd.close();
}

/** Replace a native <select> with a styled dropdown. Returns the controller. */
export function enhanceSelect(select) {
  if (!select) return null;
  if (select._dd) return select._dd;
  select.hidden = true;

  const wrap = document.createElement('span');
  wrap.className = 'dd';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dd-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<span class="dd-val"></span><span class="dd-caret" aria-hidden="true">▾</span>';

  const menu = document.createElement('span');
  menu.className = 'dd-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;

  const valEl = btn.querySelector('.dd-val');
  let items = [];

  function sync() {
    const cur = select.options[select.selectedIndex];
    valEl.textContent = cur ? cur.textContent : '';
    for (const it of items) {
      const on = it.dataset.value === select.value;
      it.classList.toggle('sel', on);
      it.setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }

  function rebuild() {
    menu.innerHTML = '';
    items = [...select.options].map((o) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'dd-opt';
      b.dataset.value = o.value;
      b.textContent = o.textContent;
      b.setAttribute('role', 'option');
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const changed = select.value !== o.value;
        select.value = o.value;
        sync();
        ctrl.close();
        if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      menu.appendChild(b);
      return b;
    });
    sync();
  }

  const ctrl = {
    wrap,
    btn,
    menu,
    sync,
    rebuild,
    close() {
      menu.hidden = true;
      wrap.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      openDropdowns.delete(ctrl);
    },
  };

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const willOpen = menu.hidden;
    closeAll(ctrl);
    if (!willOpen) return;
    rebuild(); // options may have been rebuilt (e.g. the set filter)
    menu.hidden = false;
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    openDropdowns.add(ctrl);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ctrl.close();
      btn.focus();
    }
  });
  select.addEventListener('change', sync);
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !wrap.contains(e.target)) ctrl.close();
  }, true);

  wrap.append(btn, menu);
  select.insertAdjacentElement('afterend', wrap);
  select._dd = ctrl;
  rebuild();
  return ctrl;
}
