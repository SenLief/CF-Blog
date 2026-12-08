import type { Memo } from "@cf-blog/contracts";
import {
  memoTextWithoutTags,
  openStreetMapLocationUrl
} from "@cf-blog/contracts";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  MemoComposer,
  type MemoComposerValue
} from "../components/memo/MemoComposer";
import { MemoAttachments } from "../components/memo/MemoMedia";
import { api } from "../api";

const memoDateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit"
});

function formatMemoDate(value: string): string {
  return memoDateFormatter.format(new Date(value));
}

function closeActionMenu(event: React.MouseEvent<HTMLButtonElement>) {
  event.currentTarget.closest("details")?.removeAttribute("open");
}

export function MemosPage() {
  const [memos, setMemos] = useState<Memo[]>([]);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [editingMemo, setEditingMemo] = useState<Memo | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void api
        .listMemos({
          status: status || undefined,
          query: query.trim() || undefined,
          tag: tagFilter || undefined
        })
        .then((items) => {
          if (!active) return;
          setMemos(items);
          setError("");
        })
        .catch((reason: unknown) => {
          if (active) {
            setError(reason instanceof Error ? reason.message : "碎念加载失败");
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 160);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, refreshKey, status, tagFilter]);

  const createMemo = async (value: MemoComposerValue) => {
    setError("");
    setNotice("");
    await api.createMemo(value);
    setNotice(value.status === "published" ? "碎念已发布" : "草稿已保存");
    setRefreshKey((current) => current + 1);
  };

  const updateMemo = async (memo: Memo, value: MemoComposerValue) => {
    setError("");
    setNotice("");
    const updated = await api.saveMemo(memo.id, {
      ...value,
      isPinned: memo.isPinned,
      version: memo.version
    });
    setMemos((items) =>
      items.map((item) => (item.id === updated.id ? updated : item))
    );
    setEditingMemo(null);
    setNotice("碎念已更新");
    if (
      (status && updated.status !== status) ||
      (tagFilter && !updated.tags.some(
        (tag) => tag.toLocaleLowerCase() === tagFilter.toLocaleLowerCase()
      ))
    ) {
      setRefreshKey((current) => current + 1);
    }
  };

  const quickSave = async (
    memo: Memo,
    changes: Partial<Pick<Memo, "status" | "isPinned">>
  ) => {
    if (pendingId) return;
    setPendingId(memo.id);
    setError("");
    setNotice("");
    try {
      const updated = await api.saveMemo(memo.id, {
        content: memo.content,
        tags: memo.tags,
        imageIds: memo.images.map((image) => image.id),
        videoUrls: memo.videos.map((video) => video.sourceUrl),
        location: memo.location,
        status: changes.status ?? memo.status,
        isPinned: changes.isPinned ?? memo.isPinned,
        version: memo.version
      });
      setMemos((items) =>
        items.map((item) => (item.id === updated.id ? updated : item))
      );
      setNotice("碎念已更新");
      if ((status && updated.status !== status) || changes.isPinned !== undefined) {
        setRefreshKey((current) => current + 1);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "碎念更新失败");
    } finally {
      setPendingId(null);
    }
  };

  const startEditing = (memo: Memo) => {
    setEditingMemo(memo);
    setError("");
    setNotice("");
  };

  const filterByTag = (tag: string) => {
    setQuery("");
    setTagFilter(tag);
    setError("");
    setNotice("");
  };

  const remove = async (memo: Memo) => {
    if (pendingId || !window.confirm("永久删除这条碎念？删除后无法恢复。")) return;
    const previousMemos = memos;
    setPendingId(memo.id);
    setError("");
    setNotice("");
    setMemos((items) => items.filter((item) => item.id !== memo.id));
    if (editingMemo?.id === memo.id) setEditingMemo(null);
    try {
      await api.deleteMemo(memo.id);
      setNotice("碎念已删除，图片仍保留在媒体库中");
    } catch (reason) {
      setMemos(previousMemos);
      setError(reason instanceof Error ? reason.message : "碎念删除失败");
    } finally {
      setPendingId(null);
    }
  };

  return (
    <div className="page memo-admin-page">
      <div className="memo-admin-column">
        <header className="memo-page-header">
          <div>
            <p className="eyebrow">MEMOS</p>
            <h1>碎念</h1>
            <p>快速记录，稍后再整理。</p>
          </div>
          <Link
            className="button ghost small"
            title="打开适合手机主屏幕 PWA 的极简发布页"
            to="/memos/quick"
          >
            快捷发布页
          </Link>
        </header>

        <MemoComposer
          memo={null}
          onCancel={() => undefined}
          onSubmit={createMemo}
        />

        <div className="memo-list-toolbar">
          <div className="segmented" role="group" aria-label="筛选碎念状态">
            {([
              ["", "全部"],
              ["published", "公开"],
              ["draft", "草稿"]
            ] as const).map(([value, label]) => (
              <button
                className={status === value ? "active" : ""}
                key={value}
                onClick={() => setStatus(value)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          <input
            aria-label="搜索碎念"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索"
            type="search"
            value={query}
          />
        </div>

        {tagFilter && (
          <div className="memo-active-tag-filter" role="status">
            <span>正在筛选 <strong>#{tagFilter}</strong></span>
            <button
              aria-label={`清除标签 ${tagFilter} 筛选`}
              onClick={() => setTagFilter("")}
              type="button"
            >查看全部</button>
          </div>
        )}

        {(error || notice) && (
          <div className={`memo-page-message ${error ? "error" : ""}`} role="status">
            {error || notice}
          </div>
        )}

        <section
          aria-busy={loading}
          aria-label="碎念列表"
          className={`memo-feed ${loading ? "loading" : ""}`}
        >
          {memos.map((memo) => {
            const isPending = pendingId === memo.id;
            const visibleContent = memoTextWithoutTags(memo.content);
            if (editingMemo?.id === memo.id) {
              return (
                <MemoComposer
                  key={`editor-${memo.id}`}
                  memo={memo}
                  onCancel={() => setEditingMemo(null)}
                  onSubmit={(value) => updateMemo(memo, value)}
                />
              );
            }
            return (
              <article className="memo-feed-card" key={memo.id}>
                <header>
                  <div className="memo-feed-meta">
                    <time dateTime={memo.publishedAt ?? memo.createdAt}>
                      {formatMemoDate(memo.publishedAt ?? memo.createdAt)}
                    </time>
                    {memo.isPinned && <span>已置顶</span>}
                    {memo.status === "draft" && <span>草稿</span>}
                  </div>
                  <details className="memo-action-menu">
                    <summary aria-label="碎念操作">•••</summary>
                    <div>
                      <button
                        disabled={isPending}
                        onClick={(event) => {
                          closeActionMenu(event);
                          void quickSave(memo, { isPinned: !memo.isPinned });
                        }}
                        type="button"
                      >{memo.isPinned ? "取消置顶" : "置顶"}</button>
                      <button
                        disabled={isPending}
                        onClick={(event) => {
                          closeActionMenu(event);
                          startEditing(memo);
                        }}
                        type="button"
                      >编辑</button>
                      <button
                        disabled={isPending}
                        onClick={(event) => {
                          closeActionMenu(event);
                          void quickSave(memo, {
                            status: memo.status === "published" ? "draft" : "published"
                          });
                        }}
                        type="button"
                      >{memo.status === "published" ? "转为草稿" : "公开发布"}</button>
                      <button
                        className="danger-text"
                        disabled={isPending}
                        onClick={(event) => {
                          closeActionMenu(event);
                          void remove(memo);
                        }}
                        type="button"
                      >删除</button>
                    </div>
                  </details>
                </header>

                {visibleContent && <p className="memo-feed-content">{visibleContent}</p>}
                <MemoAttachments memo={memo} />
                {(memo.location || memo.tags.length > 0) && (
                  <div className="memo-feed-taxonomy">
                    {memo.location && (
                      <a
                        className="memo-feed-location"
                        href={openStreetMapLocationUrl(memo.location)}
                        rel="noreferrer"
                        target="_blank"
                      >
                        <span aria-hidden="true">⌖</span>
                        {memo.location.name}
                      </a>
                    )}
                    {memo.tags.length > 0 && (
                      <div aria-label="碎念标签" className="memo-feed-tags">
                        {memo.tags.map((tag) => (
                          <button
                            aria-pressed={tag.toLocaleLowerCase() === tagFilter.toLocaleLowerCase()}
                            key={tag}
                            onClick={() => filterByTag(tag)}
                            type="button"
                          >#{tag}</button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
          {!loading && memos.length === 0 && (
            <div className="memo-feed-empty">
              {tagFilter ? `没有使用 #${tagFilter} 的碎念。` : "还没有碎念。"}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
