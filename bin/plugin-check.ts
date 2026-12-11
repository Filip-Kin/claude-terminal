// bin/plugin-check.ts <repoDir> <config.json> <stateDir>
// Loads every plug-in the way the server does (plugins.ts loadPlugins) against the checkout in
// <repoDir>, and prints one line per plug-in. Exit 1 when any plug-in fails to load. Used by
// bin/ct-update on a staged checkout before it touches the running install.
import { readFileSync } from "fs";
import { loadPlugins, type PluginConfig } from "../plugins";

const [repo, cfgPath, stateDir] = process.argv.slice(2);
if (!repo || !cfgPath || !stateDir) { console.error("usage: plugin-check.ts <repoDir> <config.json> <stateDir>"); process.exit(2); }
const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as PluginConfig;
const infos = await loadPlugins(cfg, repo, stateDir);
let bad = 0;
for (const p of infos) {
  console.log(`${p.status}\t${p.id}\t${p.version}${p.error ? `\t${p.error}` : ""}`);
  if (p.status === "failed") bad++;
}
process.exit(bad ? 1 : 0);
