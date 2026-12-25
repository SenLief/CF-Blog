# cf-blog

基于 Cloudflare 全栈基础设施构建的现代个人博客与内容发布系统。公开博客、写作后台、媒体存储与自动化接口彼此隔离，兼具纸质书般的阅读体验与边缘计算的低延迟响应。

- **双 Worker 隔离架构**：公开前台（Astro SSR）与写作后台（React + Hono）分离部署，前台仅通过 Service Binding 读取公开数据，不向公网暴露管理接口。
- **完整内容工作流**：支持长文写作、实时预览、版本快照与回滚、乐观锁防覆盖、系列分组、独立关于页、碎念（Memos）与图文/视频素材库。
- **零客户端 JS 语法高亮**：服务端统一完成 Markdown 安全清理与代码语法高亮，自动适配浅色与深色阅读主题。
- **边缘性能优先**：接入 Cloudflare Cache API 边缘缓存、R2 条件请求（`ETag` / `304`）、D1 索引化查询与后台路由按需拆包。
- **原生 MCP 集成**：内置无状态 Streamable HTTP `/mcp` 端点，收敛为 14 个写作与内容管理工具，覆盖概览、文章、系列与碎念，支持单次 D1 批量查询、紧凑响应、长文大纲/分段读取与 `Server-Timing` 观测。

---

## 界面预览

| 博客首页 | 文章详情 |
| --- | --- |
| ![博客首页](docs/images/blog-home.jpg) | ![文章详情](docs/images/blog-post.jpg) |

| 后台概览 | 文章编辑器 |
| --- | --- |
| ![CMS 后台概览](docs/images/cms-dashboard.jpg) | ![CMS 文章编辑器](docs/images/cms-editor.jpg) |

---

## 核心功能

### 博客前台（`apps/blog`）

- **阅读体验**：Astro SSR 服务端渲染，响应式纸张风格排版，支持浅色、深色及跟随系统主题切换。
- **完整信息架构**：首页分页、文章详情、独立关于页（`/about`）、碎念时间轴（`/memos`）、按年归档、标签汇总与筛选、系列目录与上一篇/下一篇导航。
- **代码与富媒体**：内置 37+ 常见编程语言的服务端语法高亮、一键复制代码、文章目录（TOC）滚动联动、封面图、在线视频白名单嵌入与碎念图片灯箱。
- **发现与 SEO**：客户端即时搜索（`/search` + `/search-index.json`）、RSS 订阅（`/rss.xml`）、Sitemap（`/sitemap.xml`）、Canonical URL、Open Graph、JSON-LD 结构化数据与限时草稿预览链接。

### 写作后台（`apps/cms`）

- **专注写作**：支持草稿自动保存、专注全屏模式、按需服务端预览；已发布文章的本地修改需显式点击“更新”才会同步公开。
- **版本与并发控制**：自动与手动版本快照（每篇保留最近 30 条）、历史版本恢复，以及基于版本号的乐观锁冲突检测。
- **内容组织**：文章批量发布/转草稿/归档/删除、系列分组与拖拽排序、站点信息/导航/社交链接/主题色/SEO 与功能开关配置。
- **碎念管理（可选启用）**：支持纯文本发布、正文 `#标签` 自动解析、最多 9 张图片附件、在线视频链接、精确或模糊地理位置（基于 OpenStreetMap）、置顶与状态切换。

### 媒体素材库

- **图片存储**：支持 JPEG、PNG、WebP、AVIF 上传至 Cloudflare R2（单文件上限 10 MB），元数据存入 D1，删除前自动校验站点图标、文章及碎念引用关系。
- **在线视频**：仅登记标题与规范化外链，不占用 R2 空间；支持 YouTube、Bilibili、Vimeo 以及 HTTPS `.mp4` / `.webm` 直链。

### 性能与安全

- **身份与访问控制**：管理后台与 `/mcp` 均由 Cloudflare Access 保护，Worker 端基于缓存的 JWKS 再次校验 Access JWT 签名、Issuer 与 Audience；浏览器写操作强制校验 Same-Origin。
- **内容安全**：Markdown 经 `unified` / `rehype-sanitize` 严格清理后再进行代码高亮与输出，拦截危险 HTML 与任意 `iframe` 注入。
- **边缘缓存与数据库优化**：公开页面与 `/media/*` 接入 Cloudflare Cache API，媒体代理支持 `HEAD` 与 `If-None-Match`（`304`）；标签统计与筛选在 SQL 层完成，标签写入批量化消除 N+1 往返；MCP 只读路径通过 `db.batch()` 合并往返并按需跳过正文与媒体列读取，响应头输出 `Server-Timing`。

---

## 系统架构

```mermaid
flowchart LR
  Reader["读者浏览器"] --> EdgeCache["Cloudflare Edge Cache"] --> Blog["Blog Worker<br/>Astro SSR"]
  Author["作者浏览器"] --> Access["Cloudflare Access"] --> CMS["CMS Worker<br/>React + Hono"]
  MCP["MCP 客户端"] --> Access
  Blog -->|Service Binding| CMS
  CMS --> D1[(Cloudflare D1)]
  CMS --> R2[(Cloudflare R2)]
  Blog -->|公开媒体代理| CMS
```

| 模块 | 技术栈 |
| --- | --- |
| 公开前台 | Astro、TypeScript、Cloudflare Workers |
| 管理后台 | React、React Router、Vite、Hono、dnd-kit |
| 数据与存储 | Cloudflare D1（SQLite）、Cloudflare R2 |
| 内容处理 | Unified、Remark / Rehype、rehype-sanitize、rehype-highlight、Zod |
| 身份与安全 | Cloudflare Access、Zero Trust Service Tokens、JOSE (JWT/JWKS) |
| 自动化接口 | Model Context Protocol SDK、Cloudflare Agents |
| 工程工具链 | pnpm Workspace、Vitest、Wrangler |

---

## 项目结构

```text
.
├── apps/
│   ├── blog/                 # Astro SSR 公开博客 Worker
│   └── cms/                  # React 管理后台与 Hono / MCP / ContentService Worker
├── packages/
│   ├── contracts/            # 共享 TypeScript 类型、Zod 契约与媒体/Slug 规范化
│   └── markdown/             # Markdown 渲染、安全清理、语法高亮、摘要与阅读时长
├── migrations/               # D1 增量数据库迁移（0001 - 0010）
├── scripts/                  # 本地/远程演示数据初始化脚本
└── docs/                     # Access、MCP 与后台使用文档
```

---

## 本地开发

### 环境要求

- Node.js `^20.19.0` 或 `>=22.12.0`
- pnpm `11.15.1`（已通过 `packageManager` 锁定）
- 本地运行完全基于 Wrangler 本地模拟，无需提前绑定线上 Cloudflare 账号

### 快速启动

```bash
git clone <your-repository-url>
cd cf-blog
corepack enable
pnpm install
pnpm types
pnpm db:migrate:local
pnpm db:seed:demo:local # 可选：写入示例文章
pnpm dev
```

启动后默认访问地址：

| 服务 | 本地地址 | 说明 |
| --- | --- | --- |
| 管理后台（Vite） | <http://localhost:5173> | React 前端，API 自动代理至 CMS Worker |
| CMS Worker | <http://localhost:8787> | 后台 API、媒体接口、`/mcp` 与本地 D1/R2 |
| 博客前台（Astro） | <http://localhost:4321> | 公开博客页面与 `/media/*` 代理 |

> 本地 D1 与 R2 状态保存在 `apps/cms/.wrangler/state`（已加入 `.gitignore`）。仅在 `ENVIRONMENT=development` 且来自 `localhost` 的请求会使用本地开发身份，线上环境始终强制执行 Cloudflare Access 鉴权。

### 质量检查与测试

```bash
pnpm typecheck # 全仓 TypeScript 与 Astro 类型检查
pnpm test      # 运行全部单元与回归测试
pnpm build     # 构建 CMS 与 Blog 生产产物
pnpm check     # 依次执行 typecheck、test 与 build
```

---

## 部署到 Cloudflare

### 1. 登录并配置 Worker

```bash
pnpm exec wrangler login
```

部署前确认以下配置文件中的服务名、资源名与环境变量：

- `apps/cms/wrangler.jsonc`：CMS Worker 名称、D1（`cf-blog-db`）、R2（`cf-blog-media`）及环境变量
- `apps/blog/wrangler.jsonc`：Blog Worker 名称及指向 CMS 的 Service Binding（`services[].service` 必须与 CMS Worker 名称一致）

CMS 环境变量说明：

| 变量名 | 说明 | 示例 |
| --- | --- | --- |
| `ENVIRONMENT` | 运行环境标识，线上保持 `production` | `production` |
| `ACCESS_TEAM_DOMAIN` | Cloudflare Zero Trust Team Domain（含 `https://`） | `https://team.cloudflareaccess.com` |
| `ACCESS_AUD` | 保护 CMS 的 Access Application Audience Tag | `your-audience-tag` |
| `BLOG_URL` | 公开博客根地址，用于生成预览链接与外链头 | `https://blog.example.com` |
| `MEDIA_BASE_URL` | 公开媒体访问地址前缀 | `https://blog.example.com/media` |

> 仓库中的 `apps/cms/wrangler.jsonc` 默认保留占位符以便公开托管代码。不要将 Access Service Token 等敏感凭证提交到仓库；如需注入敏感值，请使用 `wrangler secret put`。

### 2. 创建存储并执行数据库迁移

创建 R2 存储桶（若修改了 `bucket_name`，请同步替换名称）：

```bash
pnpm exec wrangler r2 bucket create cf-blog-media
```

应用远程 D1 增量迁移（首次执行时 Wrangler 会自动创建缺失的 D1 数据库并按序执行 `migrations/` 下的 SQL）：

```bash
pnpm db:migrate:remote
```

### 3. 按顺序部署服务

部署时必须**先执行迁移、再部署 CMS，最后部署依赖 CMS Service Binding 的 Blog**：

```bash
pnpm check
pnpm db:migrate:remote
pnpm --filter @cf-blog/cms deploy
pnpm --filter @cf-blog/blog deploy
```

上述步骤已封装为根目录快捷命令：

```bash
pnpm deploy
```

> **线上环境变量保护提示**：如果你在 Cloudflare Dashboard 中维护 `cf-blog-cms` 的真实环境变量而仓库中的 `apps/cms/wrangler.jsonc` 保留占位符，请勿直接覆盖线上 `vars`——发布 CMS 时应移除临时配置中的 `vars` 字段并附加 `--keep-vars`，以完整保留线上现有变量。

### 4. 配置访问控制与自定义域名

推荐为前后台绑定独立域名：

- `blog.example.com` → `cf-blog-web`（公开访问）
- `admin.example.com` → `cf-blog-cms`（接入 Cloudflare Access 保护）

完成自定义域名与 Access 验证后，可将两个 `wrangler.jsonc` 中的 `workers_dev` 与 `preview_urls` 设为 `false`，收口临时访问入口。详细步骤参见 [Cloudflare Access 配置指南](docs/cloudflare-access.md)。

---

## MCP 集成

CMS Worker 在 `/mcp` 提供无状态 Streamable HTTP MCP 接口，按写作与日常维护场景收敛为 14 个工具，支持外部 AI 工具或客户端安全管理博客内容：

- **概览**：`get_overview`（单次 D1 批量查询返回文章与碎念状态计数、全部系列列表及紧凑的最近动态预览，可选附带已发布标签统计）
- **文章**：`search_posts`（默认返回紧凑摘要，可选附带截断摘要与分页）、`get_post`（支持 `includeContent: false` 跳过 D1 正文列读取、`outlineOnly` 标题大纲提取以及 `contentOffset`/`maxContentChars` 分段读取）、`create_post`（默认草稿，可一步发布并加入系列）、`update_post`（局部更新并一步切换状态）、`delete_post`
- **系列（专题）**：`get_series`（单次批量读取系列详情与紧凑分页文章列表）、`create_series`、`update_series`（支持局部改元信息与编排文章顺序）、`delete_series`
- **碎念（Memos）**：`list_memos`（单次批量查询，默认截断长正文并仅返回媒体计数，传 `includeMedia: true` 获取附件详情）、`create_memo`、`update_memo`、`delete_memo`

所有调用均复用 Cloudflare Access Service Token 鉴权、乐观锁版本校验及删除标题/名称二次确认，`/mcp` 响应附带 `Server-Timing` 耗时观测头。完整接入与密钥轮换流程参见 [Codex MCP 接入与运维指南](docs/codex-mcp.md)。

---

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 并行启动 CMS Worker、管理后台和博客前台 |
| `pnpm dev:cms` / `pnpm dev:admin` / `pnpm dev:blog` | 单独启动对应服务 |
| `pnpm types` | 根据 Wrangler 配置重新生成 Worker 类型声明 |
| `pnpm db:migrate:local` / `pnpm db:migrate:remote` | 应用本地或远程 D1 迁移 |
| `pnpm db:seed:demo:local` / `pnpm db:seed:demo` | 幂等写入本地或远程演示文章 |
| `pnpm check` | 运行全部类型检查、测试与生产构建 |
| `pnpm deploy` | 依次执行检查、远程迁移、CMS 与 Blog 部署 |

---

## 相关文档

- [后端（CMS）功能使用指南](docs/backend-usage.md)
- [Cloudflare Access 配置指南](docs/cloudflare-access.md)
- [Codex MCP 接入与运维指南](docs/codex-mcp.md)
- [贡献指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)

## License

[MIT](LICENSE)
