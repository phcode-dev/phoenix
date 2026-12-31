// Adapted viewer — no Tauri deps, images resolve via <base href>
import Prism from "prismjs";
Prism.manual = true;
import "../core/prism-languages.js";
import "../styles/syntax/prism-light.css";
import "../styles/syntax/prism-dark.css";
import morphdom from "morphdom";
import { on } from "../core/events.js";
import { getState } from "../core/state.js";
import { t } from "../core/i18n.js";

Prism.hooks.add("complete", ({ element }) => {
    const pre = element.parentElement;
    if (pre && pre.nodeName === "PRE") {
        pre.removeAttribute("tabindex");
        element.setAttribute("tabindex", "0");
    }
});

const devLog = import.meta.env.DEV ? console.log.bind(console, "[viewer]") : () => {};

function getContentEl() {
    return document.getElementById("viewer-content");
}

export function normalizeCodeLanguages(container) {
    let normalized = 0;
    container.querySelectorAll('pre > code[class*="language-"]').forEach((code) => {
        const pre = code.parentElement;
        if (!pre.hasAttribute("data-language")) {
            const match = code.className.match(/language-(\S+)/);
            if (match) {
                pre.setAttribute("data-language", match[1]);
                normalized++;
            }
        }
    });
    if (normalized > 0) {
        devLog("normalized", normalized, "code blocks missing data-language");
    }
}

export async function renderAfterHTML(container, parseResult) {
    normalizeCodeLanguages(container);

    if (parseResult?.has_mermaid) {
        const mermaidBlocks = container.querySelectorAll('pre[data-language="mermaid"]');
        devLog("has_mermaid, mermaid <pre> in DOM:", mermaidBlocks.length);
        try {
            const { renderMermaidBlocks } = await import("../core/mermaid-render.js");
            await renderMermaidBlocks(container);
        } catch (err) {
            console.error("[viewer] Failed to load mermaid renderer:", err);
        }
    }
    highlightCode();
}

export function initViewer() {
    // Use the #app-viewer for delegated click handling (works across cached DOMs)
    const appViewer = document.getElementById("app-viewer");

    on("file:rendered", async (parseResult) => {
        devLog("file:rendered, has_mermaid:", parseResult?.has_mermaid);
        const content = getContentEl();
        if (!content) return;

        // Save existing image nodes before DOM update. Replace each <img> with
        // a lightweight placeholder <span> so morphdom doesn't destroy the node.
        // After morphdom, swap saved images back in by matching src.
        const savedImgs = new Map();
        const placeholders = new Map();
        content.querySelectorAll("img").forEach(img => {
            if (img.src && !img.src.includes("uploading.svg")) {
                const placeholder = document.createElement("span");
                placeholder.dataset.savedImgSrc = img.src;
                img.replaceWith(placeholder);
                savedImgs.set(img.src, img);
                placeholders.set(img.src, placeholder);
            }
        });

        const newContent = document.createElement("div");
        newContent.innerHTML = parseResult.html;

        morphdom(content, newContent, { childrenOnly: true });

        // Restore saved image nodes — find new <img> by src and swap
        if (savedImgs.size > 0) {
            content.querySelectorAll("img").forEach(newImg => {
                const saved = savedImgs.get(newImg.src);
                if (saved) {
                    if (saved.alt !== newImg.alt) { saved.alt = newImg.alt; }
                    if (saved.title !== newImg.title) { saved.title = newImg.title; }
                    newImg.replaceWith(saved);
                    savedImgs.delete(newImg.src);
                }
            });
        }
        content.dir = "auto";

        wrapTables();
        await renderAfterHTML(content, parseResult);

        if (getState().editMode) {
            content.querySelectorAll('input[type="checkbox"][disabled]').forEach(cb => {
                cb.removeAttribute("disabled");
            });
        } else {
            addCopyButtons();
        }
    });

    // file:switched fires when a cached DOM is shown (no re-render needed)
    on("file:switched", () => {
        const content = getContentEl();
        if (!content) return;

        if (!getState().editMode) {
            addCopyButtons();
        }
    });

    // Intercept link clicks via delegation on the viewer container
    appViewer.addEventListener("click", (e) => {
        if (getState().editMode) return;

        const anchor = e.target.closest("a[href]");
        const content = getContentEl();
        if (!anchor || !content || !content.contains(anchor)) return;

        const href = anchor.getAttribute("href");
        if (!href) return;

        e.preventDefault();

        if (href.startsWith("#")) {
            const target = document.getElementById(href.slice(1));
            if (target) target.scrollIntoView({ behavior: "smooth" });
            return;
        }

        window.parent.postMessage({
            type: "MDVIEWR_EVENT",
            eventName: "embeddedIframeHrefClick",
            href: href
        }, "*");
    });

    on("file:closed", () => {
        const content = getContentEl();
        if (content) {
            content.style.display = "none";
            content.innerHTML = "";
        }
    });

    // Re-render mermaid diagrams on theme change
    on("state:theme", async () => {
        const content = getContentEl();
        if (!content) return;
        const diagrams = content.querySelectorAll(".mermaid-diagram[data-mermaid-source]");
        if (diagrams.length === 0) return;
        const { reRenderMermaidBlocks } = await import("../core/mermaid-render.js");
        await reRenderMermaidBlocks(content);
    });
}

function wrapTables() {
    document.querySelectorAll("#viewer-content > table").forEach((table) => {
        const wrapper = document.createElement("div");
        wrapper.className = "table-wrapper";
        table.parentNode.insertBefore(wrapper, table);
        wrapper.appendChild(table);
    });
}

export function highlightCode() {
    document.querySelectorAll('#viewer-content pre[data-language]:not([data-language="mermaid"])').forEach((pre) => {
        const lang = pre.getAttribute("data-language");
        if (!lang) return;
        const code = pre.querySelector("code");
        if (code && !code.className.includes(`language-${lang}`)) {
            code.className = `language-${lang}`;
        }
    });

    const blocks = document.querySelectorAll(
        '#viewer-content pre:not([data-language="mermaid"]) code[class*="language-"]:not(.language-mermaid)'
    );
    blocks.forEach((block) => {
        Prism.highlightElement(block);
    });

    // Disable spellcheck and autocomplete inside code blocks
    document.querySelectorAll("#viewer-content pre").forEach((pre) => {
        pre.spellcheck = false;
        pre.setAttribute("autocorrect", "off");
        pre.setAttribute("autocomplete", "off");
        pre.setAttribute("autocapitalize", "off");
    });

    // Note: per-line data-source-line spans inside code blocks are no longer
    // needed — line detection uses \n counting at click time instead.
}


function addCopyButtons() {
    const pres = document.querySelectorAll("#viewer-content pre");
    pres.forEach((pre) => {
        if (pre.querySelector(".code-copy-btn")) return;

        const btn = document.createElement("button");
        btn.className = "code-copy-btn";
        btn.textContent = t("viewer.copy");
        btn.setAttribute("aria-label", t("viewer.copy"));

        btn.addEventListener("click", async () => {
            const code = pre.querySelector("code");
            if (!code) return;

            try {
                await navigator.clipboard.writeText(code.textContent);
                btn.textContent = t("viewer.copied");
                btn.classList.add("copied");
                setTimeout(() => {
                    btn.textContent = t("viewer.copy");
                    btn.classList.remove("copied");
                }, 2000);
            } catch (e) {
                console.warn("Failed to copy:", e);
            }
        });

        pre.style.position = "relative";
        pre.appendChild(btn);
    });
}

