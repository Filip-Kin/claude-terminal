// Fixture collector: records that it ran and what the db holds.
import { writeFileSync } from "fs";
import { join } from "path";
import type { CollectorCtx } from "../../plugins";
export default function (ctx: CollectorCtx) { writeFileSync(join(ctx.stateDir, "collected"), String(ctx.db.query("select 1 as one").get() ? 1 : 0)); }
