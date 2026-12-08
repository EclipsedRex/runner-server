/**
 * 跑腿小程序登录示例后端（零依赖）
 *
 * 启动：
 *   node server/index.js
 *
 * 环境变量：
 *   PORT=3000                 服务端口
 *   APPID=wx...               小程序 AppID
 *   APPSECRET=...             小程序 AppSecret（只能放在服务端）
 *   DEV_FAKE_LOGIN=1          不校验微信 code，直接生成模拟 openid（本地联调）
 *
 * 提供的接口：
 *   POST /auth/login      { code }            -> { token, expireAt, user }
 *   GET  /auth/profile                         -> { user }
 *   POST /auth/profile    { nickname, avatar } -> { user }
 *   POST /auth/avatar     multipart file       -> { url }
 *   POST /auth/logout                          -> {}
 *   GET  /uploads/<file>                       静态头像
 *
 * 说明：示例使用内存存储，重启后用户与登录态会丢失，仅用于开发联调。
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const APPID = process.env.APPID || '';
const APPSECRET = process.env.APPSECRET || '';
const DEV_FAKE_LOGIN = process.env.DEV_FAKE_LOGIN === '1' || !APPSECRET;
const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MAX_BODY = 8 * 1024 * 1024;

const usersByOpenid = new Map();
const usersById = new Map();
const sessions = new Map();

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ------------------------------- 工具函数 ------------------------------- */

function json(res, statusCode, body) {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function ok(res, data = {}) {
  json(res, 200, { code: 0, message: 'ok', data });
}

function fail(res, statusCode, code, message) {
  json(res, statusCode, { code, message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return {};
  }
}

function getSession(req) {
  const header = req.headers.authorization || '';
  const matched = /^Bearer\s+(.+)$/i.exec(header);
  if (!matched) return null;
  const token = matched[1].trim();
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expireAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    nickname: user.nickname,
    avatar: user.avatar,
    phone: user.phone,
    credit: user.credit,
    intro: user.intro,
    profileCompleted: user.profileCompleted,
  };
}

function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host || `localhost:${PORT}`}`;
}

/** 用 code 换取微信 openid（真实模式） */
function wechatSession(code) {
  if (DEV_FAKE_LOGIN) {
    const hash = crypto.createHash('md5').update(code || 'dev-code').digest('hex');
    return Promise.resolve({ openid: `dev_${hash.slice(0, 12)}`, session_key: 'dev_session_key' });
  }
  const url =
    'https://api.weixin.qq.com/sns/jscode2session' +
    `?appid=${encodeURIComponent(APPID)}` +
    `&secret=${encodeURIComponent(APPSECRET)}` +
    `&js_code=${encodeURIComponent(code)}` +
    '&grant_type=authorization_code';

  return new Promise((resolve, reject) => {
    https
      .get(url, (resp) => {
        let raw = '';
        resp.on('data', (chunk) => {
          raw += chunk;
        });
        resp.on('end', () => {
          try {
            const data = JSON.parse(raw);
            if (data.errcode) {
              reject(new Error(data.errmsg || '微信登录失败'));
            } else if (!data.openid) {
              reject(new Error('微信未返回 openid'));
            } else {
              resolve(data);
            }
          } catch (e) {
            reject(new Error('微信接口返回异常'));
          }
        });
      })
      .on('error', reject);
  });
}

function createUser(openid) {
  const suffix = openid.slice(-4).toUpperCase();
  const user = {
    id: `u_${crypto.randomBytes(6).toString('hex')}`,
    openid,
    nickname: `跑腿用户${suffix}`,
    avatar: '',
    phone: '',
    credit: 100,
    intro: '',
    profileCompleted: false,
    createdAt: Date.now(),
  };
  usersByOpenid.set(openid, user);
  usersById.set(user.id, user);
  return user;
}

function createSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  const expireAt = Date.now() + TOKEN_TTL;
  sessions.set(token, { userId: user.id, expireAt });
  return { token, expireAt, user: publicUser(user) };
}

/* ------------------------------- 头像上传 ------------------------------- */

function parseMultipart(buffer, contentType) {
  const matched = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!matched) return null;
  const boundary = `--${matched[1] || matched[2]}`;
  const boundaryBuf = Buffer.from(boundary);
  const start = buffer.indexOf(boundaryBuf);
  if (start < 0) return null;
  const headerStart = start + boundaryBuf.length;
  const headerEnd = buffer.indexOf('\r\n\r\n', headerStart);
  if (headerEnd < 0) return null;
  const headers = buffer.slice(headerStart, headerEnd).toString('utf8');
  const dataStart = headerEnd + 4;
  const dataEnd = buffer.indexOf(Buffer.from(`\r\n${boundary}`), dataStart);
  if (dataEnd < 0) return null;
  return { headers, data: buffer.slice(dataStart, dataEnd) };
}

function extensionOf(headers) {
  const type = /content-type:\s*([^\r\n]+)/i.exec(headers || '');
  const mime = type ? type[1].trim().toLowerCase() : '';
  if (mime.indexOf('jpeg') > -1 || mime.indexOf('jpg') > -1) return 'jpg';
  if (mime.indexOf('webp') > -1) return 'webp';
  if (mime.indexOf('gif') > -1) return 'gif';
  return 'png';
}

function mimeOf(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

/* -------------------------------- 路由 -------------------------------- */

async function handleLogin(req, res) {
  const body = await readJson(req);
  const code = String(body.code || '').trim();
  if (!code) return fail(res, 400, 40001, '缺少微信登录 code');

  let wxSession;
  try {
    wxSession = await wechatSession(code);
  } catch (err) {
    return fail(res, 400, 40002, err.message || '微信登录失败');
  }

  const user = usersByOpenid.get(wxSession.openid) || createUser(wxSession.openid);
  return ok(res, createSession(user));
}

function handleGetProfile(req, res) {
  const session = getSession(req);
  if (!session) return fail(res, 401, 40101, '登录已过期，请重新登录');
  const user = usersById.get(session.userId);
  if (!user) return fail(res, 401, 40102, '用户不存在');
  return ok(res, { user: publicUser(user) });
}

async function handleUpdateProfile(req, res) {
  const session = getSession(req);
  if (!session) return fail(res, 401, 40101, '登录已过期，请重新登录');
  const user = usersById.get(session.userId);
  if (!user) return fail(res, 401, 40102, '用户不存在');

  const body = await readJson(req);
  const nickname = String(body.nickname || '').trim();
  if (!nickname || nickname.length > 20) {
    return fail(res, 400, 40003, '昵称需为 1-20 个字符');
  }
  const avatar = String(body.avatar || '').trim();
  if (avatar && !/^https?:\/\//.test(avatar) && avatar.indexOf('/uploads/') !== 0) {
    return fail(res, 400, 40004, '头像地址不合法');
  }

  user.nickname = nickname;
  if (avatar) user.avatar = avatar;
  user.profileCompleted = true;
  return ok(res, { user: publicUser(user) });
}

async function handleAvatar(req, res) {
  const session = getSession(req);
  if (!session) return fail(res, 401, 40101, '登录已过期，请重新登录');
  const user = usersById.get(session.userId);
  if (!user) return fail(res, 401, 40102, '用户不存在');

  const buffer = await readBody(req);
  const part = parseMultipart(buffer, req.headers['content-type']);
  if (!part || !part.data.length) return fail(res, 400, 40005, '未收到头像文件');
  if (part.data.length > 4 * 1024 * 1024) return fail(res, 400, 40006, '头像不能超过 4MB');

  const filename = `avatar_${user.id}_${Date.now()}.${extensionOf(part.headers)}`;
  await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), part.data);
  return ok(res, { url: `${originOf(req)}/uploads/${filename}` });
}

function handleLogout(req, res) {
  const session = getSession(req);
  if (session) sessions.delete(session.token);
  return ok(res);
}

function serveUpload(req, res, pathname) {
  const name = path.basename(decodeURIComponent(pathname.slice('/uploads/'.length)));
  const file = path.join(UPLOAD_DIR, name);
  if (!file.startsWith(UPLOAD_DIR)) return fail(res, 400, 40007, '非法路径');

  fs.readFile(file, (err, data) => {
    if (err) return fail(res, 404, 40401, '文件不存在');
    res.writeHead(200, {
      'Content-Type': mimeOf(file),
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || '').split('?')[0];

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return ok(res, { status: 'ok', mode: DEV_FAKE_LOGIN ? 'dev' : 'wechat' });
    }
    if (req.method === 'POST' && pathname === '/auth/login') {
      return await handleLogin(req, res);
    }
    if (req.method === 'GET' && pathname === '/auth/profile') {
      return handleGetProfile(req, res);
    }
    if (req.method === 'POST' && pathname === '/auth/profile') {
      return await handleUpdateProfile(req, res);
    }
    if (req.method === 'POST' && pathname === '/auth/avatar') {
      return await handleAvatar(req, res);
    }
    if (req.method === 'POST' && pathname === '/auth/logout') {
      return handleLogout(req, res);
    }
    if (req.method === 'GET' && pathname.indexOf('/uploads/') === 0) {
      return serveUpload(req, res, pathname);
    }
    return fail(res, 404, 40400, '接口不存在');
  } catch (err) {
    console.error('[server]', err);
    return fail(res, 500, 50000, '服务器内部错误');
  }
});

server.listen(PORT, () => {
  console.log(`跑腿登录服务已启动: http://localhost:${PORT}`);
  console.log(`模式: ${DEV_FAKE_LOGIN ? 'DEV_FAKE_LOGIN（无需 AppSecret）' : '真实微信登录'}`);
  if (!APPID && DEV_FAKE_LOGIN) {
    console.log('提示: 设置 APPID / APPSECRET 并去掉 DEV_FAKE_LOGIN 即可使用真实微信登录');
  }
});
