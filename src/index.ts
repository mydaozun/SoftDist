export interface Env {
  DB: D1Database;
  ADMIN_TOKEN: string;
  ASSETS: Fetcher;
  /** 可选：配置后 GitHub API 额度从 60 次/小时提升到 5000 次/小时 */
  GITHUB_TOKEN?: string;
}

type InstallerType = 'auto' | 'msi' | 'exe' | 'ps1' | 'msix' | 'zip' | 'msstore' | 'none';

interface AppRow {
  id: number;
  name: string;
  version: string;
  description: string;
  download_url: string;
  installer_type: string;
  silent_args: string;
  install_dir: string;
  sha256: string;
  category: string;
  github_repo: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const INSTALLER_TYPES: InstallerType[] = ['auto', 'msi', 'exe', 'ps1', 'msix', 'zip', 'msstore', 'none'];
const MAX_BODY_BYTES = 32 * 1024;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function fail(message: string, status = 400): Response {
  return json({ ok: false, error: message }, status);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 常量时间比较，避免通过响应耗时猜测 Token */
async function tokensMatch(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const expected = (env.ADMIN_TOKEN ?? '').trim();
  if (!token || !expected) return false;
  return tokensMatch(token, expected);
}

function toApi(row: AppRow, resolved?: ResolvedSource | null) {
  return {
    id: row.id,
    name: row.name,
    version: resolved ? resolved.version : row.version,
    description: row.description,
    downloadUrl: resolved ? resolved.downloadUrl : row.download_url,
    installerType: row.installer_type,
    silentArgs: row.silent_args,
    installDir: row.install_dir,
    sha256: resolved ? resolved.sha256 || row.sha256 : row.sha256,
    category: row.category,
    githubRepo: row.github_repo || '',
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isAllowedSource(value: string): boolean {
  if (/^https?:\/\//i.test(value)) return true;
  if (/^\\\\[\w.$-]+\\/.test(value)) return true; // UNC 共享路径
  if (/^[a-zA-Z]:\\/.test(value)) return true; // 本地绝对路径
  return false;
}

/* ---------------------------------------------------------------- GitHub Release */

const GH_API = 'https://api.github.com';
const GH_CACHE_TTL = 600; // 秒，避免客户端每次拉清单都打满 GitHub API 额度

/** 同一 isolate 内的短缓存，Cache API 不可用时也能挡住高频请求 */
const memoryReleases = new Map<string, { expiresAt: number; release: GitHubRelease }>();

interface GitHubRef {
  owner: string;
  repo: string;
  /** 空字符串表示跟随最新 Release */
  tag: string;
  /** 已经是 /releases/download/<tag>/<file> 直链，无需解析 */
  directAsset: boolean;
}

interface GitHubAsset {
  name: string;
  url: string;
  size: number;
  digest: string;
}

interface GitHubRelease {
  tag: string;
  version: string;
  publishedAt: string;
  assets: GitHubAsset[];
}

interface ResolvedSource {
  version: string;
  downloadUrl: string;
  sha256: string;
  assetName: string;
}

/** 解析 github.com 仓库地址：/owner/repo、/releases、/releases/latest、/releases/tag/<tag>、/releases/download/<tag>/<file> */
function parseGitHubRef(value: string): GitHubRef | null {
  if (!/^https?:\/\//i.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'github.com') return null;

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;

  const rest = segments.slice(2);
  if (rest.length === 0) return { owner, repo, tag: '', directAsset: false };

  const section = rest[0].toLowerCase();
  if (section !== 'releases') return null; // /issues、/tree/... 等不是软件源

  if (rest.length === 1) return { owner, repo, tag: '', directAsset: false };

  const kind = rest[1].toLowerCase();
  if (kind === 'latest') return { owner, repo, tag: '', directAsset: false };
  if (kind === 'tag' && rest[2]) {
    return { owner, repo, tag: decodeURIComponent(rest[2]), directAsset: false };
  }
  if (kind === 'download' && rest.length >= 4) {
    return { owner, repo, tag: decodeURIComponent(rest[2]), directAsset: true };
  }

  return null;
}

function splitRepoSlug(slug: string): { owner: string; repo: string } | null {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(slug.trim());
  return match ? { owner: match[1], repo: match[2] } : null;
}

/** Release 的 tag 作为版本号：去掉前缀 v，例如 v1.2.3 → 1.2.3 */
function versionFromTag(tag: string): string {
  return tag.trim().replace(/^v(?=\d)/i, '').slice(0, 50);
}

function normalizeDigest(value: unknown): string {
  const text = String(value ?? '').toLowerCase();
  const match = /^sha256:([0-9a-f]{64})$/.exec(text);
  return match ? match[1] : '';
}

/** 安装类型对应的首选扩展名，用于在多产物 Release 里挑对安装包 */
function preferredExtension(type: string): string {
  switch (type) {
    case 'msi':
      return '.msi';
    case 'msix':
      return '.msix';
    case 'zip':
      return '.zip';
    case 'ps1':
      return '.ps1';
    case 'exe':
      return '.exe';
    default:
      return '';
  }
}

function installerTypeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.msi')) return 'msi';
  if (lower.endsWith('.msix') || lower.endsWith('.appx')) return 'msix';
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.ps1')) return 'ps1';
  return 'exe';
}

/** 给 Release 里的每个产物打分，只取 Windows 安装包，忽略校验文件、符号包和非 Windows 产物 */
function scoreAsset(asset: GitHubAsset, preferredExt: string): number {
  const name = asset.name.toLowerCase();
  const extMatch = name.match(/\.[a-z0-9]+$/);
  const ext = extMatch ? extMatch[0] : '';

  let score = 0;
  if (ext === '.exe') score += 60;
  else if (ext === '.msi') score += 55;
  else if (ext === '.msix' || ext === '.appx') score += 50;
  else if (ext === '.zip') score += 30;
  else score -= 80;

  if (preferredExt && ext === preferredExt) score += 40;
  if (/(win|windows)/.test(name)) score += 25;
  if (/(x64|amd64|x86_64|64bit)/.test(name)) score += 15;
  if (/(x86|ia32|32bit|386)/.test(name)) score -= 15;
  if (/(arm64|aarch64)/.test(name)) score -= 10;
  if (/(setup|installer|install)/.test(name)) score += 10;
  if (/(symbols|\.pdb|debug)/.test(name)) score -= 120;
  if (/(\.blockmap|\.sig|\.sha\d*|\.asc|checksums?\.txt|latest\.ya?ml)$/.test(name)) score -= 150;

  return score;
}

function pickAsset(assets: GitHubAsset[], preferredExt: string): GitHubAsset | null {
  const usable = assets.filter((asset) => asset.name && asset.url);
  if (!usable.length) return null;

  const ranked = usable
    .map((asset) => ({ asset, score: scoreAsset(asset, preferredExt) }))
    .sort((a, b) => b.score - a.score);

  return ranked[0].score > 0 ? ranked[0].asset : null;
}

function normalizeRelease(data: unknown): GitHubRelease | null {
  const list = Array.isArray(data) ? data : [data];
  const raw = list.find((item) => item && typeof item === 'object' && (item as Record<string, unknown>).tag_name && !(item as Record<string, unknown>).draft);
  if (!raw) return null;

  const record = raw as Record<string, unknown>;
  const tag = String(record.tag_name);
  const assetsRaw = Array.isArray(record.assets) ? record.assets : [];

  return {
    tag,
    version: versionFromTag(tag),
    publishedAt: String(record.published_at ?? ''),
    assets: assetsRaw
      .map((item) => {
        const asset = (item ?? {}) as Record<string, unknown>;
        return {
          name: String(asset.name ?? ''),
          url: String(asset.browser_download_url ?? ''),
          size: Number(asset.size ?? 0),
          digest: normalizeDigest(asset.digest),
        };
      })
      .filter((asset) => asset.name && asset.url),
  };
}

async function cacheGetJson(key: string): Promise<unknown | null> {
  try {
    const hit = await caches.default.match(key);
    if (hit) return await hit.json();
  } catch {
    /* 缓存不可用时直接走接口 */
  }
  return null;
}

async function cachePutJson(key: string, value: unknown): Promise<void> {
  try {
    await caches.default.put(
      key,
      new Response(JSON.stringify(value), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${GH_CACHE_TTL}` },
      })
    );
  } catch {
    /* 忽略缓存写入失败 */
  }
}

async function rememberRelease(key: string, release: GitHubRelease): Promise<void> {
  if (memoryReleases.size > 200) memoryReleases.clear();
  memoryReleases.set(key, { expiresAt: Date.now() + GH_CACHE_TTL * 1000, release });
  await cachePutJson(key, release);
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * 不消耗 api.github.com 额度的兜底：
 * 1) /releases/latest 的 302 重定向里取 tag
 * 2) 解析 /releases/expanded_assets/<tag> 页面里的安装包链接
 */
async function fetchReleaseFromHtml(
  owner: string,
  repo: string,
  tag: string
): Promise<{ ok: true; release: GitHubRelease } | { ok: false; error: string }> {
  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; soft-dist)', Accept: 'text/html' };
  let resolvedTag = tag;

  if (!resolvedTag) {
    let redirect: Response;
    try {
      redirect = await fetch(`https://github.com/${owner}/${repo}/releases/latest`, { headers, redirect: 'manual' });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const location = redirect.headers.get('location') ?? '';
    const match = /\/releases\/tag\/([^/?#]+)/.exec(location);
    if (!match) {
      return {
        ok: false,
        error: redirect.status === 404 ? '仓库不存在或没有发布 Release' : `无法解析最新 Release（HTTP ${redirect.status}）`,
      };
    }
    resolvedTag = safeDecode(match[1]);
  }

  let html: string;
  try {
    const response = await fetch(
      `https://github.com/${owner}/${repo}/releases/expanded_assets/${encodeURIComponent(resolvedTag)}`,
      { headers }
    );
    if (!response.ok) return { ok: false, error: `读取 Release 资产列表失败（HTTP ${response.status}）` };
    html = await response.text();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const assets: GitHubAsset[] = [];
  const seen = new Set<string>();
  const linkPattern = /href="([^"]*\/releases\/download\/[^"]+)"/g;

  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(html)) !== null) {
    const href = match[1];
    const segments = safeDecode(href).split('/').filter(Boolean);
    const index = segments.lastIndexOf('download');
    if (index < 0 || segments[index - 1] !== 'releases') continue;
    if (segments[index + 1] !== resolvedTag) continue;

    const name = segments[segments.length - 1];
    if (!name || seen.has(name)) continue;
    seen.add(name);

    assets.push({
      name,
      url: href.startsWith('http') ? href : `https://github.com${href}`,
      size: 0,
      digest: '',
    });
  }

  if (!assets.length) return { ok: false, error: `Release ${resolvedTag} 没有可下载的资产` };

  return {
    ok: true,
    release: {
      tag: resolvedTag,
      version: versionFromTag(resolvedTag),
      publishedAt: '',
      assets,
    },
  };
}

async function fetchRelease(
  owner: string,
  repo: string,
  tag: string,
  env: Env
): Promise<{ ok: true; release: GitHubRelease } | { ok: false; error: string }> {
  const cacheKey = `https://github-release.cache/${owner.toLowerCase()}/${repo.toLowerCase()}/${tag ? encodeURIComponent(tag) : 'latest'}`;

  const inMemory = memoryReleases.get(cacheKey);
  if (inMemory && inMemory.expiresAt > Date.now()) return { ok: true, release: inMemory.release };

  const cachedRelease = await cacheGetJson(cacheKey);
  if (cachedRelease) {
    const release = cachedRelease as GitHubRelease;
    await rememberRelease(cacheKey, release);
    return { ok: true, release };
  }

  const headers: Record<string, string> = {
    'User-Agent': 'soft-dist',
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = (env.GITHUB_TOKEN ?? '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  // 没有正式 Release 时（只发了预发布），退回最近一次 Release
  const endpoints = tag
    ? [`${GH_API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`]
    : [`${GH_API}/repos/${owner}/${repo}/releases/latest`, `${GH_API}/repos/${owner}/${repo}/releases?per_page=1`];

  let lastError = '该仓库没有发布 Release';

  for (const endpoint of endpoints) {
    let response: Response;
    try {
      response = await fetch(endpoint, { headers });
    } catch (error) {
      return { ok: false, error: `无法连接 GitHub：${error instanceof Error ? error.message : String(error)}` };
    }

    // 未认证额度（60 次/小时，按出口 IP 计）被打满时，改用不消耗额度的页面解析
    if (response.status === 403 || response.status === 429) {
      const fallback = await fetchReleaseFromHtml(owner, repo, tag);
      if (fallback.ok) {
        await rememberRelease(cacheKey, fallback.release);
        return fallback;
      }
      const remaining = response.headers.get('x-ratelimit-remaining');
      return {
        ok: false,
        error:
          remaining === '0'
            ? `GitHub API 调用次数已达上限，且页面解析也没能取到安装包：${fallback.error}`
            : `GitHub 拒绝访问（HTTP ${response.status}）：${fallback.error}`,
      };
    }

    if (response.status === 404) {
      lastError = tag ? `没有找到 Release ${tag}` : '该仓库没有发布 Release（或仓库不存在）';
      continue;
    }

    if (!response.ok) return { ok: false, error: `GitHub 接口返回 HTTP ${response.status}` };

    const release = normalizeRelease((await response.json()) as unknown);
    if (!release) {
      lastError = '该仓库没有可用的 Release';
      continue;
    }

    await rememberRelease(cacheKey, release);
    return { ok: true, release };
  }

  return { ok: false, error: lastError };
}

/** 读取清单时解析「跟随最新」的软件：拿到最新版本号与安装包直链 */
async function resolveFollowedRelease(row: AppRow, env: Env): Promise<ResolvedSource | null> {
  const slug = splitRepoSlug(row.github_repo ?? '');
  if (!slug) return null;

  const result = await fetchRelease(slug.owner, slug.repo, '', env);
  if (!result.ok) return null;

  const asset = pickAsset(result.release.assets, preferredExtension(row.installer_type));
  if (!asset) return null;

  return {
    version: result.release.version,
    downloadUrl: asset.url,
    sha256: asset.digest,
    assetName: asset.name,
  };
}

/**
 * 保存时处理 GitHub 链接：
 * - 仓库地址（/owner/repo、/releases、/releases/latest）→ 记录 github_repo，跟随最新 Release
 * - /releases/tag/<tag> → 解析一次，固定为该版本的安装包直链
 * - /releases/download/<tag>/<文件> → 本身就是直链，只补版本号
 */
async function applyGitHubLink(
  input: Partial<AppInput>,
  existing: AppRow | null,
  env: Env
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ref = parseGitHubRef(input.downloadUrl ?? '');
  if (!ref) {
    input.githubRepo = '';
    return { ok: true };
  }

  if (ref.directAsset) {
    input.githubRepo = '';
    if (!input.version) input.version = versionFromTag(ref.tag);
    return { ok: true };
  }

  const slug = `${ref.owner}/${ref.repo}`;
  const result = await fetchRelease(ref.owner, ref.repo, ref.tag, env);

  if (!result.ok) {
    // 解析失败但仓库没变时沿用旧的可下载链接，避免因网络或额度问题卡住其它字段的保存
    const keepOld =
      existing &&
      (existing.github_repo ?? '').toLowerCase() === slug.toLowerCase() &&
      Boolean(existing.download_url);

    if (keepOld && existing) {
      input.githubRepo = existing.github_repo;
      input.downloadUrl = existing.download_url;
      if (!input.version) input.version = existing.version;
      return { ok: true };
    }

    return { ok: false, error: `无法读取 GitHub Release：${result.error}` };
  }

  const preferredExt = preferredExtension(input.installerType ?? existing?.installer_type ?? 'auto');
  const asset = pickAsset(result.release.assets, preferredExt);
  if (!asset) {
    return { ok: false, error: `Release ${result.release.tag} 中没有可用的 Windows 安装包，可改用安装包直链` };
  }

  input.downloadUrl = asset.url;
  input.version = result.release.version;

  if (ref.tag) {
    input.githubRepo = '';
    if (!input.sha256) input.sha256 = asset.digest;
  } else {
    input.githubRepo = slug;
    // 跟随最新版本时哈希随 Release 变化，由清单接口实时下发，避免存下过期哈希
    input.sha256 = '';
  }

  return { ok: true };
}


interface AppInput {
  name: string;
  version: string;
  description: string;
  downloadUrl: string;
  installerType: InstallerType;
  silentArgs: string;
  installDir: string;
  sha256: string;
  category: string;
  /** owner/repo，非空表示每次下发清单时解析该仓库的最新 Release */
  githubRepo: string;
  enabled: boolean;
}

function parseInput(raw: unknown, partial: boolean): { ok: true; value: Partial<AppInput> } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null) return { ok: false, error: '请求体必须是 JSON 对象' };
  const body = raw as Record<string, unknown>;
  const out: Partial<AppInput> = {};

  if (body.name !== undefined || !partial) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 100) return { ok: false, error: '软件名称长度需在 1-100 字符之间' };
    out.name = name;
  }

  if (body.version !== undefined || !partial) {
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    if (version.length > 50) return { ok: false, error: '版本号不能超过 50 字符' };
    out.version = version;
  }

  if (body.description !== undefined) {
    const desc = typeof body.description === 'string' ? body.description.trim() : '';
    if (desc.length > 500) return { ok: false, error: '描述不能超过 500 字符' };
    out.description = desc;
  } else if (!partial) {
    out.description = '';
  }

  if (body.downloadUrl !== undefined || !partial) {
    const url = typeof body.downloadUrl === 'string' ? body.downloadUrl.trim() : '';
    if (!url) return { ok: false, error: '下载链接不能为空' };
    if (url.length > 2000) return { ok: false, error: '下载链接过长' };
    if (!isAllowedSource(url)) return { ok: false, error: '下载链接只支持 http(s)://、\\\\共享路径 或 C:\\ 本地路径' };
    out.downloadUrl = url;
  }

  if (body.installerType !== undefined || !partial) {
    const type = typeof body.installerType === 'string' ? body.installerType.trim().toLowerCase() : 'auto';
    if (!INSTALLER_TYPES.includes(type as InstallerType)) {
      return { ok: false, error: `安装类型必须是 ${INSTALLER_TYPES.join(' / ')}` };
    }
    out.installerType = type as InstallerType;
  }

  if (body.silentArgs !== undefined || !partial) {
    const args = typeof body.silentArgs === 'string' ? body.silentArgs.trim() : '';
    if (args.length > 500) return { ok: false, error: '静默参数不能超过 500 字符' };
    out.silentArgs = args;
  }

  if (body.installDir !== undefined || !partial) {
    const raw = typeof body.installDir === 'string' ? body.installDir.trim() : '';
    if (raw.length > 260) return { ok: false, error: '安装目录不能超过 260 字符' };
    if (raw && !/^[a-zA-Z]:\\/.test(raw) && !/^\\\\[\w.$-]+\\/.test(raw)) {
      return { ok: false, error: '安装目录必须是绝对路径，例如 C:\\APP\\App' };
    }
    let dir = raw;
    if (dir.length > 3) dir = dir.replace(/[\\/]+$/, '');
    out.installDir = dir;
  }

  if (body.sha256 !== undefined || !partial) {
    const sha = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) return { ok: false, error: 'SHA256 必须是 64 位十六进制字符串' };
    out.sha256 = sha;
  }

  if (body.category !== undefined) {
    const category = typeof body.category === 'string' ? body.category.trim() : '';
    if (category.length > 40) return { ok: false, error: '分类不能超过 40 字符' };
    out.category = category;
  } else if (!partial) {
    out.category = '';
  }

  if (body.enabled !== undefined || !partial) {
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    out.enabled = enabled;
  }

  return { ok: true, value: out };
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, error: '请求体过大' };
  if (!text.trim()) return { ok: false, error: '请求体为空' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: '请求体不是合法 JSON' };
  }
}

async function handlePublicList(env: Env, url: URL): Promise<Response> {
  const name = (url.searchParams.get('name') ?? '').trim();
  const stmt = name
    ? env.DB.prepare('SELECT * FROM apps WHERE enabled = 1 AND name LIKE ? ORDER BY name COLLATE NOCASE').bind(`%${name}%`)
    : env.DB.prepare('SELECT * FROM apps WHERE enabled = 1 ORDER BY name COLLATE NOCASE');
  const { results } = await stmt.all<AppRow>();
  const apps = await Promise.all(
    (results ?? []).map(async (row) => toApi(row, await resolveFollowedRelease(row, env)))
  );
  return json({
    ok: true,
    apps,
    fetchedAt: new Date().toISOString(),
  });
}

async function handleAdminList(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare('SELECT * FROM apps ORDER BY name COLLATE NOCASE').all<AppRow>();
  const apps = await Promise.all(
    (results ?? []).map(async (row) => toApi(row, await resolveFollowedRelease(row, env)))
  );
  return json({ ok: true, apps });
}

async function handleCreate(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return fail(body.error);
  const parsed = parseInput(body.value, false);
  if (!parsed.ok) return fail(parsed.error);
  const input = parsed.value as AppInput;

  const github = await applyGitHubLink(input, null, env);
  if (!github.ok) return fail(github.error);

  try {
    const result = await env.DB.prepare(
      `INSERT INTO apps (name, version, description, download_url, installer_type, silent_args, install_dir, sha256, category, github_repo, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        input.name,
        input.version,
        input.description,
        input.downloadUrl,
        input.installerType,
        input.silentArgs,
        input.installDir,
        input.sha256,
        input.category,
        input.githubRepo,
        input.enabled ? 1 : 0
      )
      .run();

    const row = await env.DB.prepare('SELECT * FROM apps WHERE id = ?')
      .bind(result.meta.last_row_id)
      .first<AppRow>();
    return json({ ok: true, app: row ? toApi(row, await resolveFollowedRelease(row, env)) : null }, 201);
  } catch (error) {
    if (String(error).toLowerCase().includes('unique')) return fail('已存在同名软件，请直接编辑该条目', 409);
    throw error;
  }
}

async function handleUpdate(request: Request, env: Env, id: number): Promise<Response> {
  const existing = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first<AppRow>();
  if (!existing) return fail('软件不存在', 404);

  const body = await readJson(request);
  if (!body.ok) return fail(body.error);
  const parsed = parseInput(body.value, true);
  if (!parsed.ok) return fail(parsed.error);
  const patch = parsed.value as Partial<AppInput>;

  if (patch.downloadUrl !== undefined) {
    const github = await applyGitHubLink(patch, existing, env);
    if (!github.ok) return fail(github.error);
  }

  const merged = {
    name: patch.name ?? existing.name,
    version: patch.version ?? existing.version,
    description: patch.description ?? existing.description,
    downloadUrl: patch.downloadUrl ?? existing.download_url,
    installerType: patch.installerType ?? existing.installer_type,
    silentArgs: patch.silentArgs ?? existing.silent_args,
    installDir: patch.installDir ?? existing.install_dir,
    sha256: patch.sha256 ?? existing.sha256,
    category: patch.category ?? existing.category,
    githubRepo: patch.githubRepo ?? existing.github_repo,
    enabled: patch.enabled ?? existing.enabled === 1,
  };

  try {
    await env.DB.prepare(
      `UPDATE apps
          SET name = ?, version = ?, description = ?, download_url = ?, installer_type = ?,
              silent_args = ?, install_dir = ?, sha256 = ?, category = ?, github_repo = ?, enabled = ?,
              updated_at = datetime('now')
        WHERE id = ?`
    )
      .bind(
        merged.name,
        merged.version,
        merged.description,
        merged.downloadUrl,
        merged.installerType,
        merged.silentArgs,
        merged.installDir,
        merged.sha256,
        merged.category,
        merged.githubRepo,
        merged.enabled ? 1 : 0,
        id
      )
      .run();

    const row = await env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first<AppRow>();
    return json({ ok: true, app: row ? toApi(row, await resolveFollowedRelease(row, env)) : null });
  } catch (error) {
    if (String(error).toLowerCase().includes('unique')) return fail('已存在同名软件', 409);
    throw error;
  }
}

async function handleDelete(env: Env, id: number): Promise<Response> {
  const result = await env.DB.prepare('DELETE FROM apps WHERE id = ?').bind(id).run();
  if (!result.meta.changes) return fail('软件不存在', 404);
  return json({ ok: true });
}

/** 管理端粘贴 GitHub 链接时预读最新 Release，用于回填版本号与安装类型 */
async function handleGithubLookup(env: Env, url: URL): Promise<Response> {
  const source = (url.searchParams.get('url') ?? '').trim();
  if (!source) return fail('缺少 url 参数');

  const ref = parseGitHubRef(source);
  if (!ref) return fail('未识别为 GitHub 仓库地址，例如 https://github.com/账号/仓库名');

  const repo = `${ref.owner}/${ref.repo}`;

  if (ref.directAsset) {
    return json({ ok: true, repo, follow: false, tag: ref.tag, version: versionFromTag(ref.tag), asset: null, installerType: 'auto', sha256: '' });
  }

  const result = await fetchRelease(ref.owner, ref.repo, ref.tag, env);
  if (!result.ok) return fail(result.error, 502);

  const asset = pickAsset(result.release.assets, '');
  return json({
    ok: true,
    repo,
    follow: !ref.tag,
    tag: result.release.tag,
    version: result.release.version,
    publishedAt: result.release.publishedAt,
    asset: asset ? { name: asset.name, size: asset.size, downloadUrl: asset.url } : null,
    installerType: asset ? installerTypeFromName(asset.name) : 'auto',
    sha256: asset ? asset.digest : '',
  });
}

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  const path = url.pathname;

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  if (path === '/api/health') {
    return json({ ok: true, service: 'soft-dist', time: new Date().toISOString() });
  }

  // 客户端读取接口（公开，只返回已启用的软件）
  if (path === '/api/apps' && method === 'GET') {
    return handlePublicList(env, url);
  }

  // 管理员登录校验：前端仅用于验证 Token 是否正确，不签发会话
  if (path === '/api/admin/login' && method === 'POST') {
    if (!(await isAuthorized(request, env))) return fail('Token 无效', 401);
    return json({ ok: true });
  }

  if (path.startsWith('/api/admin/')) {
    if (!(await isAuthorized(request, env))) return fail('未授权：缺少或错误的 Bearer Token', 401);

    if (path === '/api/admin/apps') {
      if (method === 'GET') return handleAdminList(env);
      if (method === 'POST') return handleCreate(request, env);
      return fail('方法不允许', 405);
    }

    if (path === '/api/admin/github/release') {
      if (method === 'GET') return handleGithubLookup(env, url);
      return fail('方法不允许', 405);
    }

    const match = path.match(/^\/api\/admin\/apps\/(\d+)$/);
    if (match) {
      const id = Number(match[1]);
      if (method === 'PUT') return handleUpdate(request, env, id);
      if (method === 'DELETE') return handleDelete(env, id);
      return fail('方法不允许', 405);
    }
  }

  return fail('接口不存在', 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }
    try {
      return await route(request, env, url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('no such table')) {
        return fail('数据库尚未初始化，请先执行迁移：npm run db:remote', 500);
      }
      return fail(`服务器内部错误：${message}`, 500);
    }
  },
};
