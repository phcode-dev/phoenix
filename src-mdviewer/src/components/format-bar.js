import {
  createIcons,
  Bold,
  Italic,
  Strikethrough,
  Underline,
  Code,
  Link,
  Ellipsis,
} from "lucide";
import { on, emit } from "../core/events.js";
import { getSelectionRect } from "./editor.js";
import { t, tp } from "../core/i18n.js";
import { getState } from "../core/state.js";
import askAISparkles from "../../../src/styles/images/ai-sparkles.svg?raw";

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? "\u2318" : "Ctrl";

let bar = null;
let moreBtn = null;
let moreMenu = null;
let contentEl = null;
let rafId = null;
let linkMode = false;
let savedRange = null;
let shownRange = null;
let askAIEnabled = false;
let initialized = false;

on("ai:enabled", enabled => {
    askAIEnabled = enabled;
    initFormatBar(document.getElementById("viewer-content"));
    buildBar();
    updatePosition();
});
on("state:editMode", () => {
    if (initialized) { hide(); buildBar(); }
});
on("ai:selection-unavailable", () => {
    const button = document.getElementById("fb-ask-ai");
    if (button) {
        setAskAILabel(button, t("format.selection_unavailable"));
        updatePosition();
    }
});

const buttons = [
  { id: "fb-bold", icon: "bold", command: "bold", tooltipKey: "format.bold", stateKey: "bold" },
  { id: "fb-italic", icon: "italic", command: "italic", tooltipKey: "format.italic", stateKey: "italic" },
  { id: "fb-strike", icon: "strikethrough", command: "strikethrough", tooltipKey: "format.strikethrough", stateKey: "strikethrough", foldable: true },
  { id: "fb-underline", icon: "underline", command: "underline", tooltipKey: "format.underline", stateKey: "underline", foldable: true },
  null, // divider
  { id: "fb-code", icon: "code", command: "code", tooltipKey: "format.code", stateKey: "isCode", foldable: true },
  { id: "fb-link", icon: "link", command: "createLink", tooltipKey: "format.link", stateKey: "isLink" },
];
const foldableButtons = buttons.filter(btn => btn?.foldable);

function buildBar() {
  bar = document.getElementById("format-bar");
  if (!bar) return;
  bar.classList.remove("compact", "folded");

  const editMode = getState().editMode;
  let html = '<div class="format-bar-buttons">';
  if (editMode) {
    for (const btn of buttons) {
      if (btn === null) {
        html += '<div class="toolbar-divider"></div>';
      } else {
        const tooltip = tp(btn.tooltipKey, { mod });
        const label = btn.foldable ? `<span class="format-btn-label">${tooltip}</span>` : "";
        const button = `<button class="toolbar-btn format-btn" id="${btn.id}" data-tooltip="${tooltip}" aria-pressed="false" tabindex="-1"><i data-lucide="${btn.icon}"></i>${label}</button>`;
        html += btn.foldable ? `<span class="format-bar-slot">${button}</span>` : button;
      }
    }
    const moreLabel = t("format.more_formatting");
    html += `<button class="toolbar-btn format-more-btn" id="fb-more" data-tooltip="${moreLabel}" aria-label="${moreLabel}" aria-haspopup="menu" aria-expanded="false" aria-controls="fb-more-menu" tabindex="-1"><i data-lucide="ellipsis"></i></button>`;
  }
  if (askAIEnabled) {
      html += '<button class="toolbar-btn format-ask-ai" id="fb-ask-ai" tabindex="-1"></button>';
  }
  html += "</div>";
  if (editMode) {
    html += '<div class="format-bar-menu" id="fb-more-menu" role="menu" aria-labelledby="fb-more"></div>';
  }

  // Link input (hidden by default)
  html += `<div class="format-bar-link-input" id="fb-link-input" style="display:none">
    <input type="text" id="fb-link-url" placeholder="${t("link.url_placeholder")}" aria-label="${t("link.url")}" />
    <button class="toolbar-btn format-bar-cancel-btn" id="fb-link-cancel" aria-label="${t("link.cancel")}">&times;</button>
  </div>`;

  bar.innerHTML = html;
  moreBtn = document.getElementById("fb-more");
  moreMenu = document.getElementById("fb-more-menu");

  const askAI = document.getElementById("fb-ask-ai");
  if (askAI) {
      askAI.innerHTML = askAISparkles + '<span class="format-ask-ai-label"></span>';
      setAskAILabel(askAI, t("format.ask_ai"));
      askAI.addEventListener("mousedown", event => event.preventDefault());
      askAI.addEventListener("click", () => {
          const rect = askAI.getBoundingClientRect();
          emit("ai:attach-selection", {rect: {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}});
      });
  }

  createIcons({
    icons: { Bold, Italic, Strikethrough, Underline, Code, Link, Ellipsis },
    attrs: { class: "" },
  });
  bar.querySelectorAll("svg[data-lucide]").forEach(svg => svg.removeAttribute("data-lucide"));

  // Button click handlers
  for (const btn of buttons) {
    if (btn === null) continue;
    const el = document.getElementById(btn.id);
    if (!el) continue;
    el.addEventListener("mousedown", (e) => {
      e.preventDefault(); // keep selection
      runButton(btn);
    });
  }

  if (moreBtn) {
    moreBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (isMenuOpen()) {
        closeMenu();
      } else {
        openMenu();
      }
    });
    moreMenu.addEventListener("keydown", onMenuKeydown);
    moreMenu.addEventListener("focusout", (e) => {
      if (!moreMenu.contains(e.relatedTarget)) closeMenu();
    });
  }

  // Link input handlers
  const linkInput = document.getElementById("fb-link-url");
  if (linkInput) {
    linkInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const url = linkInput.value.trim();
        if (url) {
          restoreSelection();
          emit("action:format", { command: "createLink", value: url });
        }
        exitLinkMode();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        exitLinkMode();
        contentEl?.focus({ preventScroll: true });
      }
    });
  }

  // Cancel button in link input
  const cancelBtn = document.getElementById("fb-link-cancel");
  if (cancelBtn) {
    cancelBtn.addEventListener("mousedown", (e) => e.preventDefault());
    cancelBtn.addEventListener("click", () => {
      exitLinkMode();
      contentEl?.focus({ preventScroll: true });
    });
  }
}

function setAskAILabel(button, text) {
  button.querySelector(".format-ask-ai-label").textContent = text;
  button.setAttribute("aria-label", text);
  button.setAttribute("data-tooltip", text);
}

function runButton(btn) {
  closeMenu();
  restoreShownSelection();
  if (btn.command === "createLink") {
    enterLinkMode();
  } else {
    emit("action:format", { command: btn.command });
  }
}

/**
 * WebKit drops the text selection when a toolbar button takes keyboard focus, so a command
 * run from the keyboard would land on a bare caret. Bring back the selection the bar was shown for.
 */
function restoreShownSelection() {
  const sel = window.getSelection();
  if (!shownRange || !sel || (sel.rangeCount && !sel.isCollapsed)) return;
  sel.removeAllRanges();
  sel.addRange(shownRange);
}

function visibleBarButtons() {
  return Array.from(bar.querySelectorAll(".format-bar-buttons button")).filter(button => button.offsetParent);
}

function onBarKeydown(e) {
  if (e.key === "Escape") {
    hide();
    contentEl?.focus({ preventScroll: true });
    return;
  }
  if (e.target === moreBtn && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")) {
    e.preventDefault();
    openMenu();
    moreMenu.firstElementChild.focus();
    return;
  }
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const focusable = visibleBarButtons();
  const idx = focusable.indexOf(document.activeElement);
  if (idx === -1) return;
  e.preventDefault();
  const next = e.key === "ArrowRight"
    ? focusable[(idx + 1) % focusable.length]
    : focusable[(idx - 1 + focusable.length) % focusable.length];
  next.focus();
}

function onMenuKeydown(e) {
  const items = Array.from(moreMenu.children);
  const idx = items.indexOf(document.activeElement);
  if (idx === -1) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : items.length - 1;
    items[(idx + step) % items.length].focus();
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    runButton(foldableButtons.find(btn => btn.id === items[idx].id));
  }
}

function closeMenuOnEscapeBeforePhoenix(e) {
  if (e.key !== "Escape" || !isMenuOpen()) return;
  e.preventDefault();
  e.stopPropagation();
  const focusWasInMenu = moreMenu.contains(document.activeElement);
  closeMenu();
  if (focusWasInMenu) moreBtn.focus();
}

function isMenuOpen() {
  return !!moreMenu?.classList.contains("open");
}

function openMenu() {
  moreMenu.classList.add("open");
  moreBtn.setAttribute("aria-expanded", "true");
  placeMenu();
}

function closeMenu() {
  if (!isMenuOpen()) return;
  moreMenu.classList.remove("open");
  moreBtn.setAttribute("aria-expanded", "false");
}

function placeMenu() {
  const barRect = bar.getBoundingClientRect();
  const menuW = moreMenu.offsetWidth;
  const menuH = moreMenu.offsetHeight;
  const left = Math.max(4, Math.min(moreBtn.getBoundingClientRect().left, window.innerWidth - menuW - 4));
  let top = barRect.bottom + 4;
  if (top + menuH > window.innerHeight - 4) {
    top = Math.max(4, barRect.top - menuH - 4);
  }
  moreMenu.style.left = left - barRect.left - bar.clientLeft + "px";
  moreMenu.style.top = top - barRect.top - bar.clientTop + "px";
}

function fitToViewport() {
  const room = window.innerWidth - 8;
  setLayout(false, false);
  if (bar.offsetWidth <= room) return;
  setLayout(true, false);
  if (bar.offsetWidth <= room) return;
  setLayout(true, true);
}

function setLayout(compact, folded) {
  bar.classList.toggle("compact", compact);
  bar.classList.toggle("folded", folded);
  if (!moreMenu || folded === (moreMenu.childElementCount > 0)) return;
  const slots = bar.querySelectorAll(".format-bar-slot");
  foldableButtons.forEach((btn, i) => {
    const el = document.getElementById(btn.id);
    if (folded) {
      el.setAttribute("role", "menuitemcheckbox");
      moreMenu.append(el);
    } else {
      el.removeAttribute("role");
      slots[i].append(el);
    }
    setActive(el, el.classList.contains("active"));
  });
}

function setActive(el, active) {
  const inMenu = el.getAttribute("role") === "menuitemcheckbox";
  el.classList.toggle("active", active);
  el.removeAttribute(inMenu ? "aria-pressed" : "aria-checked");
  el.setAttribute(inMenu ? "aria-checked" : "aria-pressed", String(active));
}

function keepInViewport() {
  const maxLeft = window.innerWidth - bar.offsetWidth - 4;
  bar.style.left = Math.max(4, Math.min(parseFloat(bar.style.left), maxLeft)) + "px";
}

function onWindowResize() {
  if (!isVisible()) return;
  closeMenu();
  if (linkMode) {
    keepInViewport();
  } else {
    updatePosition();
  }
}

function enterLinkMode() {
  linkMode = true;
  saveSelection();
  bar.classList.add("link-mode");
  const btns = bar.querySelector(".format-bar-buttons");
  const linkInputWrap = document.getElementById("fb-link-input");
  const linkInput = document.getElementById("fb-link-url");
  if (btns) btns.style.display = "none";
  if (linkInputWrap) linkInputWrap.style.display = "flex";
  keepInViewport();
  if (linkInput) {
    linkInput.value = "";
    linkInput.focus();
  }
}

function exitLinkMode() {
  linkMode = false;
  bar.classList.remove("link-mode");
  const btns = bar.querySelector(".format-bar-buttons");
  const linkInputWrap = document.getElementById("fb-link-input");
  if (btns) btns.style.display = "";
  if (linkInputWrap) linkInputWrap.style.display = "none";
}

function saveSelection() {
  const sel = window.getSelection();
  if (sel.rangeCount > 0) {
    savedRange = sel.getRangeAt(0).cloneRange();
  }
}

function restoreSelection() {
  if (!savedRange) return;
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(savedRange);
  savedRange = null;
}

function onDocumentMousedown(e) {
  if (!bar) return;
  if (isMenuOpen() && !moreMenu.contains(e.target) && !moreBtn.contains(e.target)) closeMenu();
  if (!linkMode) return;
  if (bar.contains(e.target)) return;
  exitLinkMode();
  contentEl?.focus({ preventScroll: true });
}

function show(rect) {
  if (!bar) return;
  // A selection scrolled out of the preview has no place to hang the bar on.
  if (rect.bottom < 0 || rect.top > window.innerHeight) {
    hide();
    return;
  }
  const sel = window.getSelection();
  shownRange = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  if (!isMenuOpen()) fitToViewport();
  const barW = bar.offsetWidth || 200;
  const barH = bar.offsetHeight || 36;
  let left = rect.left + rect.width / 2 - barW / 2;
  let top = rect.top - barH - 8;

  // Flip below if too close to top
  if (top < 4) {
    top = rect.bottom + 8;
  }
  // A selection taller than the preview keeps the bar at the bottom edge rather than off screen.
  top = Math.max(4, Math.min(top, window.innerHeight - barH - 4));
  // Clamp horizontal
  left = Math.max(4, Math.min(left, window.innerWidth - barW - 4));

  bar.style.left = left + "px";
  bar.style.top = top + "px";
  bar.classList.add("visible");
}

function hide() {
  if (!bar) return;
  closeMenu();
  shownRange = null;
  bar.classList.remove("visible");
  if (linkMode) exitLinkMode();
}

function isVisible() {
  return bar && bar.classList.contains("visible");
}

function updatePosition() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(() => {
    rafId = null;
    contentEl = document.getElementById("viewer-content");
    if (!getState().editMode && !askAIEnabled) { hide(); return; }
    if (document.querySelector(".toolbar-dropdown.open, #context-menu.open, #table-context-menu.open")) {
      hide();
      return;
    }
    if (linkMode) return; // don't reposition while editing link
    // The bar has keyboard focus: the selection it was shown for stays the target, even where
    // focusing a button cleared it, so leave the bar in place until the user is done with it.
    if (isVisible() && bar.contains(document.activeElement)) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      hide();
      return;
    }
    // Check selection is inside contentEl
    if (!contentEl || !contentEl.contains(sel.anchorNode)) {
      hide();
      return;
    }
    // Skip if slash menu is open
    const slashMenu = document.getElementById("slash-menu");
    if (slashMenu && slashMenu.classList.contains("visible")) {
      hide();
      return;
    }
    // Skip if lang picker is visible
    const langPicker = document.getElementById("lang-picker");
    if (langPicker && langPicker.classList.contains("visible")) {
      hide();
      return;
    }
    // Skip if selection is inside a code block — formatting doesn't apply
    const anchorEl = sel.anchorNode.nodeType === Node.ELEMENT_NODE
      ? sel.anchorNode : sel.anchorNode.parentElement;
    const inCode = !!(anchorEl && anchorEl.closest("pre"));
    bar.classList.toggle("ai-code-selection", inCode);
    if (inCode && !askAIEnabled) {
      hide();
      return;
    }
    // Require some meaningful selection length
    const text = sel.toString();
    if (text.length < 2) {
      hide();
      return;
    }
    const rect = getSelectionRect();
    if (!rect) {
      hide();
      return;
    }
    show(rect);
  });
}

function onSelectionState(state) {
  if (!bar) return;
  for (const btn of buttons) {
    if (btn === null) continue;
    const el = document.getElementById(btn.id);
    if (!el) continue;
    setActive(el, !!state[btn.stateKey]);
  }
  // Disable bold in headings (headings are already bold)
  const boldBtn = document.getElementById("fb-bold");
  if (boldBtn) {
    boldBtn.style.opacity = state.inHeading ? "0.3" : "";
    boldBtn.style.pointerEvents = state.inHeading ? "none" : "";
  }
}

export function initFormatBar(editorEl) {
  contentEl = editorEl;
  if (initialized) { buildBar(); return; }
  initialized = true;
  buildBar();

  bar?.addEventListener("keydown", onBarKeydown);
  document.addEventListener("selectionchange", updatePosition);
  document.addEventListener("mousedown", onDocumentMousedown);
  // Fallback for WebKitGTK
  document.addEventListener("mouseup", updatePosition);
  document.addEventListener("keyup", updatePosition);
  document.addEventListener("mousedown", updatePosition, true);
  document.addEventListener("contextmenu", updatePosition, true);
  window.addEventListener("keydown", closeMenuOnEscapeBeforePhoenix, true);
  window.addEventListener("resize", onWindowResize);
  // Dismiss on scroll
  const appViewer = document.getElementById("app-viewer");
  if (appViewer) {
    appViewer.addEventListener("scroll", hide);
  }
  on("editor:selection-state", onSelectionState);

  on("state:locale", () => {
    buildBar();
  });
}

export function destroyFormatBar() {
  initialized = false;
  hide();
  bar?.removeEventListener("keydown", onBarKeydown);
  document.removeEventListener("selectionchange", updatePosition);
  document.removeEventListener("mousedown", onDocumentMousedown);
  document.removeEventListener("mouseup", updatePosition);
  document.removeEventListener("keyup", updatePosition);
  document.removeEventListener("mousedown", updatePosition, true);
  document.removeEventListener("contextmenu", updatePosition, true);
  window.removeEventListener("keydown", closeMenuOnEscapeBeforePhoenix, true);
  window.removeEventListener("resize", onWindowResize);
  if (bar) bar.innerHTML = "";
  contentEl = null;
  linkMode = false;
  savedRange = null;
}

export function focusFormatBar() {
  if (!bar || !isVisible()) return false;
  const first = visibleBarButtons()[0];
  if (first) { first.focus(); return true; }
  return false;
}
