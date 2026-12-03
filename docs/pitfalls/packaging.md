# 发行包与技能文档

## 技能引用的指南迁出 docs 目录后在安装态被拒绝读取

- **Trigger:** 修改 `.pi/skills/` 内技能链接的参考文档路径，或把技能操作正文迁往仓库根目录的 `README.md` 等文件。
- **What happens:** 即使 `npm run check:docs` 通过且发行包包含根目录文档，已安装的 Agent 在外部项目工作时仍会被 `src/tools/private-data.ts` 的 `installRefusal` 拒绝读取 `.pi/skills/` 与 `docs/` 之外的安装目录文件，导致技能只能打开索引而读不到正文。
- **Confirm:** 对安装目录根目录的 `README.md` 调用 `dist/src/tools/private-data.js` 的 `installRefusal`（传入外部项目目录）会返回拒绝文本，而对 `docs/` 内的指南文件返回 `undefined`。
- **Avoid:** 技能引用的操作指南正文应放在 `docs/` 下，并加入[桌面打包清单](../../electron-builder.base.cjs)。运行 `node scripts/test.mjs --skip-build --file test/shipped-guides.test.js`，核对指南已纳入桌面包、链接可达，且 Agent 在外部项目中能读取正文。
- **Sources:** 杂项（产品与配套说明整理），2026-11-26。
