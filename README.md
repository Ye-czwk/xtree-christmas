# 圣诞树 · 星云圣诞树网站

纯静态网页：Three.js 粒子圣诞树 ↔ 星云双形态、手势控制（张开手散开成星云 / 握拳归回成树）、访客上传照片（云端审核后挂上树）、海报分享与子树系统。

技术栈：Three.js + MediaPipe HandLandmarker（WASM，已随仓库附带）+ WorkBuddy 云数据库（照片审核存储）。

## 目录结构

```
xtree/
├── index.html          # 主页面（树 + 上传 + 海报 + 子树）
├── admin.html          # 管理页（审核 + 批量导入），口令保护
├── photo-store.js      # 云数据库读写（WorkBuddy Cloud SDK）
├── gesture-worker.js   # 手势识别 Worker
├── js/main.js          # 主逻辑
├── css/style.css
└── vendor/             # three.js / MediaPipe（含 wasm 与手势模型，克隆即可跑）
```

## 快速本地预览

仓库不含素材照片，先自备 10 张照片（800px 左右即可，jpg）放入 `xtree/assets/photos/`，命名为 `photo1.jpg` ~ `photo10.jpg`。

```
cd xtree
python -m http.server 8000
# 打开 http://localhost:8000
```

## 部署上线（WorkBuddy 云服务）

1. 把 `xtree/` 目录发布成静态网站（任意静态托管均可）。
2. 开通云数据库，建表：

```sql
create table if not exists public.photos (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  uploader text, message text,
  status text not null default 'pending',
  img text not null
);
grant select, insert, update, delete on public.photos to anon, authenticated;
grant usage, select on sequence public.photos_id_seq to anon, authenticated;
alter table public.photos enable row level security;
create policy "photos_anon_select" on public.photos for select to anon, authenticated using (true);
create policy "photos_anon_insert" on public.photos for insert to anon, authenticated with check (status = 'pending');
create policy "photos_anon_update" on public.photos for update to anon, authenticated using (true) with check (true);
create policy "photos_anon_delete" on public.photos for delete to anon, authenticated using (true);
```

3. 改 `xtree/photo-store.js` 顶部的 `ENDPOINT`（你的部署域名）和 `PUBLISHABLE_KEY`（云服务控制台获取）。
4. 改 `xtree/js/main.js` 顶部 `CONFIG.shareUrl` 为你的访问链接（带 sharecode 参数）。
5. 管理页 `admin.html`：默认口令 `xtree1225`，**上线前务必**把 `admin.html` 里的 `PASS_HASH` 换成你自己口令的 SHA-256 哈希。
6. 在管理页可以：审核（通过/拒绝/撤下/删除）+ 批量导入照片（直接上树，免审核）。

## 安全说明

- 上传免登录，照片先审后上树；RLS 允许 anon 写入（界面级口令保护），如需强安全请接登录模块收紧策略。
- 内置素材照片不在仓库中（隐私），部署者自备。

## 素材版权
- 背景音乐 `assets/jingle-bells-full.mp3`：Kevin MacLeod - Jingle Bells (120bpm)，CC BY 3.0 许可（https://creativecommons.org/licenses/by/3.0/），来源 incompetech.com；旋律本体为 1857 年公有领域曲（James Pierpont）。使用时请保留此署名。
