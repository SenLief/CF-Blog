import { describe, expect, it, vi } from "vitest";
import { resolveTagIds } from "../src/worker/db";

interface TagRow {
  id: string;
  name: string;
  slug: string;
}

function createTagDb(initial: TagRow[] = []) {
  const tags: TagRow[] = [...initial];
  const queries: string[] = [];

  const db = {
    prepare: vi.fn((sql: string) => {
      queries.push(sql);
      let bound: unknown[] = [];
      const statement = {
        bind: vi.fn((...values: unknown[]) => {
          bound = values;
          return statement;
        }),
        all: vi.fn(async () => {
          if (sql.includes("SELECT id, name FROM tags")) {
            const wanted = new Set(bound.map((value) => String(value).toLocaleLowerCase()));
            return {
              results: tags
                .filter((tag) => wanted.has(tag.name.toLocaleLowerCase()))
                .map(({ id, name }) => ({ id, name }))
            };
          }
          if (sql.includes("SELECT slug FROM tags")) {
            const wanted = new Set(bound.map((value) => String(value).toLocaleLowerCase()));
            return {
              results: tags
                .filter((tag) => wanted.has(tag.slug.toLocaleLowerCase()))
                .map(({ slug }) => ({ slug }))
            };
          }
          throw new Error(`Unexpected all query: ${sql}`);
        }),
        _executeInsert: () => {
          const [id, name, slug] = bound.map(String);
          const duplicate = tags.some(
            (tag) =>
              tag.name.toLocaleLowerCase() === name!.toLocaleLowerCase() ||
              tag.slug.toLocaleLowerCase() === slug!.toLocaleLowerCase()
          );
          if (!duplicate) {
            tags.push({ id: id!, name: name!, slug: slug! });
          }
        }
      };
      return statement;
    }),
    batch: vi.fn(async (statements: Array<{ _executeInsert: () => void }>) => {
      statements.forEach((item) => item._executeInsert());
      return statements.map(() => ({ meta: { changes: 1 } }));
    })
  } as unknown as D1Database;

  return { db, tags, queries };
}

describe("resolveTagIds", () => {
  it("batches existing tag lookups and deduplicates case-insensitively", async () => {
    const { db, queries } = createTagDb([
      { id: "t1", name: "Cloudflare", slug: "cloudflare" },
      { id: "t2", name: "生活", slug: "生活" }
    ]);

    const ids = await resolveTagIds(db, [" Cloudflare ", "cloudflare", "生活", ""]);

    expect(ids).toEqual(["t1", "t2"]);
    expect(queries).toHaveLength(1);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it("batches creation of missing tags and avoids slug collisions", async () => {
    const { db, tags } = createTagDb([
      { id: "t1", name: "Existing", slug: "workers" }
    ]);

    const ids = await resolveTagIds(db, ["Existing", "Workers", "Workers!", "新标签"]);

    expect(ids).toHaveLength(4);
    expect(ids[0]).toBe("t1");
    expect(new Set(tags.map((tag) => tag.slug.toLocaleLowerCase())).size).toBe(tags.length);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });
});
