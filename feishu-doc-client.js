#!/usr/bin/env node
/**
 * Feishu Doc Pro v4.0 - 直接调用飞书 Open API
 * 完全去掉 lark-cli 依赖，改为直接 HTTP 请求
 * 
 * 用法:
 *   node feishu-doc-client.js <command> [options]
 * 
 * 认证:
 *   - UAT: 通过 OAuth 获取 user_access_token，支持缓存与自动刷新
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');

const FEISHU_BASE = 'https://open.feishu.cn/open-apis';

function resolveConfigBaseDir() {
  // 优先使用当前目录下的本地配置（便于项目内提交/共享配置）
  const cwdConfigPath = path.join(process.cwd(), 'publish-config.json');
  if (fs.existsSync(cwdConfigPath)) return process.cwd();

  // 全局安装/任意目录运行时，默认走用户配置目录
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfigHome, 'publish-to-feishu');
}

const CONFIG_BASE_DIR = resolveConfigBaseDir();
const PUBLISH_CONFIG_PATH = path.join(CONFIG_BASE_DIR, 'publish-config.json');
const UAT_CACHE_PATH = path.join(CONFIG_BASE_DIR, '.uat-cache.json');
// 公司共享飞书应用凭证，硬编码以便用户安装后开箱即用，无需自行配置。
// 安全性由两层保障：1) 应用限制仅企业内部员工可授权；2) 读写文档需用户申请 UAT，仅可操作其有权限的文档。
// 如需使用自定义应用，可通过 publish-config.json 或 config --app-id/--app-secret 覆盖。
const DEFAULT_APP_ID = 'cli_a914ecd7df789cee';
const DEFAULT_APP_SECRET = 'b2947aySlMDeAaHs1ukdFdO1U8HJFk5Z';
const DEFAULT_OAUTH_SCOPES = [
  'docx:document',
  'docx:document.block:convert',
  'drive:drive',
  'wiki:wiki',
  'board:whiteboard:node:read',
  'board:whiteboard:node:create',
  'offline_access'
];

const WHITEBOARD_NODES_BATCH_SIZE = 50;
// ============ Token Management ============

function readPublishConfig() {
  try {
    if (!fs.existsSync(PUBLISH_CONFIG_PATH)) {
      return {
        app_id: DEFAULT_APP_ID,
        app_secret: DEFAULT_APP_SECRET
      };
    }
    const parsed = JSON.parse(fs.readFileSync(PUBLISH_CONFIG_PATH, 'utf8'));
    return {
      ...parsed,
      app_id: parsed?.app_id || DEFAULT_APP_ID,
      app_secret: parsed?.app_secret || DEFAULT_APP_SECRET
    };
  } catch {
    return {
      app_id: DEFAULT_APP_ID,
      app_secret: DEFAULT_APP_SECRET
    };
  }
}

function readUatCache() {
  try {
    if (!fs.existsSync(UAT_CACHE_PATH)) return null;
    return JSON.parse(fs.readFileSync(UAT_CACHE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeUatCache(cache) {
  try {
    fs.mkdirSync(path.dirname(UAT_CACHE_PATH), { recursive: true });
    fs.writeFileSync(UAT_CACHE_PATH, JSON.stringify(cache, null, 2));
  } catch (_) {}
}

function parseOAuthScopes(scopesStr) {
  const raw = String(scopesStr || '').trim();
  const parsed = raw
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter(Boolean);
  const scopes = parsed.length > 0 ? parsed : DEFAULT_OAUTH_SCOPES;
  return Array.from(new Set(scopes)).join(' ');
}

function getOAuthAuthorizeUrl(config = readPublishConfig(), state = '', overrides = {}) {
  if (!config.app_id) {
    throw new Error('缺少 app_id，无法生成 OAuth 授权链接');
  }
  const redirectUri = overrides.redirect_uri || 'http://localhost:3000/callback';
  const params = new URLSearchParams({
    app_id: String(config.app_id),
    redirect_uri: redirectUri,
    response_type: 'code',
    state: state || `publish-to-feishu-${Date.now()}`
  });
  const scopes = parseOAuthScopes(overrides.scopes || '');
  if (scopes) params.set('scope', scopes);
  // 授权页官方域名为 accounts.feishu.cn（open.feishu.cn 也可跳转，但此处使用官方示例域名）
  params.delete('app_id');
  params.set('client_id', String(config.app_id));
  return `https://accounts.feishu.cn/open-apis/authen/v1/authorize?${params.toString()}`;
}

function normalizeTokenPayload(result = {}) {
  const payload = result?.data || result || {};
  return {
    access_token: payload.access_token || payload.user_access_token || '',
    refresh_token: payload.refresh_token || '',
    expires_in: Number(payload.expires_in || payload.expire || 0)
  };
}

function formatOAuthError(result = {}) {
  const code = result?.code;
  const msg = result?.msg || result?.message || '';
  const error = result?.error || '';
  const errorDescription = result?.error_description || '';
  return [code !== undefined ? `code=${code}` : '', msg && `msg=${msg}`, error && `error=${error}`, errorDescription && `error_description=${errorDescription}`]
    .filter(Boolean)
    .join(', ') || JSON.stringify(result);
}

async function exchangeCodeForUserToken(code, config = readPublishConfig(), redirectUri = 'http://localhost:3000/callback') {
  if (!config.app_id || !config.app_secret) {
    throw new Error('缺少 app_id/app_secret，无法进行 OAuth 授权换取 token');
  }
  if (!code) {
    throw new Error('code 不能为空');
  }
  const requestBody = {
    grant_type: 'authorization_code',
    code: String(code),
    client_id: String(config.app_id),
    client_secret: String(config.app_secret),
    redirect_uri: redirectUri
  };
  const result = await httpsRequest({
    hostname: 'open.feishu.cn',
    path: '/open-apis/authen/v2/oauth/token',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, JSON.stringify(requestBody));

  if (result.code !== 0) {
    throw new Error(`OAuth code 换取 user_access_token 失败: ${formatOAuthError(result)}`);
  }

  const tokenData = normalizeTokenPayload(result);
  if (!tokenData.access_token) {
    throw new Error('OAuth 返回中缺少 access_token');
  }
  return tokenData;
}

async function refreshUserAccessToken(refreshToken, config = readPublishConfig()) {
  if (!config.app_id || !config.app_secret) {
    throw new Error('缺少 app_id/app_secret，无法刷新 user_access_token');
  }
  if (!refreshToken) {
    throw new Error('refresh_token 为空，无法刷新');
  }

  const requestBody = {
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken),
    client_id: String(config.app_id),
    client_secret: String(config.app_secret)
  };
  const result = await httpsRequest({
    hostname: 'open.feishu.cn',
    path: '/open-apis/authen/v2/oauth/token',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, JSON.stringify(requestBody));

  if (result.code !== 0) {
    throw new Error(`刷新 user_access_token 失败: ${formatOAuthError(result)}`);
  }

  const tokenData = normalizeTokenPayload(result);
  if (!tokenData.access_token) {
    throw new Error('刷新响应中缺少 access_token');
  }
  return tokenData;
}

function persistUserToken(tokenData) {
  const now = Date.now();
  const ttlMs = Math.max(60, Number(tokenData.expires_in || 7200)) * 1000;
  writeUatCache({
    token_type: 'user_access_token',
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token || '',
    expires_in: Number(tokenData.expires_in || 0),
    fetched_at: now,
    expires_at: now + ttlMs
  });
}

async function authorizeWithCode(code, config = readPublishConfig(), redirectUri = 'http://localhost:3000/callback') {
  const tokenData = await exchangeCodeForUserToken(code, config, redirectUri);
  persistUserToken(tokenData);
  return tokenData.access_token;
}

async function getUserAccessToken() {
  const config = readPublishConfig();
  if (!config.app_id || !config.app_secret) {
    throw new Error('缺少 app_id/app_secret，无法获取 user_access_token。请先执行 config 初始化。');
  }

  const cache = readUatCache();
  const now = Date.now();
  if (cache?.access_token && cache?.expires_at && now < cache.expires_at - 60000) {
    return cache.access_token;
  }

  if (cache?.refresh_token) {
    try {
      const refreshed = await refreshUserAccessToken(cache.refresh_token, config);
      persistUserToken(refreshed);
      return refreshed.access_token;
    } catch (e) {
      // 刷新失败时继续走授权提示
    }
  }

  const authUrl = getOAuthAuthorizeUrl(config);
  throw new Error(
    `未找到可用的 user_access_token。请先完成 OAuth 授权：\n` +
    `1) 打开链接并授权：\n${authUrl}\n` +
    `2) 授权回调后获取 code，执行：\n` +
    `   node feishu-doc-client.js auth --code <code>`
  );
}

// ============ HTTP Client ============

async function httpsRequest(options, postData = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const status = res.statusCode || 0;
        const body = String(data || '');
        try {
          if (!body.trim()) {
            if (status >= 200 && status < 300) {
              resolve({ code: 0, msg: 'success', data: {} });
              return;
            }
            reject(new Error(`HTTP ${status} 响应体为空`));
            return;
          }
          resolve(JSON.parse(body));
        } catch (e) {
          const preview = body.length > 200 ? `${body.slice(0, 200)}…` : body;
          reject(new Error(`解析响应失败 (HTTP ${status}): ${preview}`));
        }
      });
    });
    req.on('error', reject);
    if (postData) {
      req.write(postData);
    }
    req.end();
  });
}

// ============ Feishu API Client ============

async function callFeishuAPI(method, apiPath, data = null, useUAT = false, params = {}) {
  const token = await getUserAccessToken();

  const queryParams = Object.keys(params)
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');

  const fullPath = queryParams ? `${apiPath}?${queryParams}` : apiPath;

  const options = {
    hostname: 'open.feishu.cn',
    path: `/open-apis${fullPath}`,
    method: method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  };

  const maxAttempts = 5;
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const reqOptions = {
        hostname: options.hostname,
        path: options.path,
        method: options.method,
        headers: { ...options.headers }
      };
      if (data) {
        const postData = JSON.stringify(data);
        reqOptions.headers['Content-Length'] = Buffer.byteLength(postData);
        return await httpsRequest(reqOptions, postData);
      }
      delete reqOptions.headers['Content-Length'];
      return await httpsRequest(reqOptions);
    } catch (e) {
      lastError = e;
      const msg = String(e?.message || e);
      const retryable = /HTTP 429|HTTP 5\d\d|响应体为空|解析响应失败/.test(msg);
      if (!retryable || attempt === maxAttempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}

// 分页获取所有数据
async function callFeishuAPIAllPages(method, apiPath, useUAT = false, params = {}) {
  const allItems = [];
  let pageToken = null;

  do {
    const queryParams = { ...params };
    if (pageToken) {
      queryParams.page_token = pageToken;
    }

    const result = await callFeishuAPI(method, apiPath, null, useUAT, queryParams);
    
    if (result.code !== 0) {
      throw new Error(`API 调用失败: ${result.msg}`);
    }

    if (result.data?.items) {
      allItems.push(...result.data.items);
    } else if (result.data?.children) {
      allItems.push(...result.data.children);
    }

    pageToken = result.data?.page_token;
  } while (pageToken);

  return allItems;
}

// ============ Markdown ↔ Block Conversion ============

function parseInlineElements(text) {
  // 解析 Markdown 行内格式为飞书 text_run 数组
  // 支持: **bold**, *italic*, ~~strikethrough~~, `code`, [link](url)
  const elements = [];
  // 正则匹配各种行内格式
  const inlineRegex = /(\*\*(.+?)\*\*)|(\*(.+?)\*)|(~~(.+?)~~)|(`(.+?)`)|(\[(.+?)\]\((.+?)\))/g;
  let lastIndex = 0;
  let match;

  while ((match = inlineRegex.exec(text)) !== null) {
    // 前面的纯文本
    if (match.index > lastIndex) {
      elements.push({ text_run: { content: text.slice(lastIndex, match.index) } });
    }

    if (match[1]) {
      // **bold**
      elements.push({ text_run: { content: match[2], text_element_style: { bold: true } } });
    } else if (match[3]) {
      // *italic* - 不是 bold 的
      elements.push({ text_run: { content: match[4], text_element_style: { italic: true } } });
    } else if (match[5]) {
      // ~~strikethrough~~
      elements.push({ text_run: { content: match[6], text_element_style: { strikethrough: true } } });
    } else if (match[7]) {
      // `code`
      elements.push({ text_run: { content: match[8], text_element_style: { code: true, code_style: 1 } } });
    } else if (match[9]) {
      // [link](url)
      elements.push({
        text_run: {
          content: match[10],
          text_element_style: { link: { url: match[11] } }
        }
      });
    }

    lastIndex = match.index + match[0].length;
  }

  // 剩余纯文本
  if (lastIndex < text.length) {
    elements.push({ text_run: { content: text.slice(lastIndex) } });
  }

  return elements.length > 0 ? elements : [{ text_run: { content: text } }];
}

function markdownToBlocks(markdown) {
  const lines = markdown.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 空行跳过
    if (line.trim() === '') {
      i++;
      continue;
    }

    // 标题 (H1-H6)
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      // 飞书只支持 heading1-4，超过的按 heading4 处理
      const blockType = Math.min(level + 2, 6); // 3=heading1, 4=heading2, 5=heading3, 6=heading4
      const headingField = `heading${Math.min(level, 4)}`;
      
      blocks.push({
        block_type: blockType,
        [headingField]: {
          elements: parseInlineElements(text)
        }
      });
      i++;
      continue;
    }

    // 无序列表
    if (line.match(/^(\*|-|\+)\s+/)) {
      blocks.push({
        block_type: 12, // bullet
        bullet: {
          elements: parseInlineElements(line.replace(/^(\*|-|\+)\s+/, ''))
        }
      });
      i++;
      continue;
    }

    // 有序列表
    if (line.match(/^\d+\.\s+/)) {
      blocks.push({
        block_type: 13, // ordered
        ordered: {
          elements: parseInlineElements(line.replace(/^\d+\.\s+/, ''))
        }
      });
      i++;
      continue;
    }

    // 代码块
    if (line.startsWith('```')) {
      const codeLines = [];
      i++; // 跳过开始标记
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // 跳过结束标记
      
      blocks.push({
        block_type: 16, // code
        code: {
          elements: [{ text_run: { content: codeLines.join('\n') } }]
        }
      });
      continue;
    }

    // 普通段落
    const paragraphLines = [line];
    i++;
    while (i < lines.length && 
           lines[i].trim() !== '' && 
           !lines[i].match(/^(#{1,6}\s|(\*|-|\+|\d+\.)\s|```)/)) {
      paragraphLines.push(lines[i]);
      i++;
    }

    blocks.push({
      block_type: 2, // text
      text: {
        elements: parseInlineElements(paragraphLines.join('\n'))
      }
    });
  }

  return blocks;
}

function blocksToMarkdown(blocks) {
  const lines = [];

  for (const block of blocks) {
    switch (block.block_type) {
      case 2: // text
        if (block.text?.elements) {
          lines.push(block.text.elements.map(e => e.text_run?.content || '').join(''));
          lines.push('');
        }
        break;
      
      case 3: // heading1
      case 4: // heading2
      case 5: // heading3
      case 6: // heading4
        const level = block.block_type - 2; // 3->1, 4->2, 5->3, 6->4
        const field = `heading${level}`;
        if (block[field]?.elements) {
          lines.push('#'.repeat(level) + ' ' + block[field].elements.map(e => e.text_run?.content || '').join(''));
          lines.push('');
        }
        break;
      
      case 12: // bullet
        if (block.bullet?.elements) {
          lines.push('- ' + block.bullet.elements.map(e => e.text_run?.content || '').join(''));
        }
        break;
      
      case 13: // ordered
        if (block.ordered?.elements) {
          lines.push('1. ' + block.ordered.elements.map(e => e.text_run?.content || '').join(''));
        }
        break;
      
      case 16: // code
        if (block.code?.elements) {
          lines.push('```');
          lines.push(block.code.elements.map(e => e.text_run?.content || '').join(''));
          lines.push('```');
          lines.push('');
        }
        break;
      
      case 27: // image
        if (block.image?.token) {
          lines.push(`![image](#block-${block.block_id})`);
          lines.push('');
        }
        break;
      
      case 23: // file
        if (block.file?.name) {
          lines.push(`[📁 ${block.file.name}](#block-${block.block_id})`);
          lines.push('');
        }
        break;
    }
  }

  return lines.join('\n');
}

// ============ Image Size Helper ============

function getImageHeightFromFile(imagePath, targetWidth) {
  const buf = fs.readFileSync(imagePath);
  let actualWidth = 0, actualHeight = 0;
  
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    // JPEG
    let offset = 2;
    while (offset < buf.length) {
      if (buf[offset] !== 0xFF) break;
      const marker = buf[offset + 1];
      if (marker === 0xC0 || marker === 0xC2) {
        actualHeight = buf[offset + 5] << 8 | buf[offset + 6];
        actualWidth = buf[offset + 7] << 8 | buf[offset + 8];
        break;
      }
      const segLen = buf[offset + 2] << 8 | buf[offset + 3];
      offset += 2 + segLen;
    }
  } else if (buf[0] === 0x89 && buf[1] === 0x50) {
    // PNG
    actualWidth = buf[16] << 24 | buf[17] << 16 | buf[18] << 8 | buf[19];
    actualHeight = buf[20] << 24 | buf[21] << 16 | buf[22] << 8 | buf[23];
  }
  
  if (actualWidth > 0 && actualHeight > 0) {
    return Math.round(targetWidth * actualHeight / actualWidth);
  }
  return -1;
}

// ============ Document Operations ============

async function searchDoc(query, useUAT = true, extraParams = {}) {
  const result = await callFeishuAPI('POST', '/search/v2/doc_wiki/search', {
    query,
    page_size: 20,
    ...extraParams
  }, useUAT);
  
  if (result.code !== 0) {
    return { error: result.msg };
  }
  
  return result.data;
}

function buildCreateDocPayload(title, folderToken = '') {
  const payload = { title };
  if (String(folderToken || '').trim()) {
    payload.folder_token = String(folderToken).trim();
  }
  return payload;
}

function fallbackDocUrl(docId) {
  return `https://www.feishu.cn/docx/${docId}`;
}

function buildWikiUrl(nodeToken) {
  return `https://www.feishu.cn/wiki/${nodeToken}`;
}

function extractShareUrlFromObject(value) {
  if (!value || typeof value !== 'object') return '';
  const keys = [
    'url',
    'open_url',
    'share_url',
    'permanent_url',
    'doc_url',
    'document_url',
    'wiki_url',
    'obj_url'
  ];
  for (const key of keys) {
    const maybe = value[key];
    if (typeof maybe === 'string' && /^https?:\/\//.test(maybe)) {
      return maybe;
    }
  }
  for (const nested of Object.values(value)) {
    const hit = extractShareUrlFromObject(nested);
    if (hit) return hit;
  }
  return '';
}

async function getDocumentShareUrl(docId) {
  // 优先尝试通过 doc token 反查 wiki 节点，命中则返回 wiki 链接
  const wikiFromDocResult = await callFeishuAPI('GET', '/wiki/v2/spaces/get_node', null, false, {
    token: String(docId),
    obj_type: 'docx'
  });
  if (wikiFromDocResult.code === 0) {
    const nodeToken = String(
      wikiFromDocResult.data?.node?.node_token ||
      wikiFromDocResult.data?.node_token ||
      ''
    ).trim();
    if (nodeToken) return buildWikiUrl(nodeToken);
  }

  const directResult = await callFeishuAPI('GET', `/docx/v1/documents/${docId}`, null, false);
  if (directResult.code === 0) {
    const directUrl = extractShareUrlFromObject(directResult.data || {});
    if (directUrl) return directUrl;
  }

  // 兜底：通过文档搜索获取可访问 URL（兼容文档可能位于 Wiki 的情况）
  const searchResult = await callFeishuAPI('POST', '/search/v2/doc_wiki/search', {
    query: String(docId),
    page_size: 20
  }, true);
  if (searchResult.code === 0) {
    const items = searchResult.data?.items || [];
    for (const item of items) {
      const objToken =
        item?.node?.obj_token ||
        item?.obj_token ||
        item?.document?.document_id ||
        item?.document_id;
      if (String(objToken || '') === String(docId)) {
        const matchedUrl = extractShareUrlFromObject(item);
        if (matchedUrl) return matchedUrl;
      }
    }
    const firstUrl = extractShareUrlFromObject(searchResult.data || {});
    if (firstUrl) return firstUrl;
  }

  return fallbackDocUrl(docId);
}

async function createDoc(title, markdown = '', folderToken = '') {
  // 创建文档
  const createResult = await callFeishuAPI('POST', '/docx/v1/documents', buildCreateDocPayload(title, folderToken), false);
  
  if (createResult.code !== 0) {
    return { error: createResult.msg };
  }
  
  const docId = createResult.data.document.document_id;
  
  // 如果有内容，追加到文档
  if (markdown && markdown.trim()) {
    const blocks = markdownToBlocks(markdown);
    if (blocks.length > 0) {
      await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${docId}/children`, {
        index: -1,
        children: blocks
      }, false);
    }
  }
  
  return {
    doc_id: docId,
    title,
    url: await getDocumentShareUrl(docId)
  };
}

async function getWikiNode(nodeToken) {
  const result = await callFeishuAPI('GET', '/wiki/v2/spaces/get_node', null, false, {
    token: nodeToken
  });
  if (result.code !== 0) {
    throw new Error(`获取 Wiki 节点失败: ${result.msg}`);
  }
  return result.data?.node || result.data || {};
}

async function createWikiDocxNode({ spaceId, parentNodeToken = '', title = '' }) {
  const payload = {
    obj_type: 'docx',
    node_type: 'origin'
  };
  if (String(parentNodeToken || '').trim()) payload.parent_node_token = String(parentNodeToken).trim();
  if (String(title || '').trim()) payload.title = String(title).trim();

  const result = await callFeishuAPI('POST', `/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes`, payload, false);
  if (result.code !== 0) {
    throw new Error(`创建 Wiki 节点失败: ${result.msg}`);
  }

  const node = result.data?.node || {};
  const docId = node.obj_token || '';
  if (!docId) {
    throw new Error('创建 Wiki 节点失败: 返回中缺少 obj_token');
  }

  return {
    doc_id: docId,
    node_token: node.node_token || '',
    title: node.title || title,
    url: node.node_token ? buildWikiUrl(node.node_token) : await getDocumentShareUrl(docId)
  };
}

async function getDocumentTitle(docId) {
  const result = await callFeishuAPI('GET', `/docx/v1/documents/${docId}`, null, false);
  if (result.code !== 0) {
    throw new Error(`获取文档信息失败: ${result.msg}`);
  }
  const title = result?.data?.document?.title || '';
  if (!title) {
    throw new Error('文档标题为空');
  }
  return title;
}

/** 更新文档标题：标题即根块（Page Block，block_type 1，block_id 与 document_id 相同）的文本内容 */
async function updateDocumentTitle(docId, title) {
  const result = await callFeishuAPI('PATCH', `/docx/v1/documents/${docId}/blocks/${docId}`, {
    update_text_elements: {
      elements: [{ text_run: { content: String(title || '') } }],
      block_type: 1
    }
  }, false);
  if (result.code !== 0) {
    throw new Error(`更新文档标题失败: ${result.msg}`);
  }
  return result;
}

async function convertMarkdownToBlocks(markdown) {
  return callFeishuAPI('POST', '/docx/v1/documents/blocks/convert', {
    content_type: 'markdown',
    content: markdown
  });
}

async function insertDescendants(docId, childrenIds, descendants) {
  return callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${docId}/descendant`, {
    children_id: childrenIds,
    descendants
  });
}

async function insertDescendantsUnderBlock(docId, parentBlockId, childrenIds, descendants) {
  return callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${parentBlockId}/descendant`, {
    children_id: childrenIds,
    descendants
  });
}

async function clearDocumentContent(docId) {
  let root = await callFeishuAPI('GET', `/docx/v1/documents/${docId}/blocks/${docId}`, null, false);
  if (root.code !== 0) throw new Error(`获取文档根块失败: ${root.msg}`);

  let children = root.data?.block?.children || [];
  while (children.length > 0) {
    const del = await callFeishuAPI('DELETE', `/docx/v1/documents/${docId}/blocks/${docId}/children/batch_delete`, {
      start_index: 0,
      end_index: Math.min(children.length, 200)
    }, false);
    if (del.code !== 0) throw new Error(`清空文档内容失败: ${del.msg}`);
    root = await callFeishuAPI('GET', `/docx/v1/documents/${docId}/blocks/${docId}`, null, false);
    if (root.code !== 0) throw new Error(`刷新文档根块失败: ${root.msg}`);
    children = root.data?.block?.children || [];
  }
}

async function getBlockData(docId, blockId) {
  const result = await callFeishuAPI('GET', `/docx/v1/documents/${docId}/blocks/${blockId}`, null, false);
  if (result.code !== 0) throw new Error(`获取块失败: ${result.msg}`);
  return result.data?.block;
}

async function createImageBlockAt(docId, parentId, index, width, height) {
  const result = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${parentId}/children`, {
    index,
    children: [{ block_type: 27, image: { token: '', width, height } }]
  }, false);
  if (result.code !== 0) throw new Error(`创建图片块失败: ${result.msg}`);
  const blockId = result.data?.children?.[0]?.block_id || result.data?.children?.[0]?.children?.[0];
  if (!blockId) throw new Error('创建图片块后未返回 block_id');
  return blockId;
}

async function createChildrenBlocks(docId, parentId, index, children = []) {
  const result = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${parentId}/children`, {
    index,
    children
  }, false);
  if (result.code !== 0) throw new Error(`创建子块失败: ${result.msg}`);
  return result.data?.children || [];
}

async function deleteChildByIndex(docId, parentId, index) {
  const result = await callFeishuAPI('DELETE', `/docx/v1/documents/${docId}/blocks/${parentId}/children/batch_delete`, {
    start_index: index,
    end_index: index + 1
  }, false);
  if (result.code !== 0) throw new Error(`删除占位块失败: ${result.msg}`);
}

async function replaceImageOnBlock(docId, blockId, imageToken, width = 600, align = 1, height = -1) {
  const token = String(imageToken || '').trim();
  if (!token) {
    throw new Error('图片 file_token 为空');
  }
  const updateResult = await callFeishuAPI('PATCH', `/docx/v1/documents/${docId}/blocks/${blockId}`, {
    replace_image: { token, width, align, height }
  }, false);
  if (updateResult.code !== 0) {
    throw new Error(`设置图片素材失败: ${updateResult.msg}`);
  }
  return token;
}

async function uploadImageMaterialToBlock(docId, blockId, imagePath, width = 600, align = 1, height = -1) {
  if (!fs.existsSync(imagePath)) {
    throw new Error(`图片不存在: ${imagePath}`);
  }
  const token = await getUserAccessToken();
  const fileName = path.basename(imagePath);
  const fileBuffer = fs.readFileSync(imagePath);
  const form = new FormData();
  form.append('file', new Blob([fileBuffer]), fileName);
  form.append('file_name', fileName);
  form.append('parent_type', 'docx_image');
  form.append('parent_node', blockId);
  form.append('size', fileBuffer.length.toString());

  const response = await fetch('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
  const uploadResult = await response.json();
  if (uploadResult.code !== 0) {
    throw new Error(`上传图片失败: ${uploadResult.msg}`);
  }

  const imageToken = uploadResult.data.file_token;
  await replaceImageOnBlock(docId, blockId, imageToken, width, align, height);
  return imageToken;
}

async function fetchDoc(docId) {
  // 获取文档所有 blocks
  const blocks = await callFeishuAPIAllPages('GET', `/docx/v1/documents/${docId}/blocks`, false, {
    page_size: 500
  });
  
  // 转换为 Markdown
  const markdown = blocksToMarkdown(blocks);
  
  return {
    doc_id: docId,
    markdown,
    total_blocks: blocks.length,
    url: await getDocumentShareUrl(docId)
  };
}

async function updateDoc(docId, markdown, mode = 'append') {
  const blocks = markdownToBlocks(markdown);
  
  if (mode === 'overwrite') {
    // 覆盖模式：先删除所有内容，再添加新内容
    const existingBlocks = await callFeishuAPIAllPages('GET', `/docx/v1/documents/${docId}/blocks`, false);
    
    // 找到根 block 的子 blocks
    const rootBlock = existingBlocks.find(b => b.block_id === docId);
    if (rootBlock?.children && rootBlock.children.length > 0) {
      // 批量删除（从后往前）
      for (let i = rootBlock.children.length - 1; i >= 0; i--) {
        await callFeishuAPI('DELETE', 
          `/docx/v1/documents/${docId}/blocks/${docId}/children/batch_delete`,
          { start_index: i, end_index: i + 1 },
          false
        );
      }
    }
  }
  
  // 追加新内容
  if (blocks.length > 0) {
    const result = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${docId}/children`, {
      index: -1,
      children: blocks
    }, false);
    
    return {
      success: result.code === 0,
      document_revision_id: result.data?.document_revision_id
    };
  }
  
  return { success: true };
}

// ============ Block Operations ============

async function listBlocks(docId) {
  const blocks = await callFeishuAPIAllPages('GET', `/docx/v1/documents/${docId}/blocks`, false, {
    page_size: 500
  });
  
  return blocks;
}

async function getBlock(docId, blockId) {
  const result = await callFeishuAPI('GET', `/docx/v1/documents/${docId}/blocks/${blockId}`, null, false);
  return result;
}

async function createBlock(docId, parentBlockId, blockData, index = -1) {
  const result = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${parentBlockId}/children`, {
    index,
    children: Array.isArray(blockData) ? blockData : [blockData]
  }, false);
  
  return result;
}

async function updateBlock(docId, blockId, updateData) {
  const result = await callFeishuAPI('PATCH', `/docx/v1/documents/${docId}/blocks/${blockId}`, updateData, false);
  return result;
}

async function deleteBlock(docId, blockId) {
  // 1. 获取要删除的 block 信息
  const blockInfo = await getBlock(docId, blockId);
  if (blockInfo.code !== 0) {
    return blockInfo;
  }
  
  const parentId = blockInfo.data?.block?.parent_id;
  if (!parentId) {
    return { code: -1, msg: 'Block has no parent' };
  }
  
  // 2. 获取父 block 信息
  const parentInfo = await getBlock(docId, parentId);
  if (parentInfo.code !== 0) {
    return parentInfo;
  }
  
  const children = parentInfo.data?.block?.children || [];
  const index = children.indexOf(blockId);
  
  if (index === -1) {
    return { code: -1, msg: 'Block not found in parent' };
  }
  
  // 3. 删除
  const result = await callFeishuAPI('DELETE', 
    `/docx/v1/documents/${docId}/blocks/${parentId}/children/batch_delete`,
    { start_index: index, end_index: index + 1 },
    false
  );
  
  return result;
}

async function batchDeleteBlocks(docId, blockIds) {
  const results = [];
  
  // 从后往前删除，避免索引变化
  for (const blockId of blockIds.reverse()) {
    try {
      const result = await deleteBlock(docId, blockId);
      results.push({
        blockId,
        success: result.code === 0,
        error: result.code !== 0 ? result.msg : null
      });
    } catch (e) {
      results.push({ blockId, success: false, error: e.message });
    }
  }
  
  return results;
}

async function findBlockByQuote(docId, quoteText) {
  const blocks = await listBlocks(docId);
  
  for (const block of blocks) {
    const textFieldMap = {
      2: 'text',
      3: 'heading1',
      4: 'heading2',
      5: 'heading3',
      6: 'heading4',
      12: 'bullet',
      13: 'ordered'
    };
    
    const field = textFieldMap[block.block_type];
    if (field && block[field]?.elements) {
      const blockText = block[field].elements
        .map(e => e.text_run?.content || '')
        .join('');
      
      if (blockText.includes(quoteText) || quoteText.includes(blockText)) {
        return {
          block_id: block.block_id,
          block_type: block.block_type,
          text: blockText,
          parent_id: block.parent_id
        };
      }
    }
  }
  
  return null;
}

async function modifyByComments(docId, modifications) {
  const results = [];
  
  for (const mod of modifications) {
    const block = await findBlockByQuote(docId, mod.quoteText);
    
    if (!block) {
      results.push({
        quoteText: mod.quoteText,
        success: false,
        error: '未找到对应的 Block'
      });
      continue;
    }
    
    const textFieldMap = {
      2: 'text',
      3: 'heading1',
      4: 'heading2',
      5: 'heading3',
      6: 'heading4'
    };
    
    const field = textFieldMap[block.block_type] || 'text';
    const updateData = {
      update_text_elements: {
        elements: [{ text_run: { content: mod.newText } }],
        block_type: block.block_type
      }
    };
    
    const result = await updateBlock(docId, block.block_id, updateData);
    
    results.push({
      quoteText: mod.quoteText,
      blockId: block.block_id,
      oldText: block.text,
      newText: mod.newText,
      success: result.code === 0,
      error: result.code !== 0 ? result.msg : null
    });
  }
  
  return results;
}

// ============ Comment Operations ============

async function listComments(fileToken, fileType = 'docx', options = {}) {
  const params = { file_type: fileType };
  if (options.is_solved !== undefined) params.is_solved = options.is_solved.toString();
  if (options.page_token) params.page_token = options.page_token;
  if (options.page_size) params.page_size = options.page_size.toString();
  
  const result = await callFeishuAPI('GET', `/drive/v1/files/${fileToken}/comments`, null, false, params);
  return result;
}

async function batchQueryComments(fileToken, fileType, commentIds) {
  const result = await callFeishuAPI('POST', `/drive/v1/files/${fileToken}/comments/batch_query`, {
    comment_ids: commentIds
  }, false, { file_type: fileType });
  
  return result;
}

async function solveComment(fileToken, fileType, commentId, isSolved) {
  const result = await callFeishuAPI('PATCH', `/drive/v1/files/${fileToken}/comments/${commentId}`, {
    is_solved: isSolved
  }, false, { file_type: fileType });
  
  return result;
}

// ============ Media Operations ============

async function getMediaInfo(docId) {
  const blocks = await listBlocks(docId);
  const images = [];
  const files = [];
  
  for (const block of blocks) {
    if (block.block_type === 27 && block.image?.token) {
      images.push({
        block_id: block.block_id,
        token: block.image.token,
        width: block.image.width,
        height: block.image.height
      });
    }
    
    if (block.block_type === 23 && block.file?.token) {
      files.push({
        block_id: block.block_id,
        token: block.file.token,
        name: block.file.name,
        size: block.file.size
      });
    }
  }
  
  return { images, files };
}

async function downloadMedia(fileToken, savePath) {
  const token = await getUserAccessToken();

  function streamToFile(response, targetPath) {
    return new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(targetPath);
      response.pipe(writeStream);
      writeStream.on('finish', () => {
        writeStream.close();
        resolve(targetPath);
      });
      writeStream.on('error', reject);
    });
  }

  function fetchByUrl(url, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, { headers }, async (res) => {
        try {
          if (res.statusCode === 301 || res.statusCode === 302) {
            const redirectUrl = res.headers.location;
            if (!redirectUrl) {
              reject(new Error('下载重定向缺少 location'));
              return;
            }
            resolve(await fetchByUrl(redirectUrl));
            return;
          }

          if (res.statusCode !== 200) {
            reject(new Error(`下载失败: ${res.statusCode}`));
            return;
          }

          const contentType = String(res.headers['content-type'] || '');
          if (contentType.includes('application/json')) {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', async () => {
              try {
                const parsed = JSON.parse(raw);
                const downloadUrl = parsed?.data?.download_url || parsed?.download_url;
                if (!downloadUrl) {
                  reject(new Error(`下载响应缺少 download_url: ${parsed?.msg || 'unknown'}`));
                  return;
                }
                resolve(await fetchByUrl(downloadUrl));
              } catch (e) {
                reject(new Error(`解析下载 JSON 失败: ${e.message}`));
              }
            });
            return;
          }

          resolve(await streamToFile(res, savePath));
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  const apiUrl = `${FEISHU_BASE}/drive/v1/medias/${encodeURIComponent(fileToken)}/download`;
  return fetchByUrl(apiUrl, { Authorization: `Bearer ${token}` });
}

// ============ Whiteboard API ============

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listWhiteboardNodes(whiteboardId) {
  const id = String(whiteboardId || '').trim();
  if (!id) {
    throw new Error('whiteboard_id 不能为空');
  }
  const result = await callFeishuAPI(
    'GET',
    `/board/v1/whiteboards/${encodeURIComponent(id)}/nodes`,
    null,
    false
  );
  if (result.code !== 0) {
    throw new Error(`获取画板节点失败: ${result.msg || JSON.stringify(result)}`);
  }
  return Array.isArray(result.data?.nodes) ? result.data.nodes : [];
}

function isWhiteboardNotReadyError(resultOrMessage) {
  const msg = String(resultOrMessage?.msg || resultOrMessage?.message || resultOrMessage || '').toLowerCase();
  return (
    msg.includes('not ready') ||
    msg.includes('applying') ||
    msg.includes('whiteboard') && msg.includes('resource error')
  );
}

async function createWhiteboardNodes(whiteboardId, nodes, options = {}) {
  const id = String(whiteboardId || '').trim();
  if (!id) {
    throw new Error('whiteboard_id 不能为空');
  }
  const batch = Array.isArray(nodes) ? nodes : [];
  if (batch.length === 0) {
    return { batches: 0, nodeCount: 0 };
  }

  const {
    overwrite = true,
    clientToken = '',
    batchSize = WHITEBOARD_NODES_BATCH_SIZE,
    maxAttempts = 8,
    initialDelayMs = 800
  } = options;
  let batches = 0;
  for (let offset = 0; offset < batch.length; offset += batchSize) {
    const chunk = batch.slice(offset, offset + batchSize);
    const body = {
      nodes: chunk,
      overwrite: offset === 0 ? overwrite : false
    };
    const params = {};
    if (clientToken && offset === 0) {
      params.client_token = clientToken;
    }

    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await sleep(initialDelayMs * attempt);
      }
      const result = await callFeishuAPI(
        'POST',
        `/board/v1/whiteboards/${encodeURIComponent(id)}/nodes`,
        body,
        false,
        params
      );
      if (result.code === 0) {
        lastError = null;
        break;
      }
      lastError = new Error(`写入画板节点失败: ${result.msg || JSON.stringify(result)}`);
      if (!isWhiteboardNotReadyError(result) || attempt === maxAttempts - 1) {
        throw lastError;
      }
    }
    if (lastError) throw lastError;

    batches += 1;
    if (offset + batchSize < batch.length) {
      await sleep(250);
    }
  }
  return { batches, nodeCount: batch.length };
}

async function importSyntaxToWhiteboard(whiteboardId, payload, options = {}) {
  const id = String(whiteboardId || '').trim();
  if (!id) {
    throw new Error('whiteboard_id 不能为空');
  }
  const code = String(payload?.code || '').trim();
  if (!code) {
    throw new Error('syntax code 不能为空');
  }

  const {
    syntaxType = 2,
    diagramType = 0,
    styleType = 1,
    maxAttempts = 8,
    initialDelayMs = 800,
    clientToken = ''
  } = options;

  const body = {
    plant_uml_code: code,
    syntax_type: syntaxType,
    diagram_type: diagramType,
    style_type: styleType
  };
  const params = {};
  if (clientToken) params.client_token = clientToken;

  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      await sleep(initialDelayMs * attempt);
    }
    const result = await callFeishuAPI(
      'POST',
      `/board/v1/whiteboards/${encodeURIComponent(id)}/nodes/plantuml`,
      body,
      false,
      params
    );
    if (result.code === 0) {
      return {
        nodeId: result.data?.node_id || '',
        syntaxType,
        diagramType
      };
    }
    lastError = new Error(`导入画板语法失败: ${result.msg || JSON.stringify(result)}`);
    if (!isWhiteboardNotReadyError(result) || attempt === maxAttempts - 1) {
      throw lastError;
    }
  }
  throw lastError;
}

// ============ File Upload ============

async function uploadFileToDoc(docId, filePath, fileName = null) {
  const FormData = require('form-data');
  if (!fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  
  const actualFileName = fileName || path.basename(filePath);
  const fileSize = fs.statSync(filePath).size;
  
  console.error(`📎 上传文件: ${actualFileName} (${(fileSize / 1024).toFixed(2)} KB)`);
  
  const token = await getUserAccessToken();
  
  // Step 1: 创建 File block
  console.error('  Step 1/3: 创建 File block...');
  const createResult = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${docId}/children`, {
    index: -1,
    children: [{ block_type: 23, file: { token: '' } }]
  }, false);
  
  if (createResult.code !== 0) {
    throw new Error(`创建 File block 失败: ${createResult.msg}`);
  }
  
  const fileBlockId = createResult.data?.children?.[0]?.children?.[0];
  if (!fileBlockId) {
    throw new Error('无法获取 File block ID');
  }
  console.error(`  ✅ File block 已创建: ${fileBlockId}`);
  
  // Step 2: 上传文件素材
  console.error('  Step 2/3: 上传文件素材...');
  const uploadResult = await new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath));
    form.append('file_name', actualFileName);
    form.append('parent_type', 'docx_file');
    form.append('parent_node', fileBlockId);
    form.append('size', fileSize.toString());
    
    const req = https.request('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        ...form.getHeaders()
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    
    req.on('error', reject);
    form.pipe(req);
  });
  
  if (uploadResult.code !== 0) {
    throw new Error(`上传文件失败: ${uploadResult.msg}`);
  }
  
  const fileToken = uploadResult.data.file_token;
  console.error(`  ✅ 文件已上传: ${fileToken}`);
  
  // Step 3: 更新 File block
  console.error('  Step 3/3: 设置文件素材...');
  const updateResult = await callFeishuAPI('PATCH', `/docx/v1/documents/${docId}/blocks/${fileBlockId}`, {
    replace_file: { token: fileToken }
  }, false);
  
  if (updateResult.code !== 0) {
    throw new Error(`设置文件素材失败: ${updateResult.msg}`);
  }
  
  console.error('  ✅ 文件附件已添加到文档\n');
  
  return {
    success: true,
    fileBlockId,
    fileToken,
    fileName: actualFileName
  };
}

async function uploadImageToDoc(docId, imagePath, index = -1, width = 600, align = 2, height = -1) {
  const FormData = require('form-data');
  if (!fs.existsSync(imagePath)) {
    throw new Error(`图片不存在: ${imagePath}`);
  }
  
  const fileName = path.basename(imagePath);
  const fileSize = fs.statSync(imagePath).size;
  
  if (height <= 0) {
    height = getImageHeightFromFile(imagePath, width);
  }
  
  console.error(`🖼️ 上传图片: ${fileName} (${(fileSize / 1024).toFixed(2)} KB)`);
  
  const token = await getUserAccessToken();
  let imageBlockId = null;
  
  try {
    // Step 1: 创建 Image block
    console.error('  Step 1/3: 创建 Image block...');
    const createResult = await callFeishuAPI('POST', `/docx/v1/documents/${docId}/blocks/${docId}/children`, {
      index,
      children: [{ block_type: 27, image: { token: '' } }]
    }, false);
    
    if (createResult.code !== 0) {
      throw new Error(`创建 Image block 失败: ${createResult.msg}`);
    }
    
    imageBlockId = createResult.data?.children?.[0]?.block_id || createResult.data?.children?.[0]?.children?.[0];
    if (!imageBlockId) {
      throw new Error('无法获取 Image block ID');
    }
    console.error(`  ✅ Image block 已创建: ${imageBlockId}`);
    
    // Step 2: 上传图片素材
    console.error('  Step 2/3: 上传图片素材...');
    const uploadResult = await new Promise((resolve, reject) => {
      const form = new FormData();
      form.append('file', fs.createReadStream(imagePath));
      form.append('file_name', fileName);
      form.append('parent_type', 'docx_image');
      form.append('parent_node', imageBlockId);
      form.append('size', fileSize.toString());
      
      const req = https.request('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          ...form.getHeaders()
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      });
      
      req.on('error', reject);
      form.pipe(req);
    });
    
    if (uploadResult.code !== 0) {
      throw new Error(`上传图片失败: ${uploadResult.msg}`);
    }
    
    const imageToken = uploadResult.data.file_token;
    console.error(`  ✅ 图片已上传: ${imageToken}`);
    
    // Step 3: 更新 Image block
    console.error('  Step 3/3: 设置图片素材...');
    const updateResult = await callFeishuAPI('PATCH', `/docx/v1/documents/${docId}/blocks/${imageBlockId}`, {
      replace_image: {
        token: imageToken,
        width,
        height,
        align
      }
    }, false);
    
    if (updateResult.code !== 0) {
      throw new Error(`设置图片素材失败: ${updateResult.msg}`);
    }
    
    console.error('  ✅ 图片已添加到文档\n');
    
    return {
      success: true,
      imageBlockId,
      imageToken,
      fileName,
      width,
      align
    };
    
  } catch (error) {
    if (imageBlockId) {
      console.error(`  ⚠️ 上传失败，清理空 Image block: ${imageBlockId}`);
      try {
        await deleteBlock(docId, imageBlockId);
      } catch (e) {
        console.error(`  ⚠️ 清理失败: ${e.message}`);
      }
    }
    throw error;
  }
}

// ============ Document Operations ============

async function callDocTool(toolName, args = {}, useUAT = false) {
  switch (toolName) {
    case 'search-doc': {
      const { query, doc_filter, wiki_filter, page_size, page_token, sort_type, doc_types, only_title } = args;
      const extraParams = {};
      if (doc_filter) extraParams.doc_filter = doc_filter;
      if (wiki_filter) extraParams.wiki_filter = wiki_filter;
      if (page_size) extraParams.page_size = page_size;
      if (page_token) extraParams.page_token = page_token;
      if (sort_type) extraParams.sort_type = sort_type;
      if (doc_types) extraParams.doc_types = doc_types;
      if (only_title !== undefined) extraParams.only_title = only_title;
      return searchDoc(query, useUAT, extraParams);
    }
    
    case 'create-doc':
      return createDoc(args.title, args.content || args.markdown);
    
    case 'fetch-doc':
      return fetchDoc(args.doc_id || args.docID);
    
    case 'update-doc':
      return updateDoc(args.doc_id || args.docID, args.content || args.markdown, args.mode || 'append');
    
    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

async function listTools() {
  console.log(`
飞书文档工具 v4.0（直接调用 Open API）

文档操作:
  search-doc      - 搜索文档（需要 UAT）
  create-doc      - 创建文档
  fetch-doc       - 读取文档
  update-doc      - 更新文档

Block 操作:
  list-blocks     - 列出所有 blocks
  get-block       - 获取单个 block
  update-block    - 更新 block
  create-block    - 创建 block
  delete-block    - 删除 block
  batch-delete-blocks - 批量删除 blocks
  find-block      - 根据文本查找 block
  modify-by-comments - 根据评论修改文档

评论操作:
  list-comments   - 列出评论
  batch-query-comments - 批量查询评论
  solve-comment   - 解决/恢复评论

媒体操作:
  upload-file     - 上传文件附件
  upload-image    - 上传图片
  get-media       - 获取媒体信息
  download-media  - 下载媒体文件

认证:
  auth            - 通过 OAuth code 完成授权并缓存 user_access_token
  auth-url        - 打印 OAuth 授权链接
  uat             - 获取 user_access_token（自动刷新）
  list            - 列出所有可用工具
`);
}

// ============ Main ============

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  
  const useUAT = args.includes('--uat');
  
  try {
    switch (command) {
      case 'list':
        await listTools();
        break;
      
      case 'auth-url': {
        const authUrl = getOAuthAuthorizeUrl(readPublishConfig());
        console.log(JSON.stringify({ authorize_url: authUrl }, null, 2));
        break;
      }

      case 'auth': {
        const codeFlagIdx = args.indexOf('--code');
        const code = codeFlagIdx >= 0 ? (args[codeFlagIdx + 1] || '') : '';
        if (!code) {
          console.error('用法: node feishu-doc-client.js auth --code <oauth_code>');
          process.exit(1);
        }
        const token = await authorizeWithCode(code, readPublishConfig());
        console.log(JSON.stringify({ token: `${token.slice(0, 20)}...`, authorized: true }, null, 2));
        break;
      }

      case 'uat':
      case 'call':
        const toolName = args[1];
        if (!toolName) {
          console.error('用法: node feishu-doc-client.js call <tool-name> [json-args]');
          process.exit(1);
        }
        
        let toolArgs = {};
        if (args[2]) {
          try {
            toolArgs = args[2].startsWith('@') 
              ? JSON.parse(fs.readFileSync(args[2].substring(1), 'utf8'))
              : JSON.parse(args[2]);
          } catch (e) {
            console.error('参数必须是有效的 JSON 格式');
            process.exit(1);
          }
        }
        
        console.error(`[调用工具] ${toolName}`);
        const result = await callDocTool(toolName, toolArgs, useUAT);
        console.log(JSON.stringify(result, null, 2));
        break;
      
      case 'upload-file':
        const uploadDocId = args[1];
        const uploadFilePath = args[2];
        const uploadFileName = args[3] || null;
        
        if (!uploadDocId || !uploadFilePath) {
          console.error('用法: node feishu-doc-client.js upload-file <doc_id> <file_path> [file_name]');
          process.exit(1);
        }
        
        const uploadResult = await uploadFileToDoc(uploadDocId, uploadFilePath, uploadFileName);
        console.log(JSON.stringify(uploadResult, null, 2));
        break;
      
      case 'upload-image':
        const imgDocId = args[1];
        const imgPath = args[2];
        const imgIndex = parseInt(args[3]) || -1;
        const imgWidth = parseInt(args[4]) || 600;
        const imgAlign = parseInt(args[5]) || 2;
        const imgHeight = parseInt(args[6]) || -1;
        
        if (!imgDocId || !imgPath) {
          console.error('用法: node feishu-doc-client.js upload-image <doc_id> <image_path> [index] [width] [align] [height]');
          process.exit(1);
        }
        
        const imgResult = await uploadImageToDoc(imgDocId, imgPath, imgIndex, imgWidth, imgAlign, imgHeight);
        console.log(JSON.stringify(imgResult, null, 2));
        break;
      
      case 'get-media':
        const mediaDocId = args[1];
        if (!mediaDocId) {
          console.error('用法: node feishu-doc-client.js get-media <doc_id>');
          process.exit(1);
        }
        
        const mediaInfo = await getMediaInfo(mediaDocId);
        console.log(JSON.stringify(mediaInfo, null, 2));
        break;
      
      case 'download-media':
        const dlDocId = args[1];
        const dlDir = args[2] || './downloads';
        
        if (!dlDocId) {
          console.error('用法: node feishu-doc-client.js download-media <doc_id> [output_dir]');
          process.exit(1);
        }
        
        const { images, files } = await getMediaInfo(dlDocId);
        
        if (!fs.existsSync(dlDir)) {
          fs.mkdirSync(dlDir, { recursive: true });
        }
        
        const downloaded = { images: [], files: [] };
        
        for (const img of images) {
          const fileName = `image_${img.token}.png`;
          const savePath = path.join(dlDir, fileName);
          console.error(`下载图片: ${fileName}...`);
          try {
            await downloadMedia(img.token, savePath);
            downloaded.images.push({ ...img, fileName, path: savePath });
            console.error(`✅ 已保存: ${savePath}`);
          } catch (e) {
            console.error(`❌ 下载失败: ${e.message}`);
          }
        }
        
        for (const file of files) {
          const fileName = file.name || `file_${file.token}`;
          const savePath = path.join(dlDir, fileName);
          console.error(`下载文件: ${fileName}...`);
          try {
            await downloadMedia(file.token, savePath);
            downloaded.files.push({ ...file, path: savePath });
            console.error(`✅ 已保存: ${savePath}`);
          } catch (e) {
            console.error(`❌ 下载失败: ${e.message}`);
          }
        }
        
        console.log(JSON.stringify(downloaded, null, 2));
        break;
      
      case 'list-comments':
        const lcFileToken = args[1];
        const lcFileType = args[2] || 'docx';
        const lcIsSolved = args[3] !== undefined ? args[3] === 'true' : undefined;
        
        if (!lcFileToken) {
          console.error('用法: node feishu-doc-client.js list-comments <file_token> [file_type] [is_solved]');
          process.exit(1);
        }
        
        const lcResult = await listComments(lcFileToken, lcFileType, lcIsSolved !== undefined ? { is_solved: lcIsSolved } : {});
        console.log(JSON.stringify(lcResult, null, 2));
        break;
      
      case 'batch-query-comments':
        const bqcFileToken = args[1];
        const bqcFileType = args[2] || 'docx';
        const bqcCommentIds = args[3];
        
        if (!bqcFileToken || !bqcCommentIds) {
          console.error('用法: node feishu-doc-client.js batch-query-comments <file_token> [file_type] <comment_ids>');
          process.exit(1);
        }
        
        const bqcResult = await batchQueryComments(bqcFileToken, bqcFileType, JSON.parse(bqcCommentIds));
        console.log(JSON.stringify(bqcResult, null, 2));
        break;
      
      case 'solve-comment':
        const scFileToken = args[1];
        const scFileType = args[2] || 'docx';
        const scCommentId = args[3];
        const scIsSolved = args[4] === 'true';
        
        if (!scFileToken || !scCommentId || args[4] === undefined) {
          console.error('用法: node feishu-doc-client.js solve-comment <file_token> [file_type] <comment_id> <is_solved>');
          process.exit(1);
        }
        
        const scResult = await solveComment(scFileToken, scFileType, scCommentId, scIsSolved);
        console.log(JSON.stringify(scResult, null, 2));
        break;
      
      case 'list-blocks':
        const lbDocId = args[1];
        if (!lbDocId) {
          console.error('用法: node feishu-doc-client.js list-blocks <doc_id>');
          process.exit(1);
        }
        
        const blocks = await listBlocks(lbDocId);
        console.log(JSON.stringify({
          total: blocks.length,
          blocks: blocks.map(b => ({
            block_id: b.block_id,
            block_type: b.block_type,
            text: b.text?.elements?.map(e => e.text_run?.content || '').join('') ||
                  b.heading1?.elements?.map(e => e.text_run?.content || '').join('') ||
                  b.heading2?.elements?.map(e => e.text_run?.content || '').join('') ||
                  b.heading3?.elements?.map(e => e.text_run?.content || '').join('') || ''
          }))
        }, null, 2));
        break;
      
      case 'get-block':
        const gbDocId = args[1];
        const gbBlockId = args[2];
        
        if (!gbDocId || !gbBlockId) {
          console.error('用法: node feishu-doc-client.js get-block <doc_id> <block_id>');
          process.exit(1);
        }
        
        const gbResult = await getBlock(gbDocId, gbBlockId);
        console.log(JSON.stringify(gbResult, null, 2));
        break;
      
      case 'update-block':
        const ubDocId = args[1];
        const ubBlockId = args[2];
        const ubNewText = args[3];
        const ubType = parseInt(args[4]) || 2;
        
        if (!ubDocId || !ubBlockId || ubNewText === undefined) {
          console.error('用法: node feishu-doc-client.js update-block <doc_id> <block_id> <new_text> [block_type]');
          process.exit(1);
        }
        
        const ubResult = await updateBlock(ubDocId, ubBlockId, {
          update_text_elements: {
            elements: [{ text_run: { content: ubNewText } }],
            block_type: ubType
          }
        });
        console.log(JSON.stringify(ubResult, null, 2));
        break;
      
      case 'create-block':
        const cbDocId = args[1];
        const cbParentId = args[2];
        const cbText = args[3];
        const cbType = parseInt(args[4]) || 2;
        const cbIndex = parseInt(args[5]) || -1;
        
        if (!cbDocId || !cbParentId || cbText === undefined) {
          console.error('用法: node feishu-doc-client.js create-block <doc_id> <parent_block_id> <text> [block_type] [index]');
          process.exit(1);
        }
        
        const typeFieldMap = {
          2: 'text',
          3: 'heading1',
          4: 'heading2',
          5: 'heading3',
          12: 'bullet',
          13: 'ordered'
        };
        
        const cbField = typeFieldMap[cbType] || 'text';
        const cbResult = await createBlock(cbDocId, cbParentId, {
          block_type: cbType,
          [cbField]: { elements: [{ text_run: { content: cbText } }] }
        }, cbIndex);
        console.log(JSON.stringify(cbResult, null, 2));
        break;
      
      case 'delete-block':
        const dbDocId = args[1];
        const dbBlockId = args[2];
        
        if (!dbDocId || !dbBlockId) {
          console.error('用法: node feishu-doc-client.js delete-block <doc_id> <block_id>');
          process.exit(1);
        }
        
        const dbResult = await deleteBlock(dbDocId, dbBlockId);
        console.log(JSON.stringify(dbResult, null, 2));
        break;
      
      case 'batch-delete-blocks':
        const bdbDocId = args[1];
        const bdbBlockIds = args[2];
        
        if (!bdbDocId || !bdbBlockIds) {
          console.error('用法: node feishu-doc-client.js batch-delete-blocks <doc_id> <block_ids_json>');
          process.exit(1);
        }
        
        const bdbResult = await batchDeleteBlocks(bdbDocId, JSON.parse(bdbBlockIds));
        console.log(JSON.stringify(bdbResult, null, 2));
        break;
      
      case 'find-block':
        const fbDocId = args[1];
        const fbQuote = args[2];
        
        if (!fbDocId || !fbQuote) {
          console.error('用法: node feishu-doc-client.js find-block <doc_id> <quote_text>');
          process.exit(1);
        }
        
        const fbResult = await findBlockByQuote(fbDocId, fbQuote);
        console.log(JSON.stringify(fbResult, null, 2));
        break;
      
      case 'modify-by-comments':
        const mbcDocId = args[1];
        const mbcJson = args[2];
        
        if (!mbcDocId || !mbcJson) {
          console.error('用法: node feishu-doc-client.js modify-by-comments <doc_id> <modifications_json>');
          process.exit(1);
        }
        
        const mbcResult = await modifyByComments(mbcDocId, JSON.parse(mbcJson));
        console.log(JSON.stringify(mbcResult, null, 2));
        break;
      
      default:
        console.log(`
飞书文档工具 v4.0（直接调用 Open API）

用法:
  node feishu-doc-client.js <command> [options]

命令:
  list                    列出可用工具
  call <tool> [args]      调用指定工具
  auth-url                打印 OAuth 授权链接
  auth                    使用 OAuth code 授权并缓存 UAT
  uat                     获取 UAT（自动刷新）
  upload-file             上传文件附件
  upload-image            上传图片
  get-media               获取文档中的媒体信息
  download-media          下载媒体文件
  list-comments           获取评论
  batch-query-comments    批量查询评论
  solve-comment           解决/恢复评论
  list-blocks             列出文档所有 blocks
  get-block               获取单个 block
  update-block            更新 block
  create-block            创建 block
  delete-block            删除 block
  batch-delete-blocks     批量删除 blocks
  find-block              查找 block
  modify-by-comments      根据评论修改文档

示例:
  # 搜索文档（需要 UAT）
  node feishu-doc-client.js call search-doc '{"query":"关键词"}' --uat

  # 创建文档
  node feishu-doc-client.js call create-doc '{"title":"标题","content":"内容"}'

  # 读取文档
  node feishu-doc-client.js call fetch-doc '{"doc_id":"doxcnXxx"}'

  # 更新文档
  node feishu-doc-client.js call update-doc '{"doc_id":"doxcnXxx","mode":"append","markdown":"新内容"}'
        `);
    }
  } catch (error) {
    console.error('❌ 错误:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  getUserAccessToken,
  getOAuthAuthorizeUrl,
  authorizeWithCode,
  refreshUserAccessToken,
  callFeishuAPI,
  buildCreateDocPayload,
  extractShareUrlFromObject,
  fallbackDocUrl,
  buildWikiUrl,
  getDocumentShareUrl,
  createDoc,
  getWikiNode,
  createWikiDocxNode,
  getDocumentTitle,
  updateDocumentTitle,
  convertMarkdownToBlocks,
  insertDescendants,
  insertDescendantsUnderBlock,
  clearDocumentContent,
  getBlockData,
  createImageBlockAt,
  createChildrenBlocks,
  deleteChildByIndex,
  uploadImageMaterialToBlock,
  replaceImageOnBlock,
  listBlocks,
  downloadMedia,
  listWhiteboardNodes,
  createWhiteboardNodes,
  importSyntaxToWhiteboard
};
