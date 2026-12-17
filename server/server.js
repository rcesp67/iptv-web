// IPTV Gate — the "doorman" for the web player.
// Jobs: check the page login, hold the Xtream login (env vars, set by Rafael
// in the Render dashboard), fetch the playlist/EPG from the provider
// server-side and hand them to the player page as JSON.
// It NEVER touches video: stream URLs point straight at the provider and the
// viewer's browser plays them directly.

const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PAGE_USER = process.env.LOGIN_USER || process.env.PAGE_USER || '';
const PAGE_PASS = process.env.LOGIN_PASSWORD || process.env.PAGE_PASS || '';
// Up to 5 page logins: LOGIN_USER/LOGIN_PASSWORD plus optional LOGIN_USER2..5 / LOGIN_PASSWORD2..5.
// They are all just keys to the same door — everyone sees the same channels.
const PAGE_USERS = [{ user: PAGE_USER, pass: PAGE_PASS }];
for (let i = 2; i <= 5; i++) {
  const u = process.env['LOGIN_USER' + i] || process.env['PAGE_USER' + i] || '';
  const p = process.env['LOGIN_PASSWORD' + i] || process.env['PAGE_PASS' + i] || '';
  if (u && p) PAGE_USERS.push({ user: u, pass: p });
}
const XT_SERVER = (process.env.PROVIDER_ADDRESS || process.env.XTREAM_SERVER || '').replace(/\/+$/, '');
const XT_USER = process.env.PROVIDER_USER || process.env.XTREAM_USER || '';
const XT_PASS = process.env.PROVIDER_PASSWORD || process.env.XTREAM_PASS || '';
const SECRET = process.env.TOKEN_SECRET || (PAGE_PASS + '|' + XT_PASS + '|iptv-gate');
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function configured() {
  return PAGE_USER && PAGE_PASS && XT_SERVER && XT_USER && XT_PASS;
}

// --- stateless session tokens (survive restarts / spin-down) ---
function makeToken() {
  const exp = Date.now() + 30 * 24 * 3600 * 1000; // 30 days
  const payload = 'v1.' + exp;
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  return payload + '.' + sig;
}
function checkToken(tok) {
  if (!tok || typeof tok !== 'string') return false;
  const parts = tok.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!exp || Date.now() > exp) return false;
  const sig = crypto.createHmac('sha256', SECRET).update('v1.' + parts[1]).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(parts[2]));
  } catch { return false; }
}

async function xtFetch(pathAndQuery) {
  const url = XT_SERVER + pathAndQuery;
  const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) throw new Error('Provider returned HTTP ' + res.status);
  return res;
}

// --- playlist cache (10 min, so we don't hammer the provider) ---
let playlistCache = null;
let playlistCacheAt = 0;
async function getPlaylist() {
  if (playlistCache && Date.now() - playlistCacheAt < 10 * 60 * 1000) return playlistCache;
  const creds = 'username=' + encodeURIComponent(XT_USER) + '&password=' + encodeURIComponent(XT_PASS);
  const catRes = await xtFetch('/player_api.php?' + creds + '&action=get_live_categories');
  const categories = await catRes.json();
  const strRes = await xtFetch('/player_api.php?' + creds + '&action=get_live_streams');
  const streams = await strRes.json();
  if (!Array.isArray(streams)) throw new Error('Provider did not return a channel list (login rejected?)');
  const channels = streams.map(s => {
    const base = XT_SERVER + '/live/' + encodeURIComponent(XT_USER) + '/' + encodeURIComponent(XT_PASS) + '/' + s.stream_id;
    return {
      id: String(s.stream_id),
      name: s.name || '',
      logo: s.stream_icon || '',
      categoryId: String(s.category_id || ''),
      epgId: s.epg_channel_id || '',
      urlM3u8: base + '.m3u8',
      urlTs: base + '.ts'
    };
  });
  playlistCache = {
    categories: (Array.isArray(categories) ? categories : []).map(c => ({ id: String(c.category_id), name: c.category_name || '' })),
    channels
  };
  playlistCacheAt = Date.now();
  return playlistCache;
}

// --- movies (VOD) cache (30 min) ---
let vodCache = null;
let vodCacheAt = 0;
async function getVod() {
  if (vodCache && Date.now() - vodCacheAt < 30 * 60 * 1000) return vodCache;
  const creds = 'username=' + encodeURIComponent(XT_USER) + '&password=' + encodeURIComponent(XT_PASS);
  const catRes = await xtFetch('/player_api.php?' + creds + '&action=get_vod_categories');
  const categories = await catRes.json();
  const strRes = await xtFetch('/player_api.php?' + creds + '&action=get_vod_streams');
  const streams = await strRes.json();
  if (!Array.isArray(streams)) throw new Error('Provider did not return a movie list (login rejected?)');
  const items = streams.map(s => {
    const ext = (s.container_extension || 'mp4').toLowerCase();
    return {
      id: String(s.stream_id),
      name: s.name || '',
      logo: s.stream_icon || '',
      categoryId: String(s.category_id || ''),
      rating: s.rating || '',
      year: s.year || '',
      ext: ext,
      url: XT_SERVER + '/movie/' + encodeURIComponent(XT_USER) + '/' + encodeURIComponent(XT_PASS) + '/' + s.stream_id + '.' + ext
    };
  });
  vodCache = {
    categories: (Array.isArray(categories) ? categories : []).map(c => ({ id: String(c.category_id), name: c.category_name || '' })),
    items
  };
  vodCacheAt = Date.now();
  return vodCache;
}

// --- series list cache (30 min) + per-series episode cache (30 min) ---
let seriesCache = null;
let seriesCacheAt = 0;
const seriesInfoCache = new Map();
async function getSeries() {
  if (seriesCache && Date.now() - seriesCacheAt < 30 * 60 * 1000) return seriesCache;
  const creds = 'username=' + encodeURIComponent(XT_USER) + '&password=' + encodeURIComponent(XT_PASS);
  const catRes = await xtFetch('/player_api.php?' + creds + '&action=get_series_categories');
  const categories = await catRes.json();
  const strRes = await xtFetch('/player_api.php?' + creds + '&action=get_series');
  const list = await strRes.json();
  if (!Array.isArray(list)) throw new Error('Provider did not return a series list (login rejected?)');
  seriesCache = {
    categories: (Array.isArray(categories) ? categories : []).map(c => ({ id: String(c.category_id), name: c.category_name || '' })),
    items: list.map(s => ({
      id: String(s.series_id),
      name: s.name || '',
      logo: s.cover || '',
      categoryId: String(s.category_id || ''),
      rating: s.rating || '',
      year: (s.releaseDate || '').slice(0, 4)
    }))
  };
  seriesCacheAt = Date.now();
  return seriesCache;
}
async function getSeriesInfo(id) {
  const hit = seriesInfoCache.get(id);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.data;
  const creds = 'username=' + encodeURIComponent(XT_USER) + '&password=' + encodeURIComponent(XT_PASS);
  const res = await xtFetch('/player_api.php?' + creds + '&action=get_series_info&series_id=' + encodeURIComponent(id));
  const data = await res.json();
  const seasons = [];
  const eps = (data && data.episodes) || {};
  Object.keys(eps).sort((a, b) => Number(a) - Number(b)).forEach(seasonNum => {
    const episodes = (eps[seasonNum] || []).map(e => {
      const ext = (e.container_extension || 'mp4').toLowerCase();
      return {
        id: String(e.id),
        title: e.title || ('Episode ' + e.episode_num),
        num: e.episode_num || '',
        ext: ext,
        url: XT_SERVER + '/series/' + encodeURIComponent(XT_USER) + '/' + encodeURIComponent(XT_PASS) + '/' + e.id + '.' + ext
      };
    });
    if (episodes.length) seasons.push({ season: Number(seasonNum), episodes });
  });
  const out = { seasons };
  seriesInfoCache.set(id, { at: Date.now(), data: out });
  return out;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { sendJson(res, 204, {}); return; }

  if (url.pathname === '/' || url.pathname === '/health') {
    sendJson(res, 200, { ok: true, configured: !!configured() });
    return;
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    if (!configured()) { sendJson(res, 503, { error: 'Server is not configured yet.' }); return; }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      let data = {};
      try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const match = PAGE_USERS.some(u => data.user === u.user && data.pass === u.pass);
      if (match) {
        sendJson(res, 200, { token: makeToken() });
      } else {
        sendJson(res, 401, { error: 'Wrong username or password.' });
      }
    });
    return;
  }

  // everything below needs a valid token
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!checkToken(token)) { sendJson(res, 401, { error: 'Not signed in.' }); return; }
  if (!configured()) { sendJson(res, 503, { error: 'Server is not configured yet.' }); return; }

  try {
    if (url.pathname === '/api/playlist') {
      const pl = await getPlaylist();
      sendJson(res, 200, pl);
      return;
    }
    if (url.pathname === '/api/vod') {
      const vod = await getVod();
      sendJson(res, 200, vod);
      return;
    }
    if (url.pathname === '/api/series') {
      const series = await getSeries();
      sendJson(res, 200, series);
      return;
    }
    if (url.pathname === '/api/seriesinfo') {
      const info = await getSeriesInfo(url.searchParams.get('id') || '');
      sendJson(res, 200, info);
      return;
    }
    if (url.pathname === '/api/epg') {
      const creds = 'username=' + encodeURIComponent(XT_USER) + '&password=' + encodeURIComponent(XT_PASS);
      const epgRes = await xtFetch('/xmltv.php?' + creds);
      const xml = await epgRes.text();
      res.writeHead(200, {
        'Content-Type': 'application/xml',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type'
      });
      res.end(xml);
      return;
    }
    sendJson(res, 404, { error: 'Not found.' });
  } catch (e) {
    sendJson(res, 502, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log('IPTV Gate listening on port ' + PORT + ' (configured: ' + configured() + ')'));
