# ascli 用法

`ascli` 是 App Store Connect 的一次性命令行入口，大部分命令复用 MCP 工具定义。仅 CLI 提供的命令在 `tools --json` 中标为 `mcp_tool: null`。凭据只读环境变量：`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_ISSUER_ID`、`APP_STORE_CONNECT_PRIVATE_KEY_PATH`（或 `APP_STORE_CONNECT_PRIVATE_KEY`）。用个人 Key（Individual API Key）时不设 `APP_STORE_CONNECT_ISSUER_ID`，JWT 自动改用 `sub: "user"`。

安装：

```bash
bun run build:cli && ln -sf "$PWD/dist/ascli" /Users/yishan/.local/bin/ascli
```

写命令默认只打印将要发送的请求，退出码 0，不发写请求。dry-run 和 `--yes` 共用同一套请求构造；需要先读资源才能确定写请求时（例如提审、撤审、回复评论），dry-run 可以发只读 GET。加上 `--yes` 才执行。app 作用域的高风险命令还要 `--confirm <app-id>`：写入前只读校验目标资源所属 app 与 `--confirm` 一致；dry-run 的 `confirm_reads` 会列出这些 GET。`phased-release update/delete` 还要 `--version-id <appStoreVersionId>`。用户命令是 `--confirm <userId 或 email>`，必须等于目标（email 不区分大小写）。`--body` 不要带 JSON:API 的 `data` 信封，用字段形式，例如 `{"whatsNew":"..."}`。

## 每个域一条例子

```bash
ascli auth check
ascli app list --fields id,attributes.name
ascli build list --app <app-id> --limit 20
ascli review list --app <app-id> --limit 5
ascli review reply <review-id> --response-body 'Thanks for the feedback' --app <app-id>
ascli version list --app <app-id>
ascli review-submission list --app-id <app-id>
ascli version submit <version-id>                   # 只读查询后预览提交步骤
ascli version cancel <review-submission-id>         # 只读查询后预览撤审 PATCH
ascli version cancel --version-id <version-id>       # 自动查唯一在审 submission
ascli version cancel --app-id <app-id>               # app 下仅有一个在审 submission 时可用
ascli phased-release update <phased-release-id> --phased-release-state PAUSED --version-id <version-id> --yes --confirm <app-id>
ascli version update-localization <localization-id> --body @copy.json
ascli version-localization list --app-store-version-id <version-id>
ascli app-info-localization update <id> --name 'New Name'
ascli screenshot-set list --app-store-version-localization-id <id>
ascli screenshot upload --app-store-version-localization-id <id> --placement-group IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE --image-paths '["/path/shot.png"]'
ascli cpp list --app <app-id>
ascli cpp create --app-id <app-id> --name 'Campaign' --promotional-text 'Text' --cpp-image-path /path/hero.png --template-shot-paths '["/path/extra.png"]'
ascli event list --app <app-id>
ascli event submit <event-id> --app-id <app-id>       # 只读查询后预览提交步骤
ascli user list --limit 50
ascli user invite --email person@example.com --first-name Ada --last-name Lovelace --roles '["MARKETING"]' --yes --confirm person@example.com
ascli beta-group list --app <app-id>
ascli beta-tester list <beta-group-id>
ascli in-app-purchase list --app <app-id>
ascli subscription-group list --app <app-id>
ascli analytics by-source --adam-id <app-id> --start-date 2026-01-01 --end-date 2026-01-07
ascli tools --json
ascli smoke --output /tmp/ascli-smoke.json
```

`review reply`、`version submit`、`user invite`、`event submit` 这几条不带 `--yes` 时是 dry-run。analytics 走本机已登录的 opencli 浏览器会话，不是公开 API。

## 限定写入的 App

`--only-app <app-id>` 是可选的独立限制。可与 `--app-id` 或 `--app` 并用，不能替代必填的 App 参数或高风险命令的 `--confirm`。它们必须指向同一 App。命令会在写入前通过 GET 确认 App 或沿资源关系核对归属。查不到、归属冲突或不能读完就停止。预演也会执行这些读取，所以需要可用的只读访问。

| 支持的命令 | 验证内容 |
|---|---|
| `cpp create`、`event create`、`asset-library upload-image` | 指定的 App 存在且 ID 一致 |
| `cpp update-promo`、`cpp set-deep-link`、`cpp submit` | 本地化或版本 → 产品页 → App |
| `screenshot upload`、`creative-asset set` | 对应本地化的父资源及所属 App，包含旧截图流程、活动和实验素材 |
| `placement create`、`placement order`、`placement delete` | 创建时分别查本地化和素材库中的图片，排序时逐项查本地化和组，删除时从 placement 反查本地化和关联图片归属 |
| `event update`、`event submit`、`event-localization create`、`event-localization update` | 活动必须在该 App 的完整活动列表里，更新本地化时先查父活动 |
| `version update-localization`、`version-localization create`、`app-info-localization update` | 对应版本或 App 信息的所属 App |

例如 `ascli cpp update-promo "$LOCALE_ID" --promotional-text "Text" --only-app "$APP_ID"` 只预演。命令别名与规范名使用相同检查。不带 `--only-app` 时仍适用原有的确认要求。

## CPP 深链、提审与撤审

`cpp set-deep-link` 和 `cpp submit` 的位置参数都是 **产品页版本 ID**（`appCustomProductPageVersions`），请勿传产品页或本地化 ID。深链接受非空绝对 URI。执行时 PATCH 版本的 `deepLink`，再 GET 同一版本逐字核对。读回不符时会报错，前一次写入可能已生效。

```bash
# 预演。提交命令会读取目标、草稿、项目和指定的清单内容。
ascli cpp set-deep-link "$CPP_VERSION_ID" --deep-link 'example://page' --only-app "$APP_ID"
ascli cpp submit "$CPP_VERSION_ID" --app-id "$APP_ID" --only-app "$APP_ID" --expected @cpp.json
ascli event submit "$EVENT_ID" --app-id "$APP_ID" --only-app "$APP_ID" --expected @event.json
ascli review-submission list --app-id "$APP_ID"

# 以下会写入，最后两条会送审。先核对预演，按需单独执行。
ascli cpp set-deep-link "$CPP_VERSION_ID" --deep-link 'example://page' --only-app "$APP_ID" --yes
ascli cpp submit "$CPP_VERSION_ID" --app-id "$APP_ID" --only-app "$APP_ID" --expected @cpp.json --yes --confirm "$APP_ID"
ascli event submit "$EVENT_ID" --app-id "$APP_ID" --only-app "$APP_ID" --expected @event.json --yes --confirm "$APP_ID"
```

没有 `--yes` 时只输出预演。查看 `steps` 的 GET 和拟写请求，以及高风险命令的 `confirm_reads`。依赖新草稿 ID 的读取只列在计划中。两条提审命令执行时都需要 `--yes --confirm <app-id>`。即使省略 `--only-app` 和 `--expected`，也会验证目标归属并强制执行以下规则。

1. 查该 App 的所有 `READY_FOR_REVIEW` 草稿。没有才创建，核对新草稿归属、状态和空项目列表后只加目标一项。已有唯一草稿且只含目标时直接复核，不重复添加。空草稿、混合草稿、目标不符、无法辨认或多个候选都报编号并停止。
2. 提交前重新读草稿和全部项目，只有一项且类型、ID 与目标完全一致才 PATCH `submitted: true`。即使有 `--limit` 也读完分页。最后一次 GET 和 PATCH 之间没有原子锁，请避免并发修改。
3. 创建冲突时只重新查询草稿编号供排查，绝不改用其他草稿。中断不自动删草稿。若创建未返回 ID 且无法查得，错误会标明编号未取得。提交请求发出后若响应异常，请先用 `review-submission list` 核实状态，勿直接重试。

`review-submission list` 保留原有字段，项目新增 `appCustomProductPageVersionId`。以上单项目限制只适用于 CPP 和活动。`version submit` 仍按原逻辑选择可复用草稿，可能一并提交其他项目。`version cancel` 仍用 `canceled: true` 撤审。

Apple [2025 年 9 月 10 日发布说明](https://developer.apple.com/help/app-store-connect/release-notes/)和[提审操作说明](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app)支持创建多份草稿。[创建接口](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-reviewsubmissions)未明确保证已有同 App 的 `READY_FOR_REVIEW` 时每次 POST 都能成功。[同时在审的上限](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/overview-of-submitting-for-review)适用于已送审的提交。

### 预期清单

`cpp submit` 和 `event submit` 可带 `--expected @文件路径` 或 `--expected '<JSON 对象>'`。省略此参数会跳过内容比对。自动化调用应明确指定清单和 `--only-app`。从已核准的文案、排期、原始文件和上传回执制作清单。下面 ID、规格、尺寸与校验值均为示例。

**cpp.json** 的 `targetId` 是产品页版本 ID。

```json
{
  "targetId": "CV",
  "fields": { "deepLink": "example://page" },
  "localizations": {
    "en-US": {
      "fields": { "promotionalText": "Text" },
      "placements": {
        "GROUP": [
          { "placementType": "APP_SCREENSHOT", "imageId": "A", "fileSize": 100, "specId": "S", "width": 20, "height": 40 },
          { "placementType": "APP_SCREENSHOT", "imageId": "B", "fileSize": 120, "specId": "S", "width": 20, "height": 40 }
        ]
      },
      "screenshots": { "APP_IPHONE_65": ["0123456789abcdef0123456789abcdef"] }
    }
  }
}
```

**event.json** 的 `targetId` 是活动 ID。`territorySchedules` 使用 Apple 回读的完整数组，包括实际的时间字段和地区顺序。

```json
{
  "targetId": "E",
  "fields": {
    "referenceName": "Sample", "badge": "CHALLENGE", "deepLink": "example://event",
    "purchaseRequirement": null, "primaryLocale": "en-US", "priority": "NORMAL", "purpose": null,
    "territorySchedules": [{ "territories": ["USA"] }]
  },
  "localizations": {
    "en-US": {
      "fields": { "name": "Name", "shortDescription": "Text", "longDescription": null },
      "placements": {
        "DEFAULT_PROFILE": [
          { "placementType": "EVENT_CARD_ASSET", "imageId": "A", "fileSize": 100, "specId": "S", "width": 20, "height": 40 }
        ]
      },
      "screenshots": {
        "EVENT_DETAILS_PAGE": [{ "imageId": "OLD", "fileSize": 80, "width": 30, "height": 60 }]
      }
    }
  }
}
```

- 两份示例列出全部固定字段。未设置的可选属性填 `null`，缺少图片组填 `{}`，保留每个语言的 `fields`、`placements`、`screenshots`。若活动本地化另有 `promotionalText` 返回，也必须在该语言的 `fields` 里写明。不比较审核状态、历史排期、版本号、页面名、搜索关键词或独立旧视频资源。
- `placements` 以 `placementGroup` 分组，数组按 [placementGroupPosition 返回的显示顺序](https://developer.apple.com/documentation/appstoreconnectapi/placing-assets-on-your-app-store-surfaces)填写。每张图都核对位置类型、图片 ID、文件字节数、规格 ID 和像素宽高。无法核实图片、出现视频 placement、重复语言或分页不完整都会停止。
- `screenshots` 来自旧接口，也要核对。[旧 CPP 截图](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-appscreenshotsets-_id_-appscreenshots)按 `screenshotDisplayType` 分组，依次填原文件 [sourceFileChecksum](https://developer.apple.com/documentation/appstoreconnectapi/uploading-assets-to-app-store-connect)（32 位小写十六进制 MD5）。[素材库图片](https://developer.apple.com/documentation/appstoreconnectapi/uploading-and-managing-image-assets)和[旧活动图](https://developer.apple.com/documentation/appstoreconnectapi/appeventscreenshot/attributes-data.dictionary)没有可比的原文件校验值。旧活动图按 `appEventAssetType` 分组，依次核对图片 ID、字节数和像素宽高。ID 和元数据可识别资源替换，无法证明原始字节相同。
- 首次写入前和最终项目复核前各读一次。严格比较完整键集合、值、类型和数组顺序。多余或缺少的语言、字段、图片都会在 stderr 列出差异路径。首次不符时零写入，第二次不符时不发提交 PATCH，已建草稿保留。

## 创意素材（Creative Assets，ASC API 4.5.1）

`creative-asset` 处理产品页顶部横幅、搜索结果素材、活动卡片和活动详情图。目标本地化 ID 必须四选一：`--app-store-version-localization-id`、`--app-custom-product-page-localization-id`、`--app-event-localization-id`、`--app-store-version-experiment-treatment-localization-id`。`header`、`search` 适用于版本、CPP 和实验本地化；`event-card`、`event-details` 只适用于活动本地化。

```bash
ascli creative-asset list --app-store-version-localization-id <id>
ascli creative-asset set --type header --file /path/header.png --app-store-version-localization-id <id>
ascli creative-asset set --type search --file /path/search.jpg --app-custom-product-page-localization-id <id>
ascli creative-asset set --type event-card --file /path/card.png --app-event-localization-id <id>
ascli creative-asset set --type event-details --file /path/detail.png --app-event-localization-id <id>
ascli creative-asset remove --type header --app-store-version-localization-id <id>
```

| 类型 | Apple placementType | 参考规格 |
| --- | --- | --- |
| `header` | `PRODUCT_PAGE_HEADER_ASSET` | 5244×2950 或 3840×1646；PNG，无 alpha |
| `search` | `APP_STORE_SEARCH_RESULTS_ASSET` | 5244×2950 或 3:2、宽 1920–3840 |
| `event-card` | `EVENT_CARD_ASSET` | 16:9、宽 1920–3840 |
| `event-details` | `EVENT_DETAILS_PAGE_ASSET` | 9:16、高 1080–2160 |

表格仅帮助准备文件；实际接受的规格以 Apple 运行时 `asset-library reference` 返回的 `specMappings` 和上传后的 `specId` 为准。命令使用 `CREATIVE_ASSETS` category 和 `DEFAULT_PROFILE` group，每个位置最多一张图。`list` 返回 placement 类型、状态、imageId、specId 和尺寸。

`set` 默认 dry-run，显示归属检查、现有 placement 预检、上传、spec 校验、新建以及失败时的图片回滚。已有位置时，不带 `--replace-existing` 会在上传前报出旧 placementId。替换使用 `--replace-existing --yes --confirm <app-id>`：先删除旧 placement，再新建 placement；旧图默认留在素材库。`--delete-old-image` 与替换同用，仅在新 placement 建成且旧图不再被其他位置使用后删除旧图。新建失败会回滚新上传的图片；旧 placement 已删除时无法自动恢复。`remove` 总是高风险，执行时用 `--yes --confirm <app-id>`；`--delete-image` 会在删除 placement 后检查图片是否还被其他位置使用，再删图。

删除 CPP 前先 `creative-asset remove` 清理它的 placement。Apple 会把 CPP 删除后残留的 placement 标为 `INACTIVE`，此时 placement 可能无法再删除。

## App Asset Library 截图流程（ASC API 4.5.1）

先读运行时 reference data，再选 `placementGroup`。该值不是旧 `APP_IPHONE_67` 等 display type；旧值会报错。`reference` 返回 `placementProfileGroups`、`placementTypes` 和 `imageSpecs`，可按 `placementTypeId=APP_SCREENSHOT` 的 `specMappings` 查看每个 group 接受的规格。

```bash
ascli asset-library get --app-id <app-id>
ascli asset-library images --app-id <app-id> --all
ascli asset-library reference --app-id <app-id> --fields placementProfileGroups,placementTypes,imageSpecs
ascli placement list --app-store-version-localization-id <localization-id>
ascli placement list --app-custom-product-page-localization-id <cpp-localization-id>

# 全部写命令默认 dry-run；检查 steps 和 confirm_reads 后才使用 --yes。
ascli asset-library upload-image --app-id <app-id> --file /path/shot.png
ascli placement create --image-id <image-id> --app-store-version-localization-id <localization-id> --placement-type APP_SCREENSHOT --placement-group <group>
ascli placement order --app-store-version-localization-id <localization-id> --placement-group <group> --placement-ids '["<placement-1>","<placement-2>"]'
ascli placement delete <placement-id>
ascli asset-library delete-image <image-id>

# 便捷命令按文件顺序上传、放置、排序；默认保留该 group 现有截图。
ascli screenshot upload --app-store-version-localization-id <localization-id> --placement-group <group> --image-paths '["/path/1.png","/path/2.png"]'
ascli screenshot upload --app-custom-product-page-localization-id <cpp-localization-id> --placement-group <group> --image-paths '["/path/new.png"]'

# 新建 CPP：默认使用 App Asset Library，默认 group 为 IPHONE_FACE_ID_LARGE_PROFILE。
ascli cpp create --app-id <app-id> --name 'Campaign' --promotional-text 'Text' --cpp-image-path /path/hero.png --template-shot-paths '["/path/extra.png"]' --placement-group IPHONE_FACE_ID_LARGE_PROFILE
```

`asset-library upload-image` 经 reserve → 分片 PUT → `uploaded: true` commit → 轮询，输出 image id、state 和 specId。`placement create` 在写前用最新 reference data 校验 group、规格和 category；非法 group 会列出合法值。`placement order` 只接受同一目标本地化与 group 的 placement ID，属于高风险操作，执行时需 `--yes --confirm <app-id>`。`placement delete`、`asset-library delete-image` 同样需要该确认；删除图片前会检查是否仍有 placement。

`screenshot upload --replace-existing true` 会先处理新图片，再移除该 group 的旧 placement，随后放置并排序新截图；执行时需 `--yes --confirm <app-id>`。不带该 flag 时，旧 placement 保留，新截图排在后面。预览视频只读；本命令不上传视频。旧截图集仅通过 `screenshot upload --legacy --screenshot-display-type <old-type>` 使用；`screenshot-set list/delete` 仍可调用，但都会输出 deprecated 提示。

`cpp create` 在创建前读取 Apple reference data，校验 group 与 `CUSTOM_PRODUCT_PAGES` 的每组截图上限，再上传图片、创建 CPP 本地化 placement 并排序。默认 group 对应旧 `APP_IPHONE_65`；可用 `--placement-group` 选择其他合法 group。输出包含 `uploaded` 和 `createdPlacementIds`。若新建 CPP 后上传、放置或排序失败，会尝试回滚本次创建的 placement、CPP 和已上传图片。预演中的相关 DELETE 步骤仅供失败时使用。`cpp create --legacy` 才走已弃用的截图集流程，输出仍包含 `screenshotSetId`。已有 CPP 可用上面的 `screenshot upload --app-custom-product-page-localization-id` 追加；替换旧截图用 `--replace-existing true --yes --confirm <app-id>`，会删除该 group 的旧 placement。

`user invite` 和 `user update-roles` 不再接受 `ACCESS_TO_REPORTS`。Apple 已弃用此附加权限；按实际报表需要选择 `FINANCE`（财务报表）或 `SALES`（销售与分析），两者均不是一对一替代。

接口依据：[Apple 迁移说明](https://developer.apple.com/documentation/appstoreconnectapi/migrating-to-the-app-asset-library)、[参考数据](https://developer.apple.com/documentation/appstoreconnectapi/discovering-asset-specifications)、[放置与排序](https://developer.apple.com/documentation/appstoreconnectapi/placing-assets-on-your-app-store-surfaces)。

全局 flag：`--format json|ndjson|table`、`--fields a,b.c`、`--limit N`、`--all`、`--verbose`、`--query`、`--body`（内联 JSON 或 `@file`）。`--all` 跟随 `links.next`；同时给 `--limit` 时，`--limit` 是条数上限。

| 退出码 | 含义 |
|---|---|
| 0 | 成功或预演成功，预演输出含 `dry_run: true` |
| 2 | 参数错误、清单无法解析、缺少确认或归属检查拒绝。CPP 和活动提审确认目标属于其他 App 时，即使未带 `--only-app` 也退 2 |
| 3 | 提审目标不存在（404）、API 或网络错误、数据不完整、草稿不安全、清单差异、深链回读不符等，可能已有部分写入 |
| 4 | 凭据缺失或 HTTP 401，若在写入后发生也要核实状态 |

## 已知问题

- Analytics 的 `by-source` 和 `export` 依赖 opencli 里已经登录的 App Store Connect 浏览器会话，失败时通常是会话而不是 API key。
- 写请求（含截图和 CPP 的提交 PATCH）只发一次，不再像早期实现那样对提交 PATCH 重试 3 次。这是 CLI 和 MCP 共用客户端之后的行为：写不重试。读请求对 429/5xx 最多重试 3 次；`Retry-After` 超过 60 秒直接报错，不继续等。axios 超时 60 秒。
- 同一参数如果在 `--body`、flag、位置参数里给出不同的值，退出码 2。未知 flag（包括 `--yes=true`）退出码 2，不会静默丢掉。
- `screenshot upload` 在写入前检查每个本地文件存在且可读。Asset Library 流程默认保留旧 placement；`--replace-existing true` 是高风险。旧 `--legacy` 流程默认替换截图集，同样属高风险。
- 任何命令遇到 HTTP 401 都是退出码 4（凭据无效）。HTTP 403 仍是退出码 3。`analytics export` 的 `failed` 非空时退出码 3，并在 stdout 带上结果。
- CLI 的 `version-localization batch-update` 和 `app-info-localization batch-update` 会逐条尝试全部更新，不会在第一条失败时停。stdout 列出每一条的成败；只要有失败就退出码 3。MCP 的批量 localization 仍把单条失败收进结果对象并返回成功。
- 每次请求都会重新签 JWT，没有进程内缓存。
- `store-credentials` 没有 CLI 命令。CLI 不保存凭据。
- 2026-04 的 `CODEX_REVIEW.md` 里「version localization 写入 name/subtitle」和「reviews 把非 404 当成没有回复」这两条，当前代码已经分开资源、并且非 404 会抛出。文档留着，避免和旧审查结论对不上。
