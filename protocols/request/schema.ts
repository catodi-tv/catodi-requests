// `bun protocols/request/schema.ts` writes crp-v2.schema.json: every CRP wire shape as JSON Schema (2020-12), for
// connectors written outside TypeScript (the HTTP binding, M6). The test fails when the file is stale.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CRP, SHAPES } from "./index.ts";

export const FILE = join(import.meta.dir, "crp-v2.schema.json");

export function render(): string {
  const $defs = Object.fromEntries(
    Object.entries(SHAPES).map(([name, shape]) => {
      const { $schema: _, ...rest } = z.toJSONSchema(shape, { unrepresentable: "any", io: "input" }) as Record<
        string,
        unknown
      >;
      return [name, rest];
    }),
  );
  const doc = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `urn:catodi:crp:v${CRP}`,
    title: `Catodi Request Protocol v${CRP}`,
    $defs,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

if (import.meta.main) writeFileSync(FILE, render());
