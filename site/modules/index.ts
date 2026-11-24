// The modules this site runs (modules/<name>/, see docs/architecture.md). A module has a line in each list
// it has an entry for: here for its addresses (module.ts), in server.ts for its backend, in web.ts for its
// pages' parts. Each list keeps the order its entries appear in on the site.
import type { ModuleDeclaration } from "@aihot/contracts/modules";
import { vulnBrief } from "@aihot/vuln-brief";
import { srcIntel } from "@aihot/src-intel";
import { vulnPocs } from "@aihot/vuln-pocs";
import { vulnhotThemes } from "@aihot/vulnhot-themes";
import { vulnSignals } from "@aihot/vuln-signals";

export const MODULES: readonly ModuleDeclaration[] = [vulnhotThemes, vulnSignals, vulnPocs, vulnBrief, srcIntel];
