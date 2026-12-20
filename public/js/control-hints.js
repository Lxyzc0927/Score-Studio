// 全页共用右上角的提示。用事件委托覆盖动态生成的混音行、曲目和段落刻度。
export function setupControlHints(box) {
  const label = box.querySelector("span");
  const shortcut = box.querySelector("kbd");
  const keyNames = { ArrowLeft: "←", ArrowRight: "→", Escape: "Esc" };
  let current = null;
  let dragging = false;

  function hide() {
    if (!current) return;
    current.removeAttribute("aria-describedby");
    current = null;
    box.hidden = true;
  }

  function show(element) {
    if (dragging || element === current) return;
    hide();
    if (!element?.dataset.hint) return;
    current = element;
    label.textContent = element.dataset.hint;
    const key = element.getAttribute("aria-keyshortcuts");
    shortcut.textContent = keyNames[key] || key || "";
    shortcut.hidden = !key;
    box.hidden = false;
    element.setAttribute("aria-describedby", box.id);
  }

  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "touch") show(e.target.closest("[data-hint]"));
  });
  document.addEventListener("pointerout", (e) => {
    if (current?.contains(e.target) && !current.contains(e.relatedTarget)) hide();
  });
  document.addEventListener("focusin", (e) => {
    if (e.target.matches(":focus-visible")) show(e.target.closest("[data-hint]"));
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("scroll", hide, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
  window.addEventListener("blur", hide);

  // 拖动期间沿用右上角提示，指针经过其他按钮时不覆盖当前谱面位置。
  return function showDragPosition(text) {
    hide();
    dragging = Boolean(text);
    if (dragging) label.textContent = text;
    shortcut.hidden = true;
    box.hidden = !dragging;
  };
}
