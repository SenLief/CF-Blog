const article = document.querySelector<HTMLElement>("[data-article]");
const toc = document.querySelector<HTMLElement>("[data-toc]");
const sidebar = document.querySelector<HTMLElement>("[data-article-sidebar]");

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

if (article && toc) {
  const headings = [...article.querySelectorAll<HTMLElement>("h2, h3")];
  if (headings.length > 1) {
    if (sidebar) sidebar.hidden = false;
    toc.hidden = false;
    toc.innerHTML = `<strong>目录</strong><ol>${headings
      .map(
        (heading) =>
          `<li class="${heading.tagName === "H3" ? "nested" : ""}"><a href="#${encodeURIComponent(heading.id)}" data-heading-id="${escapeHtml(heading.id)}">${escapeHtml(heading.textContent ?? "")}</a></li>`
      )
      .join("")}</ol>`;

    const links = [...toc.querySelectorAll<HTMLAnchorElement>("a[data-heading-id]")];
    const setActiveHeading = () => {
      const marker = Math.min(180, window.innerHeight * 0.22);
      let activeHeading = headings[0];
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= marker) {
          activeHeading = heading;
        } else {
          break;
        }
      }
      if (!activeHeading) return;
      for (const link of links) {
        const isActive = link.dataset.headingId === activeHeading.id;
        if (isActive) {
          link.setAttribute("aria-current", "location");
        } else {
          link.removeAttribute("aria-current");
        }
      }
    };

    let updateQueued = false;
    const queueActiveHeadingUpdate = () => {
      if (updateQueued) return;
      updateQueued = true;
      requestAnimationFrame(() => {
        setActiveHeading();
        updateQueued = false;
      });
    };

    setActiveHeading();
    addEventListener("scroll", queueActiveHeadingUpdate, { passive: true });
    addEventListener("resize", queueActiveHeadingUpdate);
  }
}

document.querySelectorAll<HTMLElement>(".prose pre").forEach((pre) => {
  const code = pre.querySelector("code");
  pre.insertAdjacentHTML(
    "beforeend",
    '<button class="copy-code" type="button">复制</button>'
  );
  const button = pre.querySelector<HTMLButtonElement>(".copy-code");
  button?.addEventListener("click", async () => {
    const text = code
      ? (code.textContent ?? "")
      : Array.from(pre.childNodes)
          .filter((node) => node !== button)
          .map((node) => node.textContent ?? "")
          .join("");
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
    window.setTimeout(() => {
      button.textContent = "复制";
    }, 1200);
  });
});
