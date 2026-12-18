// Vercel Serverless Function: 6자리 숫자 코드 기반 기기간 데이터 동기화 API
const CODE_PREFIX = 'gsc';

function isValidCode(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim());
}

function generateNumericCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function uploadToDpasteCom(content) {
  const body = new URLSearchParams({
    expiry_days: '7',
    content
  });
  const res = await fetchWithTimeout('https://dpaste.com/api/v2/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) throw new Error(`dpaste.com HTTP ${res.status}`);
  const text = (await res.text()).trim();
  const match = text.match(/https:\/\/dpaste\.com\/[A-Za-z0-9]+/);
  if (!match) throw new Error('dpaste.com invalid response');
  return `${match[0]}.txt`;
}

async function uploadToPasteRs(content) {
  const res = await fetchWithTimeout('https://paste.rs/', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: content
  });
  if (!res.ok) throw new Error(`paste.rs HTTP ${res.status}`);
  const text = (await res.text()).trim();
  const match = text.match(/https:\/\/paste\.rs\/[A-Za-z0-9]+/);
  if (!match) throw new Error('paste.rs invalid response');
  return match[0];
}

async function uploadPaste(content) {
  const uploaders = [uploadToDpasteCom, uploadToPasteRs];
  const errors = [];
  for (const fn of uploaders) {
    try {
      return await fn(content);
    } catch (err) {
      errors.push(err.message);
    }
  }
  throw new Error(errors.join('; '));
}

async function registerSlugDagd(slug, targetUrl) {
  const apiUrl = `https://da.gd/s?url=${encodeURIComponent(targetUrl)}&shorturl=${encodeURIComponent(slug)}`;
  const res = await fetchWithTimeout(apiUrl, { cache: 'no-store' });
  const text = (await res.text()).trim();
  if (res.ok && text.startsWith('https://da.gd/')) {
    return { ok: true, provider: 'dagd' };
  }
  if (res.status === 400 && /taken|exist/i.test(text)) {
    return { ok: false, collision: true };
  }
  return { ok: false, collision: false, error: `da.gd ${res.status}: ${text}` };
}

async function registerSlugIsgd(slug, targetUrl) {
  const apiUrl = `https://is.gd/create.php?format=simple&url=${encodeURIComponent(targetUrl)}&shorturl=${encodeURIComponent(slug)}`;
  const res = await fetchWithTimeout(apiUrl, { cache: 'no-store' });
  const text = (await res.text()).trim();
  if (res.ok && text.startsWith('https://is.gd/')) {
    return { ok: true, provider: 'isgd' };
  }
  if (/already exists|already taken/i.test(text)) {
    return { ok: false, collision: true };
  }
  return { ok: false, collision: false, error: `is.gd ${res.status}: ${text}` };
}

async function lookupSlug(slug) {
  try {
    const res = await fetchWithTimeout(`https://da.gd/${encodeURIComponent(slug)}+`, { cache: 'no-store' });
    if (res.ok) {
      const target = (await res.text()).trim();
      if (target.startsWith('https://')) return target;
    }
  } catch (e) {}

  try {
    const res = await fetchWithTimeout(`https://is.gd/forward.php?format=simple&shorturl=${encodeURIComponent(slug)}`, { cache: 'no-store' });
    if (res.ok) {
      const target = (await res.text()).trim();
      if (target.startsWith('https://')) return target;
    }
  } catch (e) {}

  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method === 'POST') {
    try {
      let body = req.body;
      if (typeof body === 'string') {
        body = JSON.parse(body);
      }
      const dataStr = body && typeof body.data === 'string' ? body.data : '';
      if (!dataStr) {
        return res.status(400).json({ success: false, error: '전송할 데이터가 비어 있습니다.' });
      }

      const rawUrl = await uploadPaste(dataStr);

      for (let attempt = 0; attempt < 6; attempt++) {
        const code = generateNumericCode();
        const slug = `${CODE_PREFIX}${code}`;

        const dagdRes = await registerSlugDagd(slug, rawUrl).catch(e => ({ ok: false, error: e.message }));
        if (dagdRes.ok) {
          return res.status(200).json({ success: true, code, provider: dagdRes.provider });
        }
        if (dagdRes.collision) continue;

        const isgdRes = await registerSlugIsgd(slug, rawUrl).catch(e => ({ ok: false, error: e.message }));
        if (isgdRes.ok) {
          return res.status(200).json({ success: true, code, provider: isgdRes.provider });
        }
        if (isgdRes.collision) continue;
      }

      return res.status(502).json({ success: false, error: '6자리 코드 발급 서버에 연결할 수 없습니다.' });
    } catch (e) {
      return res.status(500).json({ success: false, error: e.message || '업로드 중 오류가 발생했습니다.' });
    }
  }

  if (req.method === 'GET') {
    try {
      const code = (req.query && req.query.code ? String(req.query.code) : '').trim();
      if (!isValidCode(code)) {
        return res.status(400).json({ success: false, error: '6자리 숫자 동기화 코드를 입력해주세요.' });
      }

      const slug = `${CODE_PREFIX}${code}`;
      const targetUrl = await lookupSlug(slug);
      if (!targetUrl) {
        return res.status(404).json({ success: false, error: '동기화 코드가 만료되었거나 올바르지 않습니다.' });
      }

      const dataRes = await fetchWithTimeout(targetUrl, { cache: 'no-store' });
      if (!dataRes.ok) {
        return res.status(404).json({ success: false, error: '클라우드 데이터가 만료되었거나 찾을 수 없습니다.' });
      }

      const rawData = await dataRes.text();
      return res.status(200).json({ success: true, data: rawData });
    } catch (e) {
      return res.status(500).json({ success: false, error: e.message || '다운로드 중 오류가 발생했습니다.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed' });
};
