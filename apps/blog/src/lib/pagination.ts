export type PageParamResult =
  | { valid: true; page: number; offset: number }
  | { valid: false };

export function parsePageParam(
  pageParam: string | null,
  pageSize: number
): PageParamResult {
  if (pageParam === null) {
    return { valid: true, page: 1, offset: 0 };
  }
  if (!/^[1-9]\d*$/.test(pageParam) || pageParam === "1") {
    return { valid: false };
  }
  const page = Number(pageParam);
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(offset) || page < 1) {
    return { valid: false };
  }
  return { valid: true, page, offset };
}
