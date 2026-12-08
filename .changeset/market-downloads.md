---
"@mushinjs/core": patch
"@mushinjs/dashboard": patch
---

The plugin market counts downloads over the last 30 days from npmmirror, as Koishi's market does, instead of the weekly numbers of npm's search, which ran about twice too high. Cards and the details panel say "in 30 days", and hovering names the source and the dates; sorting by downloads uses the same count. When no market index can be read, the npm fallback asks npmmirror too; a count it does not give is left out. Older indexes with a weekly count still show it.
