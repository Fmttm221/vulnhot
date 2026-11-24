// 网页插口：侧栏和「工具」里加一个「SRC 情报」入口，指向 /src-intel。
import type { WebModule } from "@aihot/web/modules";
import { IconGrid } from "@aihot/web/components/icons";

export const srcIntelWeb: WebModule = {
  name: "src-intel",
  sidebar: { section: "内容", items: [{ to: "/src-intel", label: "SRC 情报", icon: IconGrid }] },
  tools: [{ to: "/src-intel", label: "SRC 情报", icon: <IconGrid size={20} /> }],
};
