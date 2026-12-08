import type { SearchEntry } from "@cf-blog/contracts";

interface IndexedEntry extends SearchEntry {
  haystack: string;
}

const input = document.querySelector<HTMLInputElement>("[data-search-input]");
const results = document.querySelector<HTMLElement>("[data-search-results]");
let indexPromise: Promise<IndexedEntry[]> | null = null;

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function loadIndex(): Promise<IndexedEntry[]> {
  indexPromise ??= fetch("/search-index.json")
    .then((response) => {
      if (!response.ok) throw new Error(`Search index failed: ${response.status}`);
      return response.json() as Promise<SearchEntry[]>;
    })
    .then((entries) =>
      entries.map((entry) => ({
        ...entry,
        haystack: [entry.title, entry.excerpt, ...entry.tags]
          .join(" ")
          .toLocaleLowerCase()
      }))
    )
    .catch((error) => {
      indexPromise = null;
      throw error;
    });
  return indexPromise;
}

input?.addEventListener("input", async () => {
  if (!input || !results) return;
  const query = input.value.trim().toLocaleLowerCase();
  if (!query) {
    results.innerHTML = '<p class="empty-state">输入关键词开始搜索。</p>';
    return;
  }

  let index: IndexedEntry[];
  try {
    index = await loadIndex();
  } catch {
    results.innerHTML = '<p class="empty-state">搜索索引加载失败，请稍后重试。</p>';
    return;
  }
  if (input.value.trim().toLocaleLowerCase() !== query) return;

  const matches = index
    .filter((entry) => entry.haystack.includes(query))
    .slice(0, 30);

  if (matches.length === 0) {
    results.innerHTML = '<p class="empty-state">没有找到匹配文章。</p>';
    return;
  }

  results.innerHTML = matches
    .map(
      (entry) =>
        `<a href="/posts/${encodeURIComponent(entry.slug)}"><strong>${escapeHtml(entry.title)}</strong><span>${escapeHtml(entry.excerpt)}</span></a>`
    )
    .join("");
});
