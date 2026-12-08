import type { Memo } from "@cf-blog/contracts";
import { memoTextWithoutTags } from "@cf-blog/contracts";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiException, api } from "../api";
import {
  MemoComposer,
  type MemoComposerValue
} from "../components/memo/MemoComposer";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const quickTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit"
});

function formatQuickTime(value: string): string {
  return quickTimeFormatter.format(new Date(value));
}

function isAuthError(reason: unknown): boolean {
  if (reason instanceof ApiException) {
    return reason.status === 401 || reason.status === 403;
  }
  return reason instanceof TypeError;
}

export function QuickMemoPage() {
  const [siteTitle, setSiteTitle] = useState("纸上");
  const [memoEnabled, setMemoEnabled] = useState<boolean | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [recentMemos, setRecentMemos] = useState<Memo[]>([]);
  const [notice, setNotice] = useState("");
  const [installPrompt, setInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setInstallPrompt(null);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const previousTitle = document.title;
    void api
      .getSettings()
      .then((settings) => {
        if (!active) return;
        const title = settings.title.trim() || "纸上";
        setSiteTitle(title);
        setMemoEnabled(settings.enableMemos);
        setSessionExpired(false);
        document.title = `发碎念 · ${title}`;
      })
      .catch((reason: unknown) => {
        if (!active) return;
        if (isAuthError(reason)) {
          setSessionExpired(true);
        }
      });
    return () => {
      active = false;
      document.title = previousTitle;
    };
  }, []);

  const handleCreateMemo = async (value: MemoComposerValue) => {
    setNotice("");
    try {
      const created = await api.createMemo(value);
      setSessionExpired(false);
      setRecentMemos((current) => [created, ...current].slice(0, 5));
      setNotice(created.status === "published" ? "碎念已发布" : "草稿已保存");
    } catch (reason) {
      if (isAuthError(reason)) {
        setSessionExpired(true);
        throw new Error("登录状态可能已过期，草稿已自动保存在本地，请刷新页面重新登录后再发");
      }
      throw reason;
    }
  };

  const handleInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === "accepted") {
      setInstallPrompt(null);
    }
  };

  const brandMark = Array.from(siteTitle)[0] ?? "纸";

  return (
    <div className="quick-memo-page">
      <div className="quick-memo-shell">
        <header className="quick-memo-topbar">
          <div className="quick-memo-brand">
            <span aria-hidden="true" className="quick-memo-mark">{brandMark}</span>
            <div>
              <h1>发碎念</h1>
              <small>{siteTitle}</small>
            </div>
          </div>
          <nav aria-label="快捷导航" className="quick-memo-links">
            {installPrompt && (
              <button
                className="button primary small"
                onClick={() => void handleInstall()}
                type="button"
              >
                安装应用
              </button>
            )}
            <Link to="/memos">全部碎念</Link>
            <Link to="/">后台</Link>
          </nav>
        </header>

        {sessionExpired && (
          <div className="quick-memo-alert error" role="alert">
            <span>当前登录态已过期，未发送的草稿已保留在本地。</span>
            <button
              className="button small"
              onClick={() => window.location.reload()}
              type="button"
            >
              刷新登录
            </button>
          </div>
        )}

        {memoEnabled === false ? (
          <section className="quick-memo-disabled">
            <p>碎念功能尚未开启，请先在站点设置中启用后再发布。</p>
            <Link className="button primary" to="/settings">前往站点设置</Link>
          </section>
        ) : (
          <>
            <MemoComposer
              autoFocus
              memo={null}
              onCancel={() => undefined}
              onSubmit={handleCreateMemo}
            />

            {notice && (
              <div className="memo-page-message" role="status">
                {notice}
              </div>
            )}

            {recentMemos.length > 0 && (
              <section aria-label="本次已提交" className="quick-memo-recent">
                <header>
                  <h2>本次已提交</h2>
                  <Link to="/memos">管理全部 →</Link>
                </header>
                <div className="quick-memo-recent-list">
                  {recentMemos.map((memo) => {
                    const text = memoTextWithoutTags(memo.content);
                    const extras: string[] = [];
                    if (memo.images.length > 0) extras.push(`${memo.images.length} 张图`);
                    if (memo.videos.length > 0) extras.push(`${memo.videos.length} 个视频`);
                    if (memo.location) extras.push(memo.location.name);
                    return (
                      <article className="quick-memo-recent-item" key={memo.id}>
                        <div className="quick-memo-recent-meta">
                          <span className={`badge ${memo.status}`}>
                            {memo.status === "published" ? "公开" : "草稿"}
                          </span>
                          <time dateTime={memo.publishedAt ?? memo.createdAt}>
                            {formatQuickTime(memo.publishedAt ?? memo.createdAt)}
                          </time>
                          {extras.length > 0 && (
                            <span className="quick-memo-recent-extras">
                              {extras.join(" · ")}
                            </span>
                          )}
                        </div>
                        {text && <p>{text}</p>}
                        {memo.tags.length > 0 && (
                          <div className="quick-memo-recent-tags">
                            {memo.tags.map((tag) => (
                              <span key={tag}>#{tag}</span>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
