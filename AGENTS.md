# 改这个项目时的规则

- 收尾必须跑 `npm test` 并全部通过；修 bug 先写能重现的失败测试（`verify/regress-*.cjs`）。
- 运行时零构建、只有 3 个依赖；测试工具只能放在 `devDependencies`。
- **等待之后要重新确认**：抓标题、搜索、等响应都可能花几秒，期间条目可能被删、被改，账号可能已退出或改名。服务端每次 `await` 之后要重新查条目和登录；前端用 `applyResponse` / `removeItems` 更新条目，不要直接改 `state.items`。
- 判断“是不是同一个人”用成员 id，不用显示名（可能重名）。
- `src/` 的注释里不要写带协议头的示例网址，`npm run audit` 会把它当成外联域名。
- 服务器要访问成员填写的网址时，一律用 `src/safe-fetch.js` 的 `readPage`，不要直接 `fetch`；测试放行本地假网站用 `NEWS_POOL_TEST_ALLOW_HOST`，不要在正式运行时设置。
