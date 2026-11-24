// 国内 SRC 上新监控：定时把各平台的项目列表同步进自己的表，只记录「新增 / 变化 / 下线」。
import { defineModule } from "@aihot/contracts/modules";

export const srcIntel = defineModule({
  name: "src-intel",
  pages: [{ path: "src-intel", file: "./web/pages/index.tsx", id: "src-intel" }],
  apiPaths: [/^\/api\/site\/src-intel\//],
});
