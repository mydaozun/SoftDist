-- GitHub 自动跟随：填写 owner/repo 后，服务端每次返回清单时都解析最新 Release
-- 留空表示使用固定下载链接（download_url 原值）
ALTER TABLE apps ADD COLUMN github_repo TEXT NOT NULL DEFAULT '';
