import { useState, type ReactNode } from "react"
import { Copy, FileText, Folder, Search, Settings2, Trash2 } from "lucide-react"
import {
  Button,
  ContextMenu,
  Popover,
  SplitPane,
  ResizablePanel,
  TagInput,
  EditableText,
  ColorPicker,
  ShortcutRecorder,
  PageHeader,
  Toolbar,
  FilterBar,
  SettingsGroup,
  FormRow,
  BulkActionBar,
  StatCard,
  DetailLayout,
  Checkbox,
  CommandPalette,
  ConfirmDialog,
  DataTable,
  DateRangePicker,
  Dialog,
  Disclosure,
  DropdownMenu,
  EmptyState,
  FilterChip,
  MultiSelect,
  Notice,
  Pagination,
  SearchBox,
  SegmentedControl,
  SelectMenu,
  ShareBar,
  SidePanel,
  Skeleton,
  StatusCard,
  Switch,
  Tabs,
  TextField,
  Toast,
  TooltipButton,
  TooltipScope,
  type DateRange,
  type Sort,
} from "../components"

const topics = ["编程开发", "学习教育", "设计参考", "新闻资讯", "视频娱乐", "阅读", "协作", "其他"].map(
  (label) => ({ value: label, label }),
)
const sections = ["基础控件", "数据展示", "弹层与反馈", "页面布局", "桌面交互"].map((label) => ({
  value: label,
  label,
}))
const sample = [
  "React 文档",
  "界面设计指南",
  "Git 参考手册",
  "数据可视化",
  "字体排版",
  "浏览器扩展",
  "交互设计",
  "学习笔记",
  "桌面应用",
  "信息架构",
  "色彩与对比",
  "图形设计",
  "算法练习",
  "快捷键",
  "文档整理",
  "测试用例",
].map((name, i) => ({ name, count: 52 - i * 3 }))

function Example({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-3 border-b border-slate-100 py-5 md:grid-cols-[185px_minmax(0,1fr)]">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold">{title}</h2>
        <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1">
          {name.split(" · ").map((part) => (
            <code className="text-xs text-slate-500" key={part}>
              {part}
            </code>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">{children}</div>
    </section>
  )
}

export default function ComponentPreview() {
  const [color, setColor] = useState("#def5e6")
  const [hotkey, setHotkey] = useState("Ctrl+Alt+N")
  const [tags, setTags] = useState(["阅读"])
  const [tab, setTab] = useState("基础控件")
  const [query, setQuery] = useState("")
  const [topic, setTopic] = useState("编程开发")
  const [selected, setSelected] = useState(["设计参考", "阅读"])
  const [range, setRange] = useState<DateRange>({})
  const [checked, setChecked] = useState(true)
  const [compact, setCompact] = useState("完整")
  const [panel, setPanel] = useState("")
  const [title, setTitle] = useState("阅读清单")
  const [draft, setDraft] = useState("")
  const [toast, setToast] = useState("")
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState<Sort>({ id: "count", direction: "desc" })
  const sorted = [...sample].sort(
    (a, b) =>
      (sort.direction === "asc" ? 1 : -1) *
      (sort.id === "count" ? a.count - b.count : a.name.localeCompare(b.name, "zh-CN")),
  )
  const close = () => setPanel("")
  function edit() {
    setDraft(title)
    setPanel("dialog")
  }
  return (
    <TooltipScope>
      <div className="mx-auto min-w-0 max-w-4xl pb-12 text-sm text-slate-800">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="tk-page-title">组件预览</h1>
            <p className="mt-1 text-xs text-slate-500">使用示例数据，操作仅在本页生效。</p>
          </div>
          <Button variant="secondary" onClick={() => setPanel("commands")}>
            <Search size={15} />
            试用命令面板
          </Button>
        </header>
        <Tabs label="组件类型" value={tab} onChange={setTab} tabs={sections}>
          {tab === "基础控件" && (
            <>
              <Example title="按钮与工具提示" name="Button · TooltipButton">
                <Button size="sm" onClick={() => setToast("已保存")}>
                  保存
                </Button>
                <Button variant="secondary" onClick={edit}>
                  编辑
                </Button>
                <Button variant="ghost" size="lg" onClick={() => setToast("已取消")}>
                  取消
                </Button>
                <Button disabled>不可用</Button>
                <Button loading>保存中</Button>
                <TooltipButton label="更多设置" onClick={() => setPanel("side")}>
                  <Settings2 size={16} />
                </TooltipButton>
              </Example>
              <Example title="文本与搜索" name="TextField · SearchBox">
                <TextField label="名称" value={title} onChange={setTitle} />
                <SearchBox label="搜索示例" placeholder="输入关键词…" value={query} onChange={setQuery} />
              </Example>
              <Example title="分类选择" name="SelectMenu">
                <SelectMenu
                  label="选择分类"
                  value={topic}
                  options={topics}
                  onChange={setTopic}
                  searchLabel="搜索分类"
                />
                <SelectMenu
                  compact
                  label="当前分类"
                  value={topic}
                  options={topics}
                  onChange={setTopic}
                  disabled
                />
              </Example>
              <Example title="多选与条件" name="MultiSelect · FilterChip">
                <MultiSelect
                  label="分类"
                  placeholder="选择多个分类"
                  value={selected}
                  onChange={setSelected}
                  options={topics}
                />
                {selected.map((t) => (
                  <FilterChip
                    key={t}
                    label={t}
                    onRemove={() => setSelected(selected.filter((v) => v !== t))}
                  />
                ))}
              </Example>
              <Example title="日期范围" name="DateRangePicker">
                <DateRangePicker value={range} onChange={setRange} />
              </Example>
              <Example title="显示模式" name="SegmentedControl · Switch · Checkbox">
                <SegmentedControl
                  label="显示模式"
                  value={compact}
                  onChange={setCompact}
                  options={["精简", "完整"].map((label) => ({ value: label, label }))}
                />
                <Switch label="显示摘要" checked={checked} onChange={setChecked} />
                <Checkbox label="同步选择" checked={checked} onChange={setChecked} />
              </Example>
              <Example title="更多操作" name="DropdownMenu · Disclosure">
                <DropdownMenu
                  label="操作"
                  items={[
                    { label: "编辑名称", icon: <FileText size={15} />, onSelect: edit },
                    { label: "复制", icon: <Copy size={15} />, disabled: true, onSelect: () => {} },
                    {
                      label: "移除示例",
                      icon: <Trash2 size={15} />,
                      danger: true,
                      onSelect: () => setPanel("confirm"),
                    },
                  ]}
                />
                <Disclosure title="展开查看">
                  <p className="mt-2">当前分类为 {topic}</p>
                </Disclosure>
              </Example>
            </>
          )}
          {tab === "数据展示" && (
            <>
              <Example title="表格与分页" name="DataTable · Pagination · ShareBar">
                <div className="w-full space-y-3">
                  <DataTable
                    label="示例排行"
                    rows={sorted.slice((page - 1) * 4, page * 4)}
                    rowKey={(r) => r.name}
                    sort={sort}
                    onSort={(next) => {
                      setSort(next)
                      setPage(1)
                    }}
                    columns={[
                      {
                        id: "name",
                        title: "网页",
                        sortable: true,
                        cell: (r) => (
                          <button
                            className="text-sky-800"
                            onClick={() => {
                              setTitle(r.name)
                              setPanel("side")
                            }}
                          >
                            {r.name}
                          </button>
                        ),
                      },
                      {
                        id: "count",
                        title: "访问次数",
                        sortable: true,
                        align: "right",
                        cell: (r) => r.count,
                      },
                      {
                        id: "relative",
                        title: "相对最高值",
                        cell: (r) => <ShareBar percent={(100 * r.count) / 52} />,
                      },
                    ]}
                  />
                  <Pagination page={page} total={sample.length} pageSize={4} onChange={setPage} />
                </div>
              </Example>
              <Example title="空状态" name="EmptyState">
                <EmptyState
                  title="没有匹配项"
                  description="试试其他关键词或分类。"
                  action={
                    <Button variant="secondary" onClick={() => setTab("基础控件")}>
                      调整条件
                    </Button>
                  }
                />
              </Example>
              <Example title="加载占位" name="Skeleton">
                <div className="w-full">
                  <Skeleton />
                </div>
              </Example>
              <Example title="选择统计" name="StatusCard">
                <StatusCard
                  title="已选分类"
                  tone="neutral"
                  value={selected.length + " 项"}
                  icon={<Folder size={16} />}
                />
              </Example>
            </>
          )}
          {tab === "弹层与反馈" && (
            <>
              <Example title="编辑与确认" name="Dialog · ConfirmDialog">
                <Button onClick={edit}>编辑名称</Button>
                <Button variant="secondary" onClick={() => setPanel("confirm")}>
                  移除示例
                </Button>
                <span className="break-all">{title || "未命名"}</span>
              </Example>
              <Example title="侧边详情" name="SidePanel">
                <Button variant="secondary" onClick={() => setPanel("side")}>
                  查看详情
                </Button>
              </Example>
              <Example title="命令搜索" name="CommandPalette">
                <Button variant="secondary" onClick={() => setPanel("commands")}>
                  打开命令面板
                </Button>
              </Example>
              <Example title="临时提示" name="Toast">
                <Button variant="secondary" onClick={() => setToast("设置已保存")}>
                  显示提示
                </Button>
              </Example>
              <Example title="页内反馈" name="Notice">
                <Notice tone="info">请先选择一项。</Notice>
                <Notice tone="warning">名称不能为空。</Notice>
              </Example>
            </>
          )}
          {tab === "页面布局" && (
            <>
              <Example title="标题与筛选" name="PageHeader · Toolbar · FilterBar">
                <div className="w-full space-y-3">
                  <PageHeader
                    title="阅读清单"
                    actions={<Button onClick={() => setQuery("")}>清空搜索</Button>}
                  />
                  <FilterBar
                    label="示例筛选"
                    filters={<SelectMenu label="分类" options={topics} value={topic} onChange={setTopic} />}
                  >
                    <SearchBox label="清单搜索" value={query} onChange={setQuery} placeholder="搜索标题" />
                  </FilterBar>
                  <Toolbar
                    actions={
                      <Button variant="secondary" onClick={() => setChecked(!checked)}>
                        {checked ? "取消全选" : "全选"}
                      </Button>
                    }
                  >
                    <span>{sample.length} 条记录</span>
                  </Toolbar>
                  <BulkActionBar count={checked ? sample.length : 0} onClear={() => setChecked(false)}>
                    <Button onClick={() => setTab("数据展示")}>查看数据</Button>
                  </BulkActionBar>
                </div>
              </Example>
              <Example title="配置表单" name="SettingsGroup · FormRow">
                <SettingsGroup title="清单偏好">
                  <div className="tk-panel-body">
                    <FormRow label="清单名称">
                      <input
                        className="tk-input"
                        value={title}
                        onChange={(event) => setTitle(event.target.value)}
                      />
                    </FormRow>
                  </div>
                </SettingsGroup>
              </Example>
              <Example title="列表与详情" name="DetailLayout · StatCard">
                <div className="w-full">
                  <DetailLayout
                    list={topics.slice(0, 3).map((item) => (
                      <button
                        key={item.value}
                        className="tk-detail-choice"
                        aria-pressed={item.value === topic}
                        onClick={() => setTopic(item.value)}
                      >
                        {item.label}
                      </button>
                    ))}
                  >
                    <StatCard title="当前分类" value={topic} />
                  </DetailLayout>
                </div>
              </Example>
            </>
          )}
          {tab === "桌面交互" && (
            <>
              <Example title="右键与浮层" name="ContextMenu · Popover">
                <ContextMenu
                  className="tk-secondary-button"
                  label="右键试用"
                  onActivate={() => setToast("可用右键或 Shift + F10 打开菜单")}
                  items={[
                    { label: "查看清单", onSelect: () => setTab("数据展示") },
                    { label: "编辑偏好", onSelect: () => setTab("页面布局") },
                  ]}
                >
                  右键试用
                </ContextMenu>
                <Popover label="快速偏好" button="快速偏好">
                  <Switch label="显示摘要" checked={checked} onChange={setChecked} />
                </Popover>
              </Example>
              <Example title="行内编辑" name="EditableText · TagInput">
                <EditableText value={title || "未命名"} label="重命名清单" onSave={setTitle} />
                <TagInput
                  label="清单标签"
                  value={tags}
                  onChange={setTags}
                  suggestions={topics.map((x) => x.label)}
                />
              </Example>
              <Example title="颜色与快捷键" name="ColorPicker · ShortcutRecorder">
                <ColorPicker
                  label="示例颜色"
                  value={color}
                  options={["#def5e6", "#fff3cd", "#eee7ff"].map((v, i) => ({
                    label: ["薄荷", "淡黄", "淡紫"][i],
                    value: v,
                    color: v,
                  }))}
                  onChange={setColor}
                />
                <ShortcutRecorder
                  label="录入快捷键"
                  value={hotkey}
                  conflicts={["Ctrl+K"]}
                  onChange={setHotkey}
                />
              </Example>
              <Example title="拖动分隔线" name="SplitPane · ResizablePanel">
                <ResizablePanel className="w-full" label="示例高度" initial={140}>
                  <SplitPane label="示例宽度" first={<div className="rounded-md bg-slate-50 p-3">清单</div>}>
                    <div style={{ background: color }} className="rounded-md p-3">
                      {title}
                    </div>
                  </SplitPane>
                </ResizablePanel>
              </Example>
            </>
          )}
        </Tabs>
        <Dialog
          open={panel === "dialog"}
          title="编辑名称"
          onClose={close}
          footer={
            <>
              <Button variant="secondary" onClick={close}>
                取消
              </Button>
              <Button
                disabled={!draft.trim()}
                onClick={() => {
                  setTitle(draft.trim())
                  close()
                  setToast("名称已更新")
                }}
              >
                保存
              </Button>
            </>
          }
        >
          <label className="grid gap-2">
            清单名称
            <input
              data-initial-focus
              className="tk-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
        </Dialog>
        <ConfirmDialog
          open={panel === "confirm"}
          title="移除示例？"
          description="将清空本页的示例名称。"
          onCancel={close}
          onConfirm={() => {
            setTitle("")
            close()
            setToast("示例已移除")
          }}
        />
        <SidePanel open={panel === "side"} title="网页详情" onClose={close}>
          <h3 className="mb-3 text-base font-semibold">{title || "未命名"}</h3>
          <SelectMenu label="详情分类" value={topic} options={topics} onChange={setTopic} />
        </SidePanel>
        <CommandPalette
          open={panel === "commands"}
          onClose={close}
          commands={sections.map((s) => ({
            id: s.value,
            label: s.label,
            run: () => setTab(s.value),
            icon: <Folder size={16} />,
          }))}
        />
        <Toast message={toast} onClose={() => setToast("")} />
      </div>
    </TooltipScope>
  )
}
