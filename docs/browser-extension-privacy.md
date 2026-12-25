# Formicand Chrome Extension Privacy Policy

## English

### Scope and purpose

The Formicand Chrome extension connects the current Chrome profile to the Formicand desktop app on the same computer. It lets a Formicand session look at webpages and carry out browser tasks at your request.

### Side panel conversations

- The side panel lists titles and URLs of eligible tabs in your window and uses Chrome’s favicon service for their icons. You can remove or change the pages above the composer. Selecting a passage reads the highlighted text into the draft. Sending a message sends your question, chosen attachments, page titles, URLs, tab identifiers and the selected text or rendered main-document text to Formicand. Ordinary captures skip form controls and editable regions. Content can still include sensitive information displayed on a signed-in page.
- A message can include up to five pages. Formicand stores all captured text or just the chosen selection with the conversation on your computer. Long pages are transferred and saved in parts. Your configured model can receive a preview, search the saved text and read further passages, including the entire capture. The first site's icon can be saved with the conversation. Chrome stores a random extension profile identifier and your appearance preference locally. During the browser session, Chrome remembers the selected conversation and pending returns to the panel by tab. The panel receives streaming reply text, processing stages, tool names and statuses.
- When you choose to locate a citation, the extension focuses the original tab or opens the saved URL. It searches the page locally and highlights the passage briefly when it finds a unique match.

### Data used for browser tasks

- When a session uses the browser, the extension uses the URLs and titles of eligible open tabs to find pages. It follows navigation in a session’s working tabs so that observations refer to the current page.
- When a task calls for content from an original tab, a connected extension can read the main document's visible text, a visible text selection or a single named, visible draft field. There is no per-tab confirmation. Ordinary text reads exclude form values. The extension rejects ambiguous fields and recognized secrets such as passwords, verification codes and payment details. It discards results if the document changes or an interaction interrupts the read. This read does not focus the tab, take a screenshot, attach a debugger, send input or change the page's exit prompts.
- When the session observes a working tab, the extension reads visible page text and supported controls. When requested by its exact name, the extension can read the current value of one ordinary text field or single-select dropdown visible in the main document. The same protections for sensitive or ambiguous fields apply as on original tabs. The extension filters recognized password, one-time-code, and payment-card input fields from its browser controls.
- To click, type, press keys and scroll in a working tab, the extension connects Chrome’s debugger to each working tab from when the tab is created until the session ends or the tab leaves it. It sends input events through this connection, and when the session asks for one, takes a screenshot of that tab’s visible area. Through it the extension also sees the alert, confirm and prompt dialogs the page opens, including ones it opens on its own, answers them as the session chooses, and puts files the session uploads, which Formicand reads from the project or task folder, into the page’s file field instead of showing the file chooser. Chrome shows a bar saying the extension is debugging the browser for as long as a working tab is connected; cancelling it stops this input for that tab.
- When the session asks for a file a working tab downloads, the extension waits for that download, reports its saved location to Formicand, which copies it into the task folder, and then deletes the file and removes it from Chrome’s download list. Downloads the session did not ask for are not touched.
- A working tab leaves a page without the page’s “leave this page?” question, which would otherwise bring Chrome to the front.
- The extension stores the automatic connection setting, session connection state, and working tab and group identifiers in Chrome’s local extension storage.

### Where the data goes

The extension exchanges tab information, page observations, browser commands, and results with the local Formicand desktop app through Chrome Native Messaging. While a script waits for a control, a working tab may send a one-time change notification with just a request ID so the app can check again. Working tabs use the existing browser profile and its sign-in state.

Formicand can include browser observations, including selected text and requested unsaved drafts, in requests to the model endpoint you configure. If you choose a remote model endpoint, those observations can leave your device, and the provider’s own data practices apply. If you ask Formicand to perform an action on a website, the site receives the normal browser requests and any information submitted as part of that action.

### Storage and controls

To turn off automatic connection, open the Formicand extension options in your browser and clear **Automatically connect to local sessions**. Manual interaction in a working tab can invalidate an observation or yield control. The extension uses a signal that indicates only that you interacted with the page. Chrome manages the local settings stored by the extension. Formicand’s desktop session history and local model request records may retain browser observations as part of your task history. Manage those records in Formicand and consult your chosen model provider for its retention policy.

### Limited Use

Formicand uses information from Chrome extension APIs to provide the browser feature described above and follows the Chrome Web Store User Data Policy, including its Limited Use requirements. [Chrome Web Store Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)

For privacy questions, use the project’s support channel. Keep account details and private browsing data out of public issues. [Formicand support](https://github.com/suntianc/formicand/issues)

## 简体中文

### 适用范围与用途

Formicand Chrome 扩展把当前浏览器配置连接到同一台电脑上的 Formicand 桌面端，让 Formicand 会话按你的请求查看网页并完成浏览器操作。

### 侧栏对话

- 侧栏列出当前窗口中可用标签页的标题和网址，通过 Chrome 的站点图标服务显示图标。发送前可以更改或移除输入框上方的网页。点「选取」会把网页选中的文字读入草稿。发送消息时，扩展将问题、所选附件、网页标题、网址、标签页标识和选文或主文档中已显示的文字交给 Formicand。普通正文采集跳过表单控件和可编辑区域。已登录页面上的正文仍可能含有敏感信息。
- 每条消息最多附 5 页。Formicand 将采集到的全部正文或你选取的文字保存在本机会话中。长页分块传输和保存。你配置的模型可以接收预览、搜索已保存的文字并继续读取段落，直至读完全部正文。首个网页的站点图标可以随会话保存。Chrome 在本地保存随机生成的扩展配置标识和外观偏好，浏览器运行期间按标签页记住当前会话和等待在侧栏中打开的会话。侧栏接收逐步生成的回复正文、处理阶段、工具名称和运行状态。
- 点击定位时，扩展激活原标签页，或打开保存的网址。在网页中查找摘录时，比对在本地进行，找到唯一匹配的原文后短暂高亮。

### 执行任务时处理的数据

- 会话使用浏览器时，扩展根据可访问的已打开标签页的网址和标题查找网页，并根据工作标签页的导航状态判断页面是否已变化。
- 任务需要读取原标签页时，已连接的扩展可以读取主文档当前可见的正文、选区或一个点名的可见草稿字段，无需逐页确认。普通正文读取排除表单值。字段不唯一或被识别为密码、验证码、支付信息等敏感内容时，扩展拒绝读取。读取期间文档切换或检测到用户介入时，扩展丢弃本次结果。原页读取不会激活标签页、截图、附加调试器、发送输入或更改离页提示。
- 会话查看工作标签页时，扩展读取网页可见文字和受支持的控件。会话还可以按完整名称回读主文档中一个可见普通文本框或单选下拉框的当前值。重名或敏感字段沿用原标签页的保护规则。扩展从可操作控件中排除能够识别的密码、一次性验证码和银行卡输入框。
- 为了在工作标签页中点击、输入、按键和滚动，扩展从工作标签页建立起把 Chrome 调试接口连到该标签页，直到会话结束或标签页离开会话才断开，这个连接只用来发送输入事件，在会话请求时截取该标签页的可见区域，接收网页弹出的提示框、确认框和输入框（包括网页自己弹出的）并按会话的选择回答，以及把会话要上传的文件（Formicand 从项目或任务目录读取）直接放进网页的文件框，不弹出选择文件窗口。有工作标签页连着时 Chrome 一直显示扩展正在调试浏览器的提示条，点击取消后扩展不再向该标签页发送这类输入。
- 会话要工作标签页下载的文件时，扩展等这次下载完成，把保存位置告诉 Formicand，由 Formicand 复制到任务目录，然后删除这个文件并从 Chrome 下载列表里移除。会话没有要的下载不受影响。
- 工作标签页离开网页时不弹“确定离开此页”的确认，否则 Chrome 会切到前台。
- 扩展在 Chrome 本机扩展存储中保留自动连接设置、会话连接状态，以及每个会话的标签组、工作标签页及其页面 ID 和来源标签页的标识。

### 数据去向

扩展通过 Chrome 本机消息通道将标签页信息、网页观察、操作指令和结果与 Formicand 桌面端交换。脚本等待控件时，工作标签页可发出一次变化通知，让桌面端提前复查。通知只附带请求标识。工作标签页沿用当前浏览器配置和登录状态。

Formicand 可能把网页观察结果加入发往你配置的模型服务的请求，其中可能包括选区文字和按要求读取的未保存草稿。如果选择远程模型服务，这些内容可能传出本机，并受该服务自身的数据政策约束。你要求 Formicand 操作网页时，目标网站会收到正常的浏览器请求和你通过该操作提交的信息。

### 存储与控制

要关闭自动连接，请在浏览器中打开 Formicand 的扩展选项，取消勾选「自动连接本机会话」。手动操作工作标签页时，扩展会用一个信号标记用户介入，使此前观察失效或交还控制权。Chrome 管理扩展的本机设置。网页观察结果可能随任务保存在 Formicand 桌面会话和本机模型请求记录中，可在桌面端管理相应记录。模型服务的数据保留方式以所选服务商的政策为准。

### 有限使用

Formicand 将通过 Chrome 扩展接口获取的信息用于提供上述浏览器功能，并遵守 Chrome 网上应用店的用户数据政策及有限使用要求。[Chrome 网上应用店有限使用政策](https://developer.chrome.com/docs/webstore/program-policies/limited-use)

如有隐私问题，可通过项目支持渠道联系。请从公开问题中省去账号信息及私人浏览数据。[Formicand 支持](https://github.com/suntianc/formicand/issues)
