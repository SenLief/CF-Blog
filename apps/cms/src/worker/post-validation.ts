import { AppError } from "./http";

const EMPTY_IMAGE_ALT_PATTERN = /!\[\s*\]\([^)]+\)/;

export function assertPublishablePost(
  post: { id: string; title: string; contentMarkdown: string },
  options: { includePostContext?: boolean } = {}
): void {
  const details = options.includePostContext ? { postId: post.id } : undefined;
  if (!post.title.trim() || !post.contentMarkdown.trim()) {
    throw new AppError(
      422,
      "POST_INCOMPLETE",
      options.includePostContext
        ? `《${post.title || "未命名文章"}》的标题和正文不能为空`
        : "标题和正文不能为空",
      details
    );
  }
  if (EMPTY_IMAGE_ALT_PATTERN.test(post.contentMarkdown)) {
    throw new AppError(
      422,
      "IMAGE_ALT_REQUIRED",
      options.includePostContext
        ? `《${post.title}》的正文图片缺少替代文本`
        : "所有正文图片都需要替代文本",
      details
    );
  }
}
