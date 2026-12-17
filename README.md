# gh-mirror-worker

GitHub 加速反代 Worker(ES Module 格式)。GitPort GitHub 的镜像源之一,独立仓库,由 Cloudflare 从 GitHub 自动构建部署。

## 部署(Cloudflare ← GitHub)

1. 把本仓库推上 GitHub;
2. Cloudflare Dashboard → Workers & Pages → Create → Workers → **Connect to Git**(选本仓库);
3. 构建配置保持默认即可(仓库根的 `wrangler.toml` 已指明入口 `worker.js`);
4. 部署完成后得到 `https://<名字>.<子域>.workers.dev`,可再绑定自有域名。

改代码 = 推 GitHub,Cloudflare 自动重新部署。

## 用法

把 `https://<名字>.<子域>.workers.dev` 粘进 GitPort GitHub 的「我的镜像」。
镜像语法:`https://<worker>/https://github.com/owner/repo/releases/download/...`。

## 行为要点

- 只反代 GitHub 系域名(白名单见代码),其余 400;
- GET/HEAD、无凭据、非 git 协议的响应进边缘缓存;
- 带 Range 的请求未命中时回源拉完整文件:一条流 tee 分岔,一支完整写缓存(30 天 TTL,代码定死),一支切片吐 206;
- 带凭据(Authorization/Cookie)的请求绝不入缓存也不读缓存;
- git 智能协议(info/refs、git-upload-pack)不入缓存,保证 clone 拿到新鲜引用。
